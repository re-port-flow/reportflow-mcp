import { templatePageUrl } from '../app-url.js';
import { previewDesignOps, type DesignOpsBatch } from '../design-ops-client.js';
import {
  DESIGN_PREVIEW_META_KEY,
  DESIGN_PROPOSAL_META_KEY,
  designBatchInputSchema,
  describeReadError,
  designIdInputSchema,
  errorResult,
  previewImageBlocks,
  previewImageNote,
  resolveWorkspaceId,
  safePngPages,
  type DesignEditorToolResult,
} from './design-editor-common.js';
import { signProposal } from './design-proposal-token.js';
import {
  compactPreviewPages,
  previewImageBudget,
  widgetPreviewPages,
} from './preview-image.js';

/**
 * 変更案を**書き込まずに**描画する読み取りツール（PRJ-3-2679。仕様の判断 Q2「プレビュー後に適用」）。
 *
 * API は適用と同じ検証（core）を通した適用後の state を描画し、`baseRevision`（適用前の
 * revision）を返す。ウィジェットの「適用」はこの `baseRevision` を `expectedRevision` にして
 * apply_design_changes を呼ぶので、プレビューの後に別の編集が入っていれば適用は拒否され、
 * **見せた結果と違うものが黙って書かれることは無い**。
 *
 * 成功した変更案には `proposalToken`（designId・version・baseRevision・batch への署名）を
 * 付ける。apply_design_changes はこれを必須にし、プレビューした batch 以外を書かない
 * （`design-proposal-token.ts`）。
 */
export const previewDesignChangesTool = {
  name: 'preview_design_changes',
  description:
    'テンプレートへの変更案（操作の batch）を、反映せずにプレビュー表示します（読み取りのみ）。ユーザーが画面で内容を確認して「適用」を押したときだけ反映されます。ページ・オブジェクトの ID は先に open_design_editor で取得してください。検証に通らない変更案は理由（どの操作か）を返すので、直して呼び直してください。結果には適用後の見た目のプレビュー画像が付くので、揃え・文字の重なり・はみ出し・余白が意図どおりかを画像で確かめてから、ユーザーに「適用」を案内してください。',
};

export const previewDesignChangesInputSchema = {
  designId: designIdInputSchema,
  batch: designBatchInputSchema,
};

export type PreviewDesignChangesInput = {
  designId: string;
  batch: DesignOpsBatch;
};

/** 変更が 2 ページ目以降にあっても確認できるよう、先頭から数ページ描画する */
export const PROPOSAL_PREVIEW_MAX_PAGES = 3;

export const handlePreviewDesignChanges = async (
  input: PreviewDesignChangesInput,
): Promise<DesignEditorToolResult> => {
  const resolved = await resolveWorkspaceId();
  if ('error' in resolved) return resolved.error;
  const { workspaceId } = resolved;

  let response;
  try {
    response = await previewDesignOps(workspaceId, input.designId, {
      batch: input.batch,
      maxPages: PROPOSAL_PREVIEW_MAX_PAGES,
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
    return {
      structuredContent: {
        view: 'rejected',
        designId: input.designId,
        outcome: response.outcome,
        error,
      },
      content: [
        {
          type: 'text',
          text: `エラー: 変更案を受け付けられませんでした${at}: ${error.code} ${error.message} 変更は反映されていません。`,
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

  const proposalToken = signProposal({
    workspaceId,
    designId: input.designId,
    version,
    baseRevision: response.baseRevision,
    batch: input.batch,
  });
  if (proposalToken === null) {
    return errorResult(
      'この接続では変更案に署名できないため、適用できる変更案を作れません（ChatGPT の App 経路でだけ使えます）。変更は反映されていません。',
    );
  }

  // 200DPI の PNG のままだと結果が ChatGPT の上限を超えて捨てられ、変更案も「適用」も
  // ウィジェットに届かない。縮小した JPEG にしてから載せる（PRJ-3-3211）
  const pages = await compactPreviewPages(safePngPages(response.pages));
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
    operationCount: input.batch.operations.length,
    editorUrl: templatePageUrl(workspaceId, input.designId, response.version),
    applied: false,
  };
  // プレビュー画像をモデルにも見せる（PRJ-3-2678）。モデルが自分の変更案の見た目
  // （揃え・重なり・余白）を確かめてから案内できるように
  // 画像以外に載るもの: structuredContent（_meta['reportflow/view'] にも重なる）・本文の JSON・
  // 適用に要る batch（_meta）。残りを画像の予算にする（PRJ-3-3211）
  const structuredContent = { ...structured, proposalToken };
  const budget = previewImageBudget(
    structuredContent,
    structuredContent,
    JSON.stringify(structured, null, 2),
    input.batch,
  );
  const shownPages = widgetPreviewPages(pages, budget);
  const images = previewImageBlocks(pages, budget);
  const imageNote = `\n${previewImageNote(
    pages,
    images,
    '適用後の見た目です。意図どおりか（揃え・文字の重なり・はみ出し・余白）を画像で確かめ、問題があれば直した変更案を作り直してから「適用」を案内してください。',
    shownPages.length,
  )}`;
  // 適用の引数に要る署名。モデルに見えても、プレビューした batch 以外には使えない
  return {
    structuredContent,
    content: [
      {
        type: 'text',
        text: `変更案のプレビューを表示しました（${structured.operationCount} 件の操作）。まだ反映されていません。ユーザーが画面の「適用」を押すと反映されます。${imageNote}\n${JSON.stringify(structured, null, 2)}`,
      },
      ...images.blocks,
    ],
    _meta: {
      ...(shownPages.length > 0
        ? { [DESIGN_PREVIEW_META_KEY]: { pages: shownPages } }
        : {}),
      // 適用ボタンのためにウィジェットへだけ渡す（モデルには _meta が見えない）
      [DESIGN_PROPOSAL_META_KEY]: { batch: input.batch },
    },
  };
};
