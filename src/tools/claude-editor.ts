import { DESIGN_EDITOR_WIDGET_URI } from '../widgets/design-editor.js';
import type { ApplyDesignChangesInput } from './apply-design-changes.js';
import {
  DESIGN_PREVIEW_META_KEY,
  type DesignEditorToolResult,
} from './design-editor-common.js';

/**
 * Claude の検証プロファイル（PRJ-3-3452 / PRJ-3-3454）で使う部品。
 *
 * 公開の条件は widget-publication.ts（staging・既定無効・許可した WS と OAuth クライアント）。
 * ここは「Claude に何を見せるか」と「書き込まない適用の応答」だけを持ち、編集の処理そのもの
 * （開く・プレビュー・適用）は ChatGPT 経路と同じ handler を使う。
 */

/**
 * open / preview のツール定義に付ける `_meta`。
 *
 * MCP Apps 標準のネストした `ui.resourceUri`（Claude の quickstart がこの形を求める）と、
 * 公式の helper（`registerAppTool`）が併記する旧来の平らなキー `ui/resourceUri` を付ける。
 * ChatGPT 独自のキー（`openai/*`）は付けない（Claude には意味が無く、ChatGPT 経路と混ぜない）。
 */
export const claudeEditorToolMeta = (): Record<string, unknown> => ({
  ui: { resourceUri: DESIGN_EDITOR_WIDGET_URI },
  'ui/resourceUri': DESIGN_EDITOR_WIDGET_URI,
});

/**
 * ツールの説明を Claude 向けに直す。ChatGPT 経路の説明（「ChatGPT 内の編集画面」）を
 * そのまま渡すと、Claude のモデルが経路を取り違えて案内する。ChatGPT 経路の定義は変えない。
 */
export const claudeEditorDescription = (description: string): string =>
  description
    .replaceAll('ChatGPT 内の', 'Claude 内の')
    .replaceAll(
      PREVIEW_IMAGE_SENTENCE_FOR_MODEL,
      PREVIEW_IMAGE_SENTENCE_FOR_CLAUDE,
    );

/**
 * preview_design_changes の説明のうち、モデルに画像が付く前提の文（ChatGPT 経路）。
 * Claude 向けの接続ではプレビュー画像をモデルに付けない（CLAUDE_EDITOR_RESULT_OPTIONS。
 * PRJ-3-3452）ので、ユーザーに画面で確かめてもらう文に置き換える
 */
export const PREVIEW_IMAGE_SENTENCE_FOR_MODEL =
  '結果には適用後の見た目のプレビュー画像が付くので、揃え・文字の重なり・はみ出し・余白が意図どおりかを画像で確かめてから、ユーザーに「適用」を案内してください。';
const PREVIEW_IMAGE_SENTENCE_FOR_CLAUDE =
  '適用後の見た目は画面にだけ表示されます（この接続では画像はモデルに渡りません）。揃え・文字の重なり・はみ出し・余白が意図どおりかをユーザーに画面で確かめてもらってから、「適用」を案内してください。';

/**
 * 結果の大きさの記録（ログ用）。中身（文言・画像・ID）は持たない。
 *
 * Claude（claude.ai / Desktop）は結果がおよそ 15 万字を超えると UI を描画しない
 * （Claude の MCP Apps troubleshooting）。プレビュー画像は base64 で `content` の image と
 * `_meta` の両方に載るので、実機で描画されないときに大きさが原因かを切り分けるために測る。
 */
export type ClaudeEditorResultSize = {
  tool: string;
  isError: boolean;
  /** 結果全体を JSON にした文字数 */
  totalChars: number;
  /** `content` の image ブロックの数と、その base64 の合計文字数 */
  contentImages: number;
  contentImageChars: number;
  /** `_meta` のプレビュー（ウィジェット用）のページ数 */
  metaPreviewPages: number;
};

export const measureClaudeEditorResult = (
  tool: string,
  result: DesignEditorToolResult,
): ClaudeEditorResultSize => {
  let contentImages = 0;
  let contentImageChars = 0;
  for (const block of result.content as ReadonlyArray<{
    type: string;
    data?: unknown;
  }>) {
    if (block.type === 'image') {
      contentImages += 1;
      if (typeof block.data === 'string')
        contentImageChars += block.data.length;
    }
  }
  const preview = result._meta?.[DESIGN_PREVIEW_META_KEY] as
    | { pages?: unknown }
    | undefined;
  return {
    tool,
    isError: result.isError === true,
    totalChars: JSON.stringify(result).length,
    contentImages,
    contentImageChars,
    metaPreviewPages: Array.isArray(preview?.pages) ? preview.pages.length : 0,
  };
};

export const logClaudeEditorResultSize = (
  tool: string,
  result: DesignEditorToolResult,
  // 経路とクライアントの大まかな種類（識別子は載せない。PRJ-3-3452）
  context: { route?: string; clientKind?: string; mcpClient?: string } = {},
): void => {
  console.log(
    JSON.stringify({
      event: 'claude_editor_result_size',
      ...context,
      ...measureClaudeEditorResult(tool, result),
    }),
  );
};

/** 診断の応答の文言。ウィジェットはこれをそのまま表示する（反映したとは書かない）。 */
export const CLAUDE_APPLY_DIAGNOSTIC_MESSAGE =
  '検証用の診断モードです。「適用」の呼び出しを受け付けましたが、テンプレートは保存していません（変更は反映されていません）。';

/**
 * 書き込まない適用（親タスクの G2）。
 *
 * 同じ名前・同じ入力・同じ権限（call ガードで WRITE 以上）のまま、API を一切呼ばずに
 * 「呼ばれた」ことだけを返す。Claude のモデルからは呼べず（`ui.visibility: ['app']`）、
 * ウィジェットのボタンからだけ呼べることを、このログ（`claude_editor_apply_diagnostic`）と
 * 実機の操作を突き合わせて確かめる。ログに残すのは executionId（ウィジェットが変更案ごとに
 * 作る乱数）と proposalToken の有無だけで、帳票の中身・トークンは残さない。
 *
 * 結果は失敗（isError）にする。ウィジェットが「反映しました」と表示しないため
 * （`view: 'applied'` でない結果は文言をそのまま出し、executionId を捨てる）。
 */
export const handleClaudeApplyDiagnostic = (
  input: ApplyDesignChangesInput,
): DesignEditorToolResult => {
  console.log(
    JSON.stringify({
      event: 'claude_editor_apply_diagnostic',
      executionId: input.executionId,
      hasProposalToken:
        typeof input.proposalToken === 'string' &&
        input.proposalToken.length > 0,
    }),
  );
  return {
    content: [{ type: 'text', text: CLAUDE_APPLY_DIAGNOSTIC_MESSAGE }],
    structuredContent: {
      view: 'apply_diagnostic',
      applied: false,
      designId: input.designId,
    },
    isError: true,
  };
};
