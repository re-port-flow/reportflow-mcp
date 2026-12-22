import { templatePageUrl } from '../app-url.js';
import {
  getDesignOpsState,
  previewDesignOps,
  type DesignOpsBatch,
  type DesignOpsPageSizeMm,
} from '../design-ops-client.js';
import {
  DESIGN_PREVIEW_META_KEY,
  DESIGN_PROPOSAL_META_KEY,
  asPageSizePt,
  designBatchInputSchema,
  describeReadError,
  designIdInputSchema,
  errorResult,
  isRequestedPageSize,
  pageSizeInputSchema,
  previewImageBlocks,
  previewImageNote,
  resolveWorkspaceId,
  safePngPages,
  type DesignEditorToolResult,
  type DesignEditorResultOptions,
} from './design-editor-common.js';
import {
  DESIGN_OPERATION_QUICK_REFERENCE,
  designOperationRejectionHint,
} from './design-operation-guide.js';
import { signProposal } from './design-proposal-token.js';
import {
  compactPreviewPages,
  previewImageBudgets,
  widgetPreviewPages,
} from './preview-image.js';
import {
  PROPOSAL_PREVIEW_CANDIDATE_PAGES,
  changedPageNumbers,
  missingChangedPagesNote,
  orderProposalPreviewPages,
  unshownChangedPagesWidgetNote,
  proposalPreviewMaxPages,
} from './proposal-preview-pages.js';

/**
 * 変更案を**書き込まずに**描画する読み取りツール（PRJ-3-2679。仕様の判断 Q2「プレビュー後に適用」）。
 *
 * API は適用と同じ検証（core）を通した適用後の state を描画し、`baseRevision`（適用前の
 * revision）を返す。ウィジェットの「適用」はこの `baseRevision` を `expectedRevision` にして
 * apply_design_changes を呼ぶので、プレビューの後に別の編集が入っていれば適用は拒否され、
 * **見せた結果と違うものが黙って書かれることは無い**。
 *
 * 成功した変更案には `proposalToken`（designId・version・baseRevision・batch・用紙の大きさへの署名）を
 * 付ける。apply_design_changes はこれを必須にし、プレビューした batch 以外を書かない
 * （`design-proposal-token.ts`）。
 */
export const previewDesignChangesTool = {
  name: 'preview_design_changes',
  description:
    'テンプレートへの変更案（操作の batch と、用紙の大きさ pageSize）を、反映せずにプレビュー表示します（読み取りのみ）。ユーザーが画面で内容を確認して「適用」を押したときだけ反映されます。ページ・オブジェクトの ID は先に open_design_editor で取得してください。検証に通らない変更案は理由（どの操作か）を返すので、直して呼び直してください。結果には適用後の見た目のプレビュー画像が付くので、揃え・文字の重なり・はみ出し・余白が意図どおりかを画像で確かめてから、ユーザーに「適用」を案内してください。' +
    DESIGN_OPERATION_QUICK_REFERENCE,
};

export const previewDesignChangesInputSchema = {
  designId: designIdInputSchema,
  batch: designBatchInputSchema.optional(),
  pageSize: pageSizeInputSchema.optional(),
};

export type PreviewDesignChangesInput = {
  designId: string;
  /** 用紙の大きさだけを変えるときは省略する */
  batch?: DesignOpsBatch;
  pageSize?: DesignOpsPageSizeMm;
};

/** 用紙の大きさだけの変更案を、画面と適用へ運ぶときの形（API には送らない） */
const EMPTY_BATCH: DesignOpsBatch = { schemaVersion: 2, operations: [] };

/**
 * 適用前のページの並び（ID の配列）と、それを読んだ revision。変更するページの番号を決めるのに
 * 使う。読めなければ null（変更するページが分からないときの描画に戻るだけで、変更案は作れる）。
 * preview とは別のリクエストなので、並びを使うのは preview の `baseRevision` と同じ revision の
 * ときだけ（間に別の編集でページが並べ替わると、ページ数が同じでも番号が別のページを指す）
 */
const statePageOrder = async (
  workspaceId: string,
  designId: string,
): Promise<{ ids: string[]; revision: string } | null> => {
  try {
    const state = await getDesignOpsState(workspaceId, designId);
    if (!Array.isArray(state?.pages)) return null;
    if (typeof state.revision !== 'string' || state.revision === '')
      return null;
    const ids = state.pages.map((page) => page?.id);
    return ids.every((id): id is string => typeof id === 'string')
      ? { ids, revision: state.revision }
      : null;
  } catch {
    return null;
  }
};

