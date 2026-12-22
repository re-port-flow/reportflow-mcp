import { z } from 'zod';
import { templatePageUrl } from '../app-url.js';
import { getDesignOpsState, previewDesignOps } from '../design-ops-client.js';
import {
  DESIGN_PREVIEW_META_KEY,
  describeReadError,
  designIdInputSchema,
  errorResult,
  countObjectsAt,
  findObjectInPage,
  isDesignOpsState,
  MAX_PAGES,
  modelIdSummary,
  previewImageBlocks,
  previewImageNote,
  resolveWorkspaceId,
  safePngPages,
  summarizeDesignState,
  type DesignEditorToolResult,
  type DesignEditorResultOptions,
} from './design-editor-common.js';
import {
  compactPreviewPages,
  previewImageBudgets,
  widgetPreviewPages,
} from './preview-image.js';

/**
 * ChatGPT 内でテンプレートの編集画面（ウィジェット）を開く読み取りツール（PRJ-3-2679）。
 *
 * 現在の state（編集中の未保存の変更を含む）を要約してモデルへ、1 ページ目の
 * プレビュー画像をウィジェットへ（`_meta`）とモデルへ（content の image。PRJ-3-2678）返す。
 * 書き込みは一切しない。
 */
export const openDesignEditorTool = {
  name: 'open_design_editor',
  description:
    'テンプレートを ChatGPT 内の編集画面（プレビュー付き）で開きます（読み取りのみ・変更はしません）。結果にページ・オブジェクト（id・種類・文言・位置 x / y・大きさ width / height・揃え align など。単位は pt。x / y の基準は coordinateSpace、描画上のページ位置は pageX / pageY）・用紙の大きさ（pageSize）・パラメータ定義（parameters。object / array の子は children）・各オブジェクトが参照しているパラメータ（parameterIds）・revision が入るので、文言や配置（位置・大きさ・揃え・グループへのまとめ）を変えたいとき、パラメータを作成・変更・削除したり文字や表に紐付けたりしたいとき、用紙の大きさ・縦横の向き（pageSize）やページの背景画像を変えたいときは、その ID を使って preview_design_changes で変更案を作ってください。変更はユーザーが画面の「適用」を押すまで反映されません。全機能のエディタが必要な場合は結果の editorUrl を案内してください。' +
    '大きいテンプレートは要約に件数の上限があり、入りきらなかった分は omittedPages（入れなかったページ数）・pages[].omittedObjects（省いたオブジェクト数）・pages[].nextObjectOffset（続きの位置）で分かります。続きは pages（ページ番号の配列。1 始まり）で読むページを絞り、1 ページだけ指定したときは objectOffset に nextObjectOffset を渡して呼び直すと取れます。childrenOmitted が付いたオブジェクト（深い入れ子・子孫が多いグループや表）の子孫は、pages にそのページを 1 つだけ、parentObjectId にそのオブジェクトの id を渡して呼び直すと取れます（子孫にさらに childrenOmitted があれば同じように辿る）。parentObjectId を付けた結果の続き（nextObjectOffset）は、同じ parentObjectId のまま objectOffset を渡して取ります。全ページを直すときは、省いた分を読み終えてから変更案を作ってください。続きは 1 回ずつ順に呼んでください（同時に何回も呼ぶと API が詰まり、タイムアウトすることがあります）。続きの取得（objectOffset・parentObjectId）と 1 ページ目を含まない pages の指定ではプレビュー画像は付きません。',
};

export const openDesignEditorInputSchema = {
  designId: designIdInputSchema,
  pages: z
    .array(z.number().int().min(1))
    .min(1)
    .max(MAX_PAGES)
    .optional()
    .describe(
      '要約するページの番号（1 始まり）。省略すると先頭から。前回の結果に omittedPages・nextObjectOffset があったときに、続きを読むページを指定する',
    ),
  objectOffset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      'ページ直下（parentObjectId を指定したときはその子）のオブジェクトを何個目（0 始まり）から要約するか。pages を 1 ページだけ指定したときに、前回の結果の nextObjectOffset を渡す',
    ),
  parentObjectId: z
    .string()
    .min(1)
    .optional()
    .describe(
      'ページ直下の代わりに、このオブジェクトの子を要約する。前回の結果で childrenOmitted が付いたオブジェクトの id を、pages にそのページを 1 つだけ指定して渡す',
    ),
};

