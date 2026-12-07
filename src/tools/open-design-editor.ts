import { templatePageUrl } from '../app-url.js';
import { getDesignOpsState, previewDesignOps } from '../design-ops-client.js';
import {
  DESIGN_PREVIEW_META_KEY,
  describeReadError,
  designIdInputSchema,
  errorResult,
  isDesignOpsState,
  previewImageBlocks,
  previewImageNote,
  resolveWorkspaceId,
  safePngPages,
  summarizeDesignState,
  type DesignEditorToolResult,
} from './design-editor-common.js';
import {
  compactPreviewPages,
  previewImageBudget,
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
    'テンプレートを ChatGPT 内の編集画面（プレビュー付き）で開きます（読み取りのみ・変更はしません）。結果にページ・オブジェクト（id・種類・文言・位置 x / y・大きさ width / height・揃え align など。単位は pt。x / y の基準は coordinateSpace、描画上のページ位置は pageX / pageY）・用紙の大きさ（pageSize）・パラメータ定義（parameters。object / array の子は children）・各オブジェクトが参照しているパラメータ（parameterIds）・revision が入るので、文言や配置（位置・大きさ・揃え・グループへのまとめ）を変えたいとき、パラメータを作成・変更・削除したり文字や表に紐付けたりしたいときは、その ID を使って preview_design_changes で変更案を作ってください。変更はユーザーが画面の「適用」を押すまで反映されません。全機能のエディタが必要な場合は結果の editorUrl を案内してください。',
};

export const openDesignEditorInputSchema = {
  designId: designIdInputSchema,
};

export type OpenDesignEditorInput = { designId: string };

/** 開くときのプレビュー描画の上限。超えたら画像なしで開く（reportflow-mcp#208 の指摘） */
export const OPEN_PREVIEW_TIMEOUT_MS = 20_000;

export const handleOpenDesignEditor = async (
  input: OpenDesignEditorInput,
): Promise<DesignEditorToolResult> => {
  const resolved = await resolveWorkspaceId();
  if ('error' in resolved) return resolved.error;
  const { workspaceId } = resolved;

  // state とプレビューは独立に取る。プレビュー（content-service の描画）が落ちても、
  // state があれば編集は計画できるので、プレビューの失敗では全体を失敗にしない。
  const [state, preview] = await Promise.allSettled([
    getDesignOpsState(workspaceId, input.designId),
    // プレビューは無くてもよい。遅い描画（1 回 120〜180 秒もある）で開く処理を待たせない
    previewDesignOps(
      workspaceId,
      input.designId,
      { maxPages: 1 },
      { timeoutMs: OPEN_PREVIEW_TIMEOUT_MS },
    ),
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
  );
  const editorUrl = templatePageUrl(
    workspaceId,
    input.designId,
    state.value.version,
  );
  const summary = summarizeDesignState(state.value);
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
  // structuredContent は _meta['reportflow/view'] にも重ねて載る（withViewMeta）ので 2 回数える
  const budget = previewImageBudget(structured, structured);
  const shownPages = widgetPreviewPages(previewPages, budget);
  const images = previewImageBlocks(previewPages, budget);
  const note =
    previewPages.length === 0
      ? ' プレビュー画像は取得できませんでした（編集の計画には影響しません）。'
      : ` ${previewImageNote(previewPages, images, '現在の見た目です。変更案を作る前の見た目の確認に使ってください。', shownPages.length)}`;
  return {
    structuredContent: structured,
    content: [
      {
        type: 'text',
        // structuredContent はモデルにも渡るので、同じ JSON を text に重ねない（文脈を倍にしない）
        text: `テンプレートを編集画面で開きました（${pageCount} ページ・version ${state.value.version}・revision ${state.value.revision}）。ページ・オブジェクト（id・種類・文言・位置・大きさ・揃え・参照しているパラメータ）とパラメータ定義（子を含む）は structuredContent にあります。${note}`,
      },
      ...images.blocks,
    ],
    ...(shownPages.length > 0
      ? { _meta: { [DESIGN_PREVIEW_META_KEY]: { pages: shownPages } } }
      : {}),
  };
};