export const handlePreviewDesignChanges = async (
  input: PreviewDesignChangesInput,
  options: DesignEditorResultOptions = {},
): Promise<DesignEditorToolResult> => {
  const resolved = await resolveWorkspaceId();
  if ('error' in resolved) return resolved.error;
  const { workspaceId } = resolved;
  const { pageSize } = input;
  const batch = input.batch ?? EMPTY_BATCH;
  if (batch.operations.length === 0 && pageSize === undefined) {
    return errorResult(
      '変更の内容がありません。batch（操作）か pageSize（用紙の大きさ）のどちらかを渡してください。変更は反映されていません。',
    );
  }

  // 変更するページまで描画し、その画像を先に載せる（PRJ-3-3211。以前は先頭 3 ページを描き、
  // 載るのは 1 ページ目だけだったので、2 ページ目以降の変更が画面にもモデルにも見えなかった）
  const order = await statePageOrder(workspaceId, input.designId);
  const changed = order === null ? null : changedPageNumbers(batch, order.ids);

  let response;
  try {
    response = await previewDesignOps(workspaceId, input.designId, {
      ...(batch.operations.length > 0 ? { batch } : {}),
      ...(pageSize ? { pageSize } : {}),
      maxPages: proposalPreviewMaxPages(changed),
    });
  } catch (err) {
    return errorResult(describeReadError(err));
  }
  if (response === null || typeof response !== 'object') {
    return errorResult(
      'Re:port Flow API が契約外の応答を返しました。変更は反映されていません。',
    );
  }
  if (response.outcome !== 'success') {
    const error = response.error ?? { code: 'unknown', message: '' };
    const at =
      error.operationIndex !== undefined
        ? `（operations[${error.operationIndex}]）`
        : '';
    // 拒否の理由だけでは直し方が分からず、推測で外し続けた（PRJ-3-3211）
    const index = error.operationIndex;
    const hint = designOperationRejectionHint(
      error,
      typeof index === 'number' && Number.isInteger(index)
        ? batch.operations[index]
        : undefined,
      response.outcome,
    );
    return {
      structuredContent: {
        view: 'rejected',
        designId: input.designId,
        outcome: response.outcome,
        error,
        // ChatGPT はモデルへ本文ではなく structuredContent を渡すので、直し方はここにも載せる
        ...(hint !== '' ? { howToFix: hint } : {}),
      },
      content: [
        {
          type: 'text',
          text: `エラー: 変更案を受け付けられませんでした${at}: ${error.code} ${error.message} 変更は反映されていません。${hint !== '' ? ` 直し方: ${hint}` : ''}`,
        },
      ],
      isError: true,
    };
  }
  const { version } = response;
  if (
    typeof response.baseRevision !== 'string' ||
    response.baseRevision === '' ||
    typeof version !== 'number' ||
    !Number.isInteger(version)
  ) {
    return errorResult(
      'Re:port Flow API が契約外の応答を返しました。変更は反映されていません。',
    );
  }

  // 用紙の大きさを知らない古い API は pageSize を黙って捨て、今の大きさのまま描画を返す。
  // それを変更案として見せると、適用しても用紙が変わらない（PRJ-3-3379）
  const basePageSize = asPageSizePt(response.basePageSize);
  if (
    pageSize &&
    !(basePageSize && isRequestedPageSize(response.pageSize, pageSize))
  ) {
    return errorResult(
      '用紙の大きさの変更をプレビューできませんでした（Re:port Flow API が変更後の大きさを返しませんでした）。変更は反映されていません。時間をおいて試すか、open_design_editor の editorUrl からエディタで変更してください。',
    );
  }

  const proposalToken = signProposal({
    workspaceId,
    designId: input.designId,
    version,
    baseRevision: response.baseRevision,
    batch,
    ...(pageSize ? { pageSize } : {}),
    ...(basePageSize ? { basePageSize } : {}),
  });
  if (proposalToken === null) {
    return errorResult(
      'この接続では変更案に署名できないため、適用できる変更案を作れません（ChatGPT の App 経路でだけ使えます）。変更は反映されていません。',
    );
  }

  // 200DPI の PNG のままだと結果が ChatGPT の上限を超えて捨てられ、変更案も「適用」も
  // ウィジェットに届かない。縮小した JPEG にしてから載せる（PRJ-3-3211）
  // 同じ revision を描画し、描画結果のページ数が適用前と同じなら、ページ番号は適用前の並びと対応する
  const mapsOneToOne =
    order !== null &&
    order.revision === response.baseRevision &&
    response.pageCount === order.ids.length;
  const ordered = orderProposalPreviewPages(
    safePngPages(response.pages),
    changed,
    mapsOneToOne,
  );
  // 縮小は載せたい順の先頭だけ（本番は 1/16 vCPU。残りは元の PNG のままで、予算に収まらなければ
  // 載らず、案内の「残り N ページ」に数える）
  const pages = [
    ...(await compactPreviewPages(
      ordered.slice(0, PROPOSAL_PREVIEW_CANDIDATE_PAGES),
      undefined,
      undefined,
      options.previewCompact,
    )),
    ...ordered
      .slice(PROPOSAL_PREVIEW_CANDIDATE_PAGES)
      .map((page) => ({ ...page, mimeType: 'image/png' as const })),
  ];
  const structured = {
    view: 'proposal',
    designId: input.designId,
    version: response.version,
    baseRevision: response.baseRevision,
    touchedPageIds: Array.isArray(response.touchedPageIds)
      ? response.touchedPageIds
      : [],
    // 新しく作るページ・オブジェクトは ID が適用で決まるので、batch の $ref 名だけを返す
    createdRefs: Array.isArray(response.createdRefs)
      ? response.createdRefs
      : [],
    operationCount: batch.operations.length,
    ...(basePageSize ? { basePageSize } : {}),
    // 用紙の大きさは版全体（全ページ）に効く。画面は変更前後の大きさを mm で見せる
    ...(pageSize
      ? { pageSize: response.pageSize, requestedPageSize: pageSize }
      : {}),
    editorUrl: templatePageUrl(workspaceId, input.designId, response.version),
    applied: false,
  };
  // プレビュー画像をモデルにも見せる（PRJ-3-2678）。モデルが自分の変更案の見た目
  // （揃え・重なり・余白）を確かめてから案内できるように
  // 画像以外に載るもの: structuredContent（_meta['reportflow/view'] にも重なる）・本文の JSON・
  // 適用に要る batch（_meta）。残りを画像の予算にする（PRJ-3-3211）
  const structuredContent = { ...structured, proposalToken };
  const budget = previewImageBudgets(
    options,
    structuredContent,
    structuredContent,
    JSON.stringify(structured, null, 2),
    batch,
  );
  const shownPages = widgetPreviewPages(pages, budget.widget);
  const images = previewImageBlocks(pages, budget.model);
  const imageNote = `\n${previewImageNote(
    pages,
    images,
    '適用後の見た目です。意図どおりか（揃え・文字の重なり・はみ出し・余白）を画像で確かめ、問題があれば直した変更案を作り直してから「適用」を案内してください。',
    shownPages.length,
    options.modelPreviewImages === false,
  )}${prefixSpace(
    missingChangedPagesNote(
      changed,
      mapsOneToOne,
      shownPages.map((p) => p.page),
      images.attachedPages,
      options.modelPreviewImages === false,
    ),
  )}`;
  // ウィジェットの「変更をプレビュー」は本文を使わないので、画面に出ない変更ページは
  // structuredContent で伝える（数百バイトなので予算の余白 RESULT_RESERVE_BYTES に収まる）
  const pagesNote = unshownChangedPagesWidgetNote(
    changed,
    mapsOneToOne,
    shownPages.map((p) => p.page),
  );
  // 適用の引数に要る署名。モデルに見えても、プレビューした batch 以外には使えない
  return {
    structuredContent:
      pagesNote === ''
        ? structuredContent
        : { ...structuredContent, pagesNote },
    content: [
      {
        type: 'text',
        text: `変更案のプレビューを表示しました（${describeProposal(batch, pageSize)}）。まだ反映されていません。ユーザーが画面の「適用」を押すと反映されます。${imageNote}\n${JSON.stringify(structured, null, 2)}`,
      },
      ...images.blocks,
    ],
    _meta: {
      ...(shownPages.length > 0
        ? { [DESIGN_PREVIEW_META_KEY]: { pages: shownPages } }
        : {}),
      // 適用ボタンのためにウィジェットへだけ渡す（モデルには _meta が見えない）
      [DESIGN_PROPOSAL_META_KEY]: {
        batch,
        ...(pageSize ? { pageSize } : {}),
      },
    },
  };
};

/** 変更案に何が入っているか（操作の件数と用紙の大きさ） */
const describeProposal = (
  batch: DesignOpsBatch,
  pageSize: DesignOpsPageSizeMm | undefined,
): string =>
  [
    ...(batch.operations.length > 0 || !pageSize
      ? [`${batch.operations.length} 件の操作`]
      : []),
    ...(pageSize
      ? [
          `用紙の大きさを ${pageSize.widthMm}×${pageSize.heightMm}mm に変更（全ページ）`,
        ]
      : []),
  ].join('・');

const prefixSpace = (text: string): string => (text === '' ? '' : ` ${text}`);