export type OpenDesignEditorInput = {
  designId: string;
  pages?: number[];
  objectOffset?: number;
  parentObjectId?: string;
};

/** 開くときのプレビュー描画の上限。超えたら画像なしで開く（reportflow-mcp#208 の指摘） */
export const OPEN_PREVIEW_TIMEOUT_MS = 20_000;

export const handleOpenDesignEditor = async (
  input: OpenDesignEditorInput,
  options: DesignEditorResultOptions = {},
): Promise<DesignEditorToolResult> => {
  const resolved = await resolveWorkspaceId();
  if ('error' in resolved) return resolved.error;
  const { workspaceId } = resolved;

  // state とプレビューは独立に取る。プレビュー（content-service の描画）が落ちても、
  // state があれば編集は計画できるので、プレビューの失敗では全体を失敗にしない。
  // 続きの取得（objectOffset・parentObjectId）と、1 ページ目を含まないページの要約では、
  // 1 ページ目の画像は役に立たないので描画しない。描画は API がテンプレートを読み直す重い処理で、
  // 続きを何度も取ると API が詰まってタイムアウトしていた（PRJ-3-3211）。
  // そのため、こうした範囲で開いたウィジェットは、適用後の読み直しでも画像を出さない（画像は 1 ページ目の
  // ものしか無く、要約したページの見た目ではなかった）
  const wantsPreview =
    input.objectOffset === undefined &&
    input.parentObjectId === undefined &&
    (input.pages === undefined || input.pages.includes(1));
  const [state, preview] = await Promise.allSettled([
    getDesignOpsState(workspaceId, input.designId),
    // プレビューは無くてもよい。遅い描画（1 回 120〜180 秒もある）で開く処理を待たせない
    wantsPreview
      ? previewDesignOps(
          workspaceId,
          input.designId,
          { maxPages: 1 },
          { timeoutMs: OPEN_PREVIEW_TIMEOUT_MS },
        )
      : Promise.resolve(undefined),
  ]);
  if (state.status === 'rejected') {
    return errorResult(describeReadError(state.reason));
  }
  if (!isDesignOpsState(state.value)) {
    return errorResult(
      'Re:port Flow API が契約外の応答を返しました（テンプレートの状態を読めませんでした）。',
    );
  }

  // 200DPI の PNG のままだと結果が ChatGPT の上限を超えて捨てられるので、縮小した
  // JPEG にしてから載せる（PRJ-3-3211）
  const previewPages = await compactPreviewPages(
    preview.status === 'fulfilled' && preview.value?.outcome === 'success'
      ? safePngPages(preview.value.pages)
      : [],
    undefined,
    undefined,
    options.previewCompact,
  );
  const editorUrl = templatePageUrl(
    workspaceId,
    input.designId,
    state.value.version,
  );
  const pageTotal = state.value.pages.length;
  const requestedPages =
    input.pages !== undefined ? [...new Set(input.pages)] : undefined;
  const outOfRange = (requestedPages ?? []).filter((n) => n > pageTotal);
  // 範囲内でも形の崩れたページ（null など）は要約できない。空の成功にせず、読めないと返す
  const unreadable = (requestedPages ?? []).filter((n) => {
    const page: unknown = state.value.pages[n - 1];
    return n <= pageTotal && (page === null || typeof page !== 'object');
  });
  if (outOfRange.length > 0) {
    return errorResult(
      `ページ ${outOfRange.join(', ')} はありません（このテンプレートは ${pageTotal} ページです）。`,
    );
  }
  if (unreadable.length > 0) {
    return errorResult(
      `ページ ${unreadable.join(', ')} は読めませんでした（Re:port Flow API が契約外の形で返しました）。ReportFlow のエディタで開いてください。`,
    );
  }
  if (
    (input.objectOffset !== undefined || input.parentObjectId !== undefined) &&
    requestedPages?.length !== 1
  ) {
    return errorResult(
      'objectOffset・parentObjectId は pages を 1 ページだけ指定したときに使えます（ページごとに続きの位置とオブジェクトが違うため）。',
    );
  }
  if (input.parentObjectId !== undefined && requestedPages !== undefined) {
    const page: unknown = state.value.pages[(requestedPages[0] ?? 1) - 1];
    const parent =
      page !== null && typeof page === 'object'
        ? findObjectInPage(page, input.parentObjectId)
        : undefined;
    if (parent === undefined) {
      return errorResult(
        `${requestedPages[0]} ページ目にオブジェクト ${input.parentObjectId} はありません。`,
      );
    }
  }
  // objectOffset が対象の件数以上なら、空の成功（読み終えたように見える）にせず件数を返して断る。
  // 適用でオブジェクトが減ったあとに前の続きの位置で開き直したときなど（ウィジェットはこの失敗で範囲を外して読み直す）
  if (
    input.objectOffset !== undefined &&
    input.objectOffset > 0 &&
    requestedPages !== undefined
  ) {
    const page: unknown = state.value.pages[(requestedPages[0] ?? 1) - 1];
    const count =
      page !== null && typeof page === 'object'
        ? countObjectsAt(page, input.parentObjectId)
        : undefined;
    if (count !== undefined && input.objectOffset >= count) {
      const where =
        input.parentObjectId !== undefined
          ? `${requestedPages[0]} ページ目の ${input.parentObjectId} の子`
          : `${requestedPages[0]} ページ目のページ直下`;
      return errorResult(
        `objectOffset ${input.objectOffset} は範囲外です（${where}は ${count} 件です。objectOffset は 0 から ${Math.max(count - 1, 0)} まで）。`,
      );
    }
  }
  const summary = summarizeDesignState(state.value, {
    ...(requestedPages !== undefined ? { pages: requestedPages } : {}),
    ...(input.objectOffset !== undefined
      ? { objectOffset: input.objectOffset }
      : {}),
    ...(input.parentObjectId !== undefined
      ? { parentObjectId: input.parentObjectId }
      : {}),
  });
  const continuation = summary.pages
    .filter((page) => page.nextObjectOffset !== undefined)
    .map((page) =>
      page.parentObjectId !== undefined
        ? `${page.pageNumber} ページ目の ${page.parentObjectId} の子の続きは objectOffset ${page.nextObjectOffset} から（pages にそのページを 1 つ、parentObjectId ${page.parentObjectId} と objectOffset ${page.nextObjectOffset} を渡す）`
        : `${page.pageNumber} ページ目のページ直下の続きは objectOffset ${page.nextObjectOffset} から（pages にそのページを 1 つ、objectOffset ${page.nextObjectOffset} を渡す）`,
    );
  type Summarized = {
    id: string;
    childrenOmitted?: true;
    children?: Summarized[];
  };
  const withOmittedChildren = (objects: Summarized[]): string[] =>
    objects.flatMap((object) => [
      ...(object.childrenOmitted ? [object.id] : []),
      ...withOmittedChildren(object.children ?? []),
    ]);
  const parentsToOpen = summary.pages.flatMap((page) =>
    withOmittedChildren(page.objects).map(
      (id) => `${page.pageNumber} ページ目の ${id}`,
    ),
  );
  const omittedParts = [
    ...(continuation.length > 0 ? continuation : []),
    ...(parentsToOpen.length > 0
      ? [
          `子孫を省いたオブジェクトが ${parentsToOpen.length} 件あります（${parentsToOpen.slice(0, 10).join('、')}${parentsToOpen.length > 10 ? ' ほか' : ''}。pages にそのページを 1 つ、parentObjectId にその id を渡す）`,
        ]
      : []),
    ...(summary.omittedPages !== undefined
      ? [
          `このテンプレートは ${pageTotal} ページで、今回の要約に入れなかったページが ${summary.omittedPages} ページあります（pages で指定する）`,
        ]
      : []),
  ];
  const omittedNote =
    omittedParts.length > 0
      ? ` 要約に入りきらなかった部分があります。open_design_editor を呼び直すと続きを読めます: ${omittedParts.join('。')}。`
      : '';
  // 形の崩れたページは呼び直しても読めないので、続きの案内とは分けて書く
  const unreadableNote =
    summary.unreadablePages !== undefined
      ? ` ページ ${summary.unreadablePages.join(', ')}${summary.unreadablePageCount !== undefined ? ` ほか（全 ${summary.unreadablePageCount} ページ）` : ''} は形が崩れていて読めません。pages で指定しても読めないので、ReportFlow のエディタで確認してください。`
      : '';
  const structured = {
    view: 'current',
    designId: input.designId,
    version: state.value.version,
    revision: state.value.revision,
    editorUrl,
    previewAvailable: previewPages.length > 0,
    ...summary,
  };
  const pageCount = summary.pages.length;
  const pageLabel =
    pageCount === pageTotal
      ? `${pageTotal} ページ`
      : pageCount === 0
        ? `${pageTotal} ページ・読めたページなし`
        : `${pageTotal} ページ中 ${summary.pages.map((page) => page.pageNumber).join(', ')} ページ目`;
  // モデル向けの ID 要約（PRJ-3-3538）。structuredContent がモデルに渡らないクライアント（2026-12-20 の
  // claude.ai）でも ID を読めるよう、すべての経路で content の text に JSON 1 行で載せる
  const idSummary = modelIdSummary(summary, {
    designId: input.designId,
    revision: state.value.revision,
  });
  // structuredContent は _meta['reportflow/view'] にも重ねて載る（withViewMeta）ので 2 回数える。
  // ID 要約の分も数え、結果の上限を超えるときは画像のほうを縮める・省く
  const budget = previewImageBudgets(
    options,
    structured,
    structured,
    idSummary,
  );
  const shownPages = widgetPreviewPages(previewPages, budget.widget);
  const images = previewImageBlocks(previewPages, budget.model);
  const note = !wantsPreview
    ? // わざと描画していない（取得の失敗と取り違えて、取り直させない）
      ' 続きの取得・1 ページ目を含まないページの要約なので、プレビュー画像は付けていません（取得の失敗ではありません）。'
    : previewPages.length === 0
      ? ' プレビュー画像は取得できませんでした（編集の計画には影響しません）。'
      : ` ${previewImageNote(previewPages, images, '現在の見た目です。変更案を作る前の見た目の確認に使ってください。', shownPages.length, options.modelPreviewImages === false)}`;
  return {
    structuredContent: structured,
    content: [
      {
        type: 'text',
        text: `テンプレートを編集画面で開きました（${pageLabel}・version ${state.value.version}・revision ${state.value.revision}）。ページ・オブジェクト（id・種類・文言の先頭・位置・大きさ・x / y の基準・参照しているパラメータ）とパラメータ定義（id・key・type。object / array の子を含む）の ID は、次のテキストの JSON にあります。揃え・文字の大きさ・pageX / pageY などの詳細は structuredContent にあります。${omittedNote}${unreadableNote}${note}`,
      },
      // MCP 仕様の後方互換（structuredContent を返すツールは直列化した JSON を TextContent にも入れる）。
      // structuredContent 全体ではなく、操作を組むのに要る ID の要約だけにして文脈を倍にしない
      { type: 'text', text: idSummary },
      ...images.blocks,
    ],
    ...(shownPages.length > 0
      ? { _meta: { [DESIGN_PREVIEW_META_KEY]: { pages: shownPages } } }
      : {}),
  };
};
