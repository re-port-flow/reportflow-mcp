import { z } from 'zod';
import { AuthRequiredError, getAuthWorkspaceId } from '../auth.js';
import { HttpError, WRITE_REJECTED_STATUSES } from '../http.js';
import { PLAN_REQUIRED_MESSAGE, type ToolContentBlock } from '../tool-guard.js';
import {
  CLAUDE_PREVIEW_COMPACT,
  CLAUDE_RESULT_MAX_BYTES,
  type PreviewCompactOptions,
  type PreviewImagePage,
} from './preview-image.js';
import type {
  DesignOpsObject,
  DesignOpsPage,
  DesignOpsPageSizeMm,
  DesignOpsPageSizePt,
  DesignOpsParameter,
  DesignOpsPngPage,
  DesignOpsStateResponse,
} from '../design-ops-client.js';

/**
 * ChatGPT 内のデザイン編集（PRJ-3-2678 / ST5 = PRJ-3-2679）の 4 ツール
 * （open_design_editor / create_blank_design（PRJ-3-3145）/ preview_design_changes /
 * apply_design_changes）の共通部品。
 *
 * 一次仕様: Notion「ChatGPT内デザイン編集（MCP Apps ウィジェット）一次仕様案」
 * 判断記録（2026-11-07）: ネイティブ widget（B）＋「ReportFlow で開く」（C）／
 * AI の変更は**プレビューの後にユーザーが適用**／新ツールは HTTP の ChatGPT App
 * 経路（`?widgets=1`、または上流が受理した ChatGPT 宛てトークン: `chatgpt-app` か
 * `client_platform: chatgpt`）のときだけ。
 */

/**
 * HTTP の ChatGPT App 経路のときだけ登録するツール。stdio と通常の HTTP には
 * 出さない（既存クライアントのツール集合を変えない）。テストもこの一覧を使う。
 */
export const DESIGN_EDITOR_TOOL_NAMES: readonly string[] = [
  'open_design_editor',
  'create_blank_design',
  'preview_design_changes',
  'apply_design_changes',
];

/**
 * プレビュー画像を載せる `_meta` のキー。`_meta` はウィジェットにだけ渡りモデルには見えない
 * （OpenAI Apps SDK）。画像は大きく、モデルが読む必要も無いので structuredContent に入れない。
 */
export const DESIGN_PREVIEW_META_KEY = 'reportflow/preview';

/** プレビューした batch を、適用ボタンのためにウィジェットへ渡す `_meta` のキー */
export const DESIGN_PROPOSAL_META_KEY = 'reportflow/proposal';

/**
 * ウィジェットに表示する内容（structuredContent と同じもの）を重ねて載せる `_meta` のキー
 * （PRJ-3-2707）。2026-11-09 の stg の ChatGPT では、ウィジェットに届いたツール結果が
 * `content` と `_meta` だけで、structuredContent が無かった（`window.openai.toolOutput` も null。
 * ウィジェットの診断「tool-result{content,_meta} / toolOutput=なし」）。同じ症状の報告は
 * OpenAI のフォーラムにもあり、原因は確定していない。届いている `_meta` にも載せて、
 * ウィジェットは structuredContent が無いときにここから読む。
 */
export const WIDGET_VIEW_META_KEY = 'reportflow/view';

/** structuredContent があれば、同じものを `_meta[WIDGET_VIEW_META_KEY]` にも載せる */
export const withViewMeta = <
  R extends {
    structuredContent?: Record<string, unknown>;
    _meta?: Record<string, unknown>;
  },
>(
  result: R,
): R =>
  result.structuredContent === undefined
    ? result
    : {
        ...result,
        _meta: {
          ...(result._meta ?? {}),
          [WIDGET_VIEW_META_KEY]: result.structuredContent,
        },
      };

export type DesignEditorToolResult = {
  /** 先頭は必ず text。成功した開く・プレビューは、その後ろにプレビュー画像を付ける */
  content: [{ type: 'text'; text: string }, ...ToolContentBlock[]];
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
  isError?: true;
};

export const designIdInputSchema = z
  .string()
  .min(1)
  .max(128)
  .describe(
    'designId（テンプレートの ID。list_templates / search の結果や copy_gallery_template の戻り値の designId）',
  );

/**
 * デザイン操作の batch。中身（操作の種類・プロパティ）は API 側の core
 * （parseAgentOperationBatch）が唯一の検証で、ここでは形と件数だけを見る
 * （ここで操作の型を写すと core に操作が増えたときに片方だけ古くなる）。
 */
export const MAX_OPERATIONS_PER_BATCH = 50;

/**
 * パラメータ操作の説明（PRJ-3-3125）。以前は「add_parameter / update_parameter / delete_parameter
 * などがある」と名前だけで、モデルはフィールドも value の形も文字への紐付け方も分からず、
 * ChatGPT からパラメータを作成・編集できなかった（2026-12-05 kobori 報告）。
 *
 * 内容は core の `describeAgentOperations()`（report-flow-core `app/src/agent-ops/validate.ts`）と
 * `OPERATION_FIELDS` / `PARAMETER_FIELDS` / `EXAMPLE_VALUE_TYPES` / `ARRAY_VALUE_EXAMPLE` /
 * `OBJECT_VALUE_EXAMPLE` と、`apply.ts` の addParameter / updateParameter / deleteParameter の規則に
 * 合わせる（MCP は core に依存していないので写す。core の操作が変わったらここも直す）。
 */
const PARAMETER_OPERATIONS_GUIDE =
  'パラメータ（帳票を出すたびに値を差し込む欄。open_design_editor の parameters）の操作: ' +
  '作成は add_parameter（{ "kind": "add_parameter", "ref": "$customerTel", "parameter": { "key": "customerTel", "type": "string", "label": "電話番号", "value": "03-0000-0000" } }）。' +
  'parameter に書けるのは key / type / value / label / description / indexable だけ。key（必須）は変数名で、文字・数字・_ だけ（空白・ドット・記号・$ は不可）。トップレベルの key は大文字小文字を区別せず重複できない（duplicate_key）。' +
  'type（必須）は string / number / date / url / boolean / object / array。value はサンプル値（エディタのプレビュー・確認用。帳票を出すときは呼び出し側が値を渡す）。' +
  'indexable（検索項目）は string / number / date だけ true にできる。ref は $ で始まる英数字の一時 ID で、同じ batch の後続の操作からパラメータの id の代わりに指せる。' +
  'object の value は子パラメータを 1 段で並べる（例: [{"key":"zipCode","type":"string","value":"100-0001"},{"key":"city","type":"string","value":"千代田区"}]。子は 1 つ以上必須）。' +
  'array の value は行の配列で、各行に子パラメータを並べる 2 段の配列（例: [[{"key":"itemName","type":"string","value":"品名A"},{"key":"quantity","type":"number","value":2}],[{"key":"itemName","type":"string","value":"品名B"},{"key":"quantity","type":"number","value":1}]]。1 行以上必須で、各行の子の key と type はそろえる）。明細の行ごとの値（品名・数量・単価など）は、トップレベルのパラメータにせず array の子にする。' +
  '変更は update_parameter（{ "kind": "update_parameter", "parameterId": "<パラメータの id>", "patch": { "label": "電話番号（代表）" } }。patch には変えるものだけを書く）。type を変えるときは新しい型の value も必須。' +
  'object / array の子（parameters[].children[] の id）を update_parameter で指すと label / description / indexable だけ変えられる。子の追加・削除・key・type を変えるときは、親の id を指して value 全体を書き直す（今のサンプル値はモデルには渡していないので、書き直すとサンプル値は送った value に置き換わる。そのことをユーザーに伝える。親の type を変えなければ、同じ key の子は id が引き継がれるので、表の列などの参照は切れない。key を変えた子は新しい id になる）。' +
  '削除は delete_parameter（{ "kind": "delete_parameter", "parameterId": "<id>" }）。オブジェクトから参照されているパラメータは reference_in_use で拒否されるので、先に参照しているオブジェクトを消すか参照を外す。' +
  'パラメータを作っただけでは帳票に出ない（text の text は固定文字）。値を出すには text の calculator を { "isVariable": true, "ast": { "type": "literalVariable", "variableId": "<パラメータの id か同じ batch の ref>" } } にする（add_object の props か update_object の patch。エディタでは「@パラメータ名」と表示される）。ラベル（固定文字）と値は別の text にする。' +
  '明細の表は table の tableName に array パラメータの id を入れ、columns の各列の calculator の variableId に子の id を入れる。新しく作った array の子には一時 ID が無いので、作った batch を適用した後に open_design_editor を開き直して子の id を読み、次の batch で表に紐付ける。' +
  'パラメータを指す欄（calculator の variableId・checkbox の checkedParamId・qr の qrText・barcode の code・image の srcParamKey（url 型））に入れるのはパラメータの id か同じ batch の ref。値や key は入れない（table の tableName・グラフの chartName だけは key でもよい）。' +
  '今どのオブジェクトがどのパラメータを参照しているかは open_design_editor の objects[].parameterIds で分かる（parameterIdsTruncated が付いたオブジェクトは全部ではない。omittedObjects・omittedPages で要約から省いたオブジェクト・ページの参照は出ないので、parameterIds に無くても参照されていることがある。省いた分は open_design_editor を pages・objectOffset（childrenOmitted が付いたオブジェクトの子孫は parentObjectId）で呼び直すと取れる。delete_parameter が reference_in_use で拒否されたら、まだどこかが参照している）。どこからも参照されていないパラメータも作れる（エラーにはならない）。';

/** 用紙の値（pt）が、幅・高さとも正の有限な数か（API の値を信用しない） */
export const asPageSizePt = (
  value: unknown,
): DesignOpsPageSizePt | undefined => {
  if (value === null || typeof value !== 'object') return undefined;
  const { widthPt, heightPt } = value as Record<string, unknown>;
  const valid = (n: unknown): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n > 0;
  return valid(widthPt) && valid(heightPt) ? { widthPt, heightPt } : undefined;
};

/**
 * API が返した用紙の大きさ（pt）が、頼んだ大きさ（mm）か。API は pt の整数に丸めるので
 * 1pt 未満の差は同じとみなす。`pageSize` を知らない古い API は値を返さず、黙って無視する
 * （reposts-api の ValidationPipe は未知の項目を捨てる）ので、ここで見分ける
 */
export const isRequestedPageSize = (
  actual: unknown,
  requested: DesignOpsPageSizeMm,
): boolean => {
  const size = asPageSizePt(actual);
  if (!size) return false;
  const near = (pt: number, mm: number) => Math.abs(pt - (mm * 72) / 25.4) < 1;
  return (
    near(size.widthPt, requested.widthMm) &&
    near(size.heightPt, requested.heightMm)
  );
};

/** 用紙の大きさの変更案（PRJ-3-3379）。範囲の検証は API（core）が行う */
export const pageSizeInputSchema = z
  .object({
    widthMm: z.number().positive(),
    heightMm: z.number().positive(),
  })
  .describe(
    '用紙の大きさを変えるときだけ渡す（mm。例: A4 横は { "widthMm": 297, "heightMm": 210 }、A4 縦は { "widthMm": 210, "heightMm": 297 }）。縦横の向きも幅と高さで表す。テンプレート全体（全ページ）に効き、ページごとには変えられない。背景画像は新しい用紙に合わせて表示されるが、文字・図形・表の位置と大きさは変わらないので、はみ出しや余白はプレビューの見た目で確かめ（画像が添付されない接続では、ユーザーに画面で見てもらう）、直すなら同じ変更案の batch に update_object を入れる。',
  );

const batchOperationsSchema = z
  .array(z.record(z.string(), z.unknown()))
  .max(MAX_OPERATIONS_PER_BATCH);

/**
 * 適用に渡す batch。用紙の大きさだけの変更案は操作 0 件の batch で運ぶ。操作の書き方の
 * 長い説明は付けない
 * （apply_design_changes は画面の「適用」から呼ばれ、モデルは引数を組み立てない）
 */
export const applyBatchInputSchema = z
  .object({ schemaVersion: z.literal(2), operations: batchOperationsSchema })
  .describe(
    'プレビューした変更案の batch（用紙の大きさだけの変更は操作 0 件）',
  );

export const designBatchInputSchema = z
  .object({
    schemaVersion: z.literal(2),
    operations: batchOperationsSchema.min(1),
  })
  .describe(
    'デザイン操作の batch。{ "schemaVersion": 2, "operations": [...] }。ID は open_design_editor の結果（pages[].objects[].id）を使う。' +
      '操作の例: 文言の変更は { "kind": "update_object", "pageId": "<ページID>", "objectId": "<オブジェクトID>", "patch": { "text": "新しい文言" } }。' +
      '配置の変更も同じ update_object で、patch に位置・大きさ・揃えを入れる（例: { "x": 380, "y": 620, "width": 160, "align": "right" }）。' +
      '位置・大きさを変えられるプロパティ: x / y / width / height / rotation。text はさらに fontSize / align（left・center・right）/ verticalAlign（top・middle・bottom）/ fontWeight / lineHeight / padding。' +
      '座標の単位は pt（1/72 インチ）。用紙の大きさは open_design_editor の pageSize。現在の値は open_design_editor の pages[].objects[] の x / y / width / height。' +
      'x / y の基準は objects[].coordinateSpace で分かる: page はページ左上から、parent は親グループの左上から、layout は親グループ（alignDirection: row / column）が並べ方で位置を決めるので x / y は使われない。shifted はページ左上からの値だが、縦並び（column）のグループがその中の通常グループを並べ方の位置へ動かした分だけずれて描かれる（描画位置を (P, Q) にするには x = P − (pageX − x)、y = Q − (pageY − y)。column では主に y がずれる。pageX が無いときはずれが分からないので、プレビューの見た目で確かめる）。描画上のページ位置は objects[].pageX / pageY（layout の要素で、前にいる兄弟に大きさが描画時の計測で決まる文字・グループ・表がある、または親が揃え（alignmentEnabled）を使うと求められないので付かない。縦並び（column）のときはその子孫にも付かない。layout の要素どうしの x / y の差は描画に出ない（間隔は並べ方・gap・計測した大きさで決まる）。layout の要素の子孫（並べ方で置かれた通常グループの中の要素）は、縦並びのときそのグループが並べ方の位置へ動かされた分だけずれて描かれ（shifted）、横並び（row）のときはグループの枠だけが動いて中の要素は x / y の位置に描かれる。どちらでも、そのグループの中の要素どうしの x / y の差は描画でも保たれる。位置はプレビューの見た目で確かめる。画像が添付されない接続では、ユーザーに画面で見てもらう）。' +
      'coordinateSpace が無いとき（古い API）は次の規則で読む: ページ直下と、通常のグループの中のグループ以外の要素はページ左上から。通常のグループの中のグループは親グループの左上から。alignDirection のあるグループの子は並べ方で位置が決まり x / y は使われない。' +
      'coordinateSpace が layout の要素に x / y を指定すると position_controlled_by_layout で拒否される。動かすときは親グループの x / y・gap・groupPadding を変えるか、reorder_object で順番を変えるか、親グループの alignDirection を null にしてから x / y を指定する。' +
      'グループの x / y を変えると、中の要素も同じだけ動く（グループの中での位置関係は変わらない）。グループの alignDirection を null にすると、子は並んでいた位置にそのまま残り、以後は x / y で動かせる。付けたり row / column を切り替えたりすると、子の位置はグループの並べ方（groupPadding・gap・順番）で決まり直す（null にするときの注意: 描画は子を計測した大きさで並べるので、並び方向の大きさ（column なら height、row なら width）が計測で決まる子（文字・グループの幅と高さ、表の高さ）や大きさが保存されていない子があると、描画と同じ位置を求められず拒否される。揃え（alignmentEnabled: true）を使うグループは、揃えの枠の大きさが計測で決まるので、子によらず拒否される。その場合は alignDirection を付けたまま、グループの x / y・gap・groupPadding や reorder_object で調整する。move_object も、移す要素の移す前・移した後の位置が、その要素や祖先の並べ方で前にいる兄弟の計測した大きさで決まるとき、または揃えを使うグループの中にあるときは拒否される）。' +
      'グループの操作: 新しく作るのは group_objects（{ "kind": "group_objects", "pageId", "objectIds": [同じ親の 2 件以上], "props": { "label": "集計欄" } }。add_object では group を作れない）。解除は ungroup_object（{ "kind": "ungroup_object", "pageId", "objectId" }）。' +
      '既存の要素を別のグループへ移すのは move_object（{ "kind": "move_object", "pageId", "objectId", "groupId": "<移し先グループの ID。ページ直下へは null>" }。ページ直下・通常のグループへ移すときはページ上の位置を保つ。配置方向付きグループへ移すと末尾に並び、位置は並べ方で決まる。上の拒否の条件に当たると position_controlled_by_layout で拒否される。拒否されたときの置き直し方: 移すのがグループでない要素（文字・図形・画像など）で、移し先のグループの中を並べ方で置き直してよいなら、移し先に先に alignDirection（row / column）を付けてから移すと、位置は並べ方が決めるので移せる（移し元や移し先が揃えを使っていても移せる。移し先に今いる子も並べ直される。ページ直下は alignDirection を付けられないのでこの手は使えない。グループを移すときはこの手でも上の拒否の条件は変わらない）。同じ親の中の要素を横に並べたいだけ（例: 集計欄のラベルの横に金額を置く）なら、move_object を使わず、group_objects で並べたい要素をまとめ、できたグループに alignDirection: "row" を付ける）。枠と文字を一体で動かすときは、同じグループに入れてからグループの x / y を変える。' +
      PARAMETER_OPERATIONS_GUIDE +
      'ページの背景画像は update_page の patch.image（画像キー。外すときは null）で、重ねて置く画像オブジェクト（add_object の image）とは別。用紙の大きさは操作ではなく preview_design_changes の pageSize で変える。' +
      'ほかに add_object / delete_object / reorder_object / add_page / update_page などがある',
  );

/**
 * widget を描画するツール（outputTemplate 付き）の結果に、失敗の理由を structuredContent でも
 * 載せる。ツール本体の失敗は {@link errorResult} が載せるが、ツール本体より前で拒否された
 * 結果（権限の call ガード `tool-guard.ts` の denialResult など）は content だけを持つ。
 * そのまま widget に届くと理由が出ず「読み込めませんでした」だけになる（PRJ-3-2679 の
 * セルフレビュー。独立検証で再現）。
 */
/** ツール入力に designId があれば `{ designId }` を返す（失敗の結果に付けて「読み直す」に使う） */
const designIdOf = (input: unknown): { designId?: string } => {
  if (input === null || typeof input !== 'object') return {};
  const value = (input as { designId?: unknown }).designId;
  return typeof value === 'string' && value !== ''
    ? { designId: clipId(value) }
    : {};
};

export const withErrorView =
  <
    I,
    R extends {
      content: ToolContentBlock[];
      isError?: boolean;
    },
  >(
    handler: (input: I) => Promise<R>,
  ): ((
    input: I,
  ) => Promise<R & { structuredContent?: Record<string, unknown> }>) =>
  async (input) =>
    withViewMeta(
      (await withErrorViewOnly(handler)(input)) as R & {
        structuredContent?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      },
    );

const withErrorViewOnly =
  <
    I,
    R extends {
      content: ToolContentBlock[];
      isError?: boolean;
    },
  >(
    handler: (input: I) => Promise<R>,
  ): ((
    input: I,
  ) => Promise<R & { structuredContent?: Record<string, unknown> }>) =>
  async (input) => {
    let result: R & { structuredContent?: Record<string, unknown> };
    try {
      result = await handler(input);
    } catch (err) {
      // 想定外の例外も SDK が isError の結果に変えるが、structuredContent が無いので
      // widget に理由が届かない。ここで同じ形の失敗にして理由を載せる
      const message = err instanceof Error ? err.message : String(err);
      return {
        content: [{ type: 'text', text: `エラー: ${message}` }],
        isError: true,
        structuredContent: { view: 'error', message, ...designIdOf(input) },
      } as unknown as R & { structuredContent?: Record<string, unknown> };
    }
    if (result.isError !== true) return result;
    if (result.structuredContent !== undefined) {
      // 失敗の結果に designId が無いと、widget に「読み直す」を出せない
      return result.structuredContent['view'] === 'error' &&
        result.structuredContent['designId'] === undefined
        ? {
            ...result,
            structuredContent: {
              ...result.structuredContent,
              ...designIdOf(input),
            },
          }
        : result;
    }
    const text = result.content
      .flatMap((part) => (part.type === 'text' ? [part.text] : []))
      .join('\n')
      .replace(/^エラー:\s*/, '');
    return {
      ...result,
      structuredContent: { view: 'error', message: text, ...designIdOf(input) },
    };
  };

/**
 * 失敗の結果。ウィジェットはホストから structuredContent しか受け取れない（content の text は
 * 届かない）ので、理由を `view: 'error'` で structuredContent にも載せる。載せないと
 * 開く・プレビューの失敗がウィジェット上で「読み込めませんでした」だけになり、理由が出ない
 * （reportflow-mcp#208 の指摘の横展開）。
 */
/**
 * モデルに見せるプレビュー画像の上限（PRJ-3-2678）。
 *
 * プレビューの PNG は、以前はウィジェットにだけ（`_meta`）渡していたので、モデルは
 * 自分の変更案の見た目を確かめられなかった（「右揃えになっているか・重なりが無いかは
 * 未確認です」としか言えない。2026-11-09 stg の ChatGPT で発生）。content に画像として
 * 付けてモデルにも見せる。ページ数と base64 の合計に上限を置き、超えた分は付けない
 * （会話の文脈を圧迫しない）。ウィジェットへ渡すページにも、結果全体の大きさの上限から
 * 決めた予算を置く（PRJ-3-3211。`preview-image.ts` の previewImageBudget）。
 */
export const MODEL_PREVIEW_MAX_PAGES = 3;
/**
 * 合計の上限は、ウィジェット向け（`WIDGET_PREVIEW_MAX_BASE64_CHARS`）と同じ大きさにする。
 * 以前の 2,000,000 では、200DPI の PNG 1 枚（約 1MB）を content と _meta の両方に載せた
 * 結果が ChatGPT の上限（約 1MiB）を超え、結果ごと捨てられた（PRJ-3-3211）。
 */
export const MODEL_PREVIEW_MAX_BASE64_CHARS = 350_000;

/**
 * プレビューの PNG をモデル向けの image ブロックにする（上限を超えた分は付けない）。
 * `attachedPages` は付けた画像のページ番号（image ブロックにはページ番号が付かないので、
 * 本文でどのページかを伝えるため）。
 */
export const previewImageBlocks = (
  pages: PreviewImagePage[],
  // 結果全体の大きさから決めた予算（PRJ-3-3211 の previewImageBudget）。省略時は固定の上限
  maxChars: number = MODEL_PREVIEW_MAX_BASE64_CHARS,
): { blocks: ToolContentBlock[]; attachedPages: number[]; omitted: number } => {
  const blocks: ToolContentBlock[] = [];
  const attachedPages: number[] = [];
  let total = 0;
  for (const page of pages) {
    if (blocks.length >= MODEL_PREVIEW_MAX_PAGES) break;
    if (
      total + page.pngBase64.length >
      Math.min(maxChars, MODEL_PREVIEW_MAX_BASE64_CHARS)
    )
      break;
    total += page.pngBase64.length;
    blocks.push({
      type: 'image',
      data: page.pngBase64,
      mimeType: page.mimeType,
    });
    attachedPages.push(page.page);
  }
  return { blocks, attachedPages, omitted: pages.length - blocks.length };
};

/**
 * プレビュー画像についてモデルに伝える文（PRJ-3-2706）。3 つを分ける:
 * - 画像が 1 枚も無い（描画できなかった）: 見た目は未確認
 * - 画像はあるが大きすぎてモデルには付けていない: 画面には表示されている
 * - 付けた: どのページを付けたか（と、付けなかったページ数）
 * 2 つ目を「取得できませんでした」と書くと、画面に画像が出ているのにモデルが
 * 「取得できなかった」と伝えて食い違う（reportflow-mcp#212 の指摘）。
 */
export const previewImageNote = (
  pages: DesignOpsPngPage[],
  images: ReturnType<typeof previewImageBlocks>,
  attachedHint: string,
  // 画面（ウィジェット）に表示したページ数。結果の大きさの上限で全ページは載らないことがある
  // （PRJ-3-3211）。省略時は全ページを表示したとみなす
  shownPages: number = pages.length,
  // モデルに画像をわざと付けない（Claude 向け。PRJ-3-3452）。大きさが理由ではないことを伝える
  modelImagesOff = false,
): string => {
  if (pages.length === 0) {
    return 'プレビュー画像は取得できませんでした。見た目は確認できていないことを、ユーザーに伝えてください。';
  }
  const notShown =
    shownPages < pages.length
      ? `画面に表示したのは ${shownPages} ページ分で、残り ${pages.length - shownPages} ページは大きすぎるため表示していません（ReportFlow で開くと確認できます）。`
      : '';
  if (images.blocks.length === 0) {
    if (shownPages === 0) {
      return `プレビュー画像（${pages.length} ページ）は大きすぎるため、画面にも表示できず添付もしていません。見た目は確認できていないことを、ユーザーに伝えてください（ReportFlow で開くと確認できます）。`;
    }
    return modelImagesOff
      ? `プレビュー画像（${pages.length} ページ）は画面に表示しています。この接続では結果を小さく保つため、画像はモデルには渡していません。見た目はユーザーに画面で確かめてもらってください。${notShown}`
      : `プレビュー画像（${pages.length} ページ）は画面に表示していますが、大きすぎるため画像を添付していません。見た目は確認できていないことを、ユーザーに伝えてください。${notShown}`;
  }
  const omitted =
    images.omitted > 0
      ? `残り ${images.omitted} ページの画像は添付していません${notShown ? '。' : '（画面には表示されます）。'}`
      : '';
  return `プレビュー画像（${images.attachedPages.join('・')} ページ目）を添付しました。${attachedHint}${omitted}${notShown}`;
};

export const errorResult = (text: string): DesignEditorToolResult => ({
  content: [{ type: 'text', text: `エラー: ${text}` }],
  structuredContent: { view: 'error', message: text },
  isError: true,
});

/**
 * 対象ワークスペースはアクセストークンの `workspace_id` に固定する（引数では受けない。
 * copy_gallery_template と同じ規則）。
 */
export const resolveWorkspaceId = async (): Promise<
  { workspaceId: string } | { error: DesignEditorToolResult }
> => {
  try {
    const workspaceId = await getAuthWorkspaceId();
    if (!workspaceId) {
      return {
        error: errorResult(
          'アクセストークンにワークスペースが紐づいていません。認可（接続）をやり直し、同意画面でワークスペースを選択してください。',
        ),
      };
    }
    return { workspaceId };
  } catch (err) {
    if (err instanceof AuthRequiredError) {
      return { error: errorResult(err.message) };
    }
    throw err;
  }
};

/*
 * モデルに渡す要約の上限（帳票本文で文脈を圧迫しない）。上限は**すべての経路**に掛ける:
 * ページ数・ページごとのオブジェクト（子孫を含む）・入れ子の深さ・パラメータ数・文字列長。
 * 省略したものは omitted* で件数を返し、モデルが「全部ではない」と分かるようにする
 * （reportflow-mcp#208 のレビュー指摘: 子孫が件数上限の外にあった）。
 */
/** 文言・ラベル・パラメータ key の文字数の上限 */
export const MAX_TEXT_CHARS = 200;
/** 1 ページあたりに要約するオブジェクト数の上限（グループ・表の子孫を含む） */
export const MAX_OBJECTS_PER_PAGE = 150;
/** 要約する入れ子の深さの上限（ページ直下 = 1） */
export const MAX_OBJECT_DEPTH = 3;
/** 要約するページ数の上限 */
export const MAX_PAGES = 30;
/** 要約するパラメータ数の上限 */
export const MAX_PARAMETERS = 200;
/**
 * 要約全体（全ページ合計）のオブジェクト数の上限。ページごとの上限だけだと
 * 30 ページ × 150 件まで渡りうるので、全体にも 1 つ予算を持つ（reportflow-mcp#208 の指摘）
 */
export const MAX_TOTAL_OBJECTS = 400;
/** id・objectType・type など識別子の文字数の上限（API の値を信用しない） */
export const MAX_ID_CHARS = 128;

const clipId = (value: string): string => value.slice(0, MAX_ID_CHARS);

const clip = (text: string): string =>
  text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;

const isObjectLike = (value: unknown): value is DesignOpsObject =>
  value !== null && typeof value === 'object';

/**
 * API の値（入れ子のオブジェクト・パラメータ・式の木）を辿る深さの上限（PRJ-3-3125）。
 * 値を信用しないので、深すぎる入れ子で再帰が溢れて要約ごと失敗しないようにする
 */
export const MAX_SCAN_DEPTH = 32;

/** オブジェクトとその子孫の数（省略した件数を数えるため。上限より深い分は数えない） */
const countWithDescendants = (object: DesignOpsObject, depth = 1): number =>
  1 +
  (depth < MAX_SCAN_DEPTH && Array.isArray(object.objectSchemes)
    ? object.objectSchemes
        .filter(isObjectLike)
        .reduce((sum, child) => sum + countWithDescendants(child, depth + 1), 0)
    : 0);

/** ページごとの件数の予算。子孫も同じ予算から引く */
type ObjectBudget = {
  left: number;
  omitted: number;
  /** 予算切れで省いた件数（深さの上限で省いた分は含めない。取り直すかの判定に使う） */
  exhausted: number;
  /** 取り直しのために捨てたオブジェクトに使った予算。全体の予算（total）から引かない */
  refund: number;
  /** ページ位置を引くための、このページの ID と位置の索引 */
  pageId: string;
  positions: PositionIndex;
  /** 参照先のパラメータを引くための索引（PRJ-3-3125） */
  parameters: ParameterIndex;
};

type ObjectSummary = {
  id: string;
  objectType: string;
  label?: string;
  text?: string;
  /**
   * `text` を上限で切ったか。切った文言をそのまま書き戻すと本文が欠けるので、
   * ウィジェットは切った文言を編集させない（モデルにも「全文ではない」と伝わる）
   */
  textTruncated?: true;
  /** このオブジェクトが参照しているパラメータの id（PRJ-3-3125。state に実在するものだけ） */
  parameterIds?: string[];
  /** parameterIds が全部ではない（件数・深さの上限で切った） */
  parameterIdsTruncated?: true;
  children?: ObjectSummary[];
  /**
   * 子孫の一部（深さ・件数の上限で）をこの要約に入れなかった（PRJ-3-3211）。
   * open_design_editor を parentObjectId にこのオブジェクトの id を渡して呼び直すと、子孫を取れる
   */
  childrenOmitted?: true;
} & LayoutSummary &
  PositionSummary;

/**
 * 描画上のページ位置と x / y の基準（PRJ-3-2772）。保存座標の基準は入れ物で違い、x / y だけでは
 * ページ基準か親グループ基準か分からなかった（2026-11-12 stg）。API が返したときだけ付ける
 */
type PositionSummary = {
  pageX?: number;
  pageY?: number;
  coordinateSpace?: 'page' | 'parent' | 'layout' | 'shifted';
};

const COORDINATE_SPACES = new Set(['page', 'parent', 'layout', 'shifted']);

/** API の objectPositions を、ページ ID とオブジェクト ID で引ける形にする（形の正しいものだけ） */
type PositionIndex = Map<string, PositionSummary>;

const positionKey = (pageId: string, objectId: string) =>
  `${pageId}\u0000${objectId}`;

const indexPositions = (positions: unknown): PositionIndex => {
  const index: PositionIndex = new Map();
  if (!Array.isArray(positions)) return index;
  for (const entry of positions) {
    if (entry === null || typeof entry !== 'object') continue;
    const { pageId, id, pageX, pageY, coordinateSpace } = entry as Record<
      string,
      unknown
    >;
    if (
      typeof pageId !== 'string' ||
      typeof id !== 'string' ||
      typeof coordinateSpace !== 'string' ||
      !COORDINATE_SPACES.has(coordinateSpace)
    ) {
      continue;
    }
    // ページ位置は、API が描画と同じ位置を求められたときだけ来る（並べ方で決まる子で、前にいる兄弟の大きさが
    // 計測で決まるときは来ない。core#275）。片方だけ・数でない値は付けない
    const hasPosition =
      typeof pageX === 'number' &&
      Number.isFinite(pageX) &&
      typeof pageY === 'number' &&
      Number.isFinite(pageY);
    index.set(positionKey(pageId, id), {
      ...(hasPosition ? { pageX: round1(pageX), pageY: round1(pageY) } : {}),
      coordinateSpace: coordinateSpace as PositionSummary['coordinateSpace'],
    });
  }
  return index;
};

/**
 * 配置の要約（PRJ-3-2678）。以前は座標を渡しておらず、モデルは位置・大きさ・揃えを変える
 * 操作を組めなかった（2026-11-12 stg の ChatGPT で、集計欄のプレビューが文言の変更だけになり
 * 「配置を直せていません」と返った）。保存されている値をそのまま渡す（座標の規約は batch の説明）。
 */
type LayoutSummary = {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  rotation?: number;
  fontSize?: number;
  align?: string;
  verticalAlign?: string;
  alignDirection?: string;
  alignmentEnabled?: true;
  fontWeight?: number | string;
  lineHeight?: number;
  padding?: number;
  gap?: number;
  groupPadding?: number;
};

/*
 * batch の説明で変え方を案内しているプロパティは、すべて今の値も渡す（説明だけあって現在値が
 * 無いと、モデルは「少し詰める」のような相対的な調整ができない。reportflow-mcp#220 の指摘）
 */
const LAYOUT_NUMBER_KEYS = [
  'x',
  'y',
  'width',
  'height',
  'rotation',
  'fontSize',
  'fontWeight',
  'lineHeight',
  'padding',
  'gap',
  'groupPadding',
] as const;
const LAYOUT_STRING_KEYS = [
  'align',
  'verticalAlign',
  'alignDirection',
  // fontWeight は数（700）でも文字列（'bold'）でも保存される
  'fontWeight',
] as const;

/** 小数第 1 位に丸める（文脈を圧迫しない。pt の 0.1 未満は見た目に出ない） */
const round1 = (value: number): number => Math.round(value * 10) / 10;

/**
 * 丸めてよいのは単位が pt の値だけ。lineHeight は倍率（1.15 → 1.1 で 4% ずれる）、
 * rotation は角度、fontWeight は太さの値で、丸めると「今の値のまま」書き戻したときに
 * 元の値が変わる（reportflow-mcp#220 の指摘）。単位が pt と分からないキーは丸めない。
 */
const PT_LAYOUT_KEYS: ReadonlySet<string> = new Set([
  'x',
  'y',
  'width',
  'height',
  'fontSize',
  'padding',
  'gap',
  'groupPadding',
]);

const summarizeLayout = (object: DesignOpsObject): LayoutSummary => {
  const out: Record<string, number | string | boolean> = {};
  for (const key of LAYOUT_NUMBER_KEYS) {
    const value = object[key];
    // 回転 0 は既定値なので省く（ほとんどのオブジェクトが持つ）
    if (key === 'rotation' && value === 0) continue;
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[key] = PT_LAYOUT_KEYS.has(key) ? round1(value) : value;
    }
  }
  for (const key of LAYOUT_STRING_KEYS) {
    const value = object[key];
    if (typeof value === 'string' && value !== '') out[key] = clipId(value);
  }
  // 揃え（alignmentEnabled）を使うグループでは alignDirection: null や外への move_object が拒否される
  // （batch の説明）。どのグループが使っているかを読めるよう、使っているときだけ渡す（既定は false）
  if (object.alignmentEnabled === true) out.alignmentEnabled = true;
  return out;
};

const summarizeObjects = (
  objects: unknown,
  budget: ObjectBudget,
  depth: number,
): ObjectSummary[] => {
  const list = Array.isArray(objects) ? objects.filter(isObjectLike) : [];
  const out: ObjectSummary[] = [];
  for (const object of list) {
    if (budget.left <= 0) {
      const count = countWithDescendants(object);
      budget.omitted += count;
      budget.exhausted += count;
      continue;
    }
    budget.left -= 1;
    out.push(summarizeObject(object, budget, depth));
  }
  return out;
};

const summarizeObject = (
  object: DesignOpsObject,
  budget: ObjectBudget,
  depth: number,
): ObjectSummary => {
  const children = Array.isArray(object.objectSchemes)
    ? object.objectSchemes.filter(isObjectLike)
    : [];
  if (children.length > 0 && depth >= MAX_OBJECT_DEPTH) {
    // 深すぎる子孫は要約せず、省略数にだけ数える
    budget.omitted += children.reduce(
      (sum, child) => sum + countWithDescendants(child),
      0,
    );
  }
  const childSummaries =
    children.length > 0 && depth < MAX_OBJECT_DEPTH
      ? summarizeObjects(children, budget, depth + 1)
      : undefined;
  return {
    id: typeof object.id === 'string' ? clipId(object.id) : '',
    objectType:
      typeof object.objectType === 'string' ? clipId(object.objectType) : '',
    ...(typeof object.label === 'string' && object.label !== ''
      ? { label: clip(object.label) }
      : {}),
    ...(typeof object.text === 'string' ? { text: clip(object.text) } : {}),
    ...(typeof object.text === 'string' && object.text.length > MAX_TEXT_CHARS
      ? { textTruncated: true as const }
      : {}),
    ...summarizeLayout(object),
    ...parameterIdsOf(object, budget.parameters),
    ...(typeof object.id === 'string'
      ? (budget.positions.get(positionKey(budget.pageId, object.id)) ?? {})
      : {}),
    ...(childSummaries !== undefined ? { children: childSummaries } : {}),
    ...(children.length > 0 &&
    (childSummaries === undefined || childSummaries.length < children.length)
      ? { childrenOmitted: true as const }
      : {}),
  };
};

/**
 * ページの中から id でオブジェクトを探す（入れ子も辿る）。深さの上限は置かない: 要約は
 * parentObjectId で開くたびに深さを 1 から数え直すので、どの深さの childrenOmitted も開けるようにする。
 * 再帰で溢れないよう、明示的なスタックで辿る
 */
export const findObjectInPage = (
  page: DesignOpsPage,
  objectId: string,
): DesignOpsObject | undefined => {
  const stack: unknown[] = Array.isArray(page.objectSchemes)
    ? [...page.objectSchemes].reverse()
    : [];
  while (stack.length > 0) {
    const object = stack.pop();
    if (!isObjectLike(object)) continue;
    if (object.id === objectId) return object;
    if (Array.isArray(object.objectSchemes))
      for (let i = object.objectSchemes.length - 1; i >= 0; i -= 1)
        stack.push(object.objectSchemes[i]);
  }
  return undefined;
};

/**
 * open_design_editor が要約する対象（ページ直下、または parentObjectId の子）のオブジェクト数。
 * parentObjectId が見つからなければ undefined（PRJ-3-3211。objectOffset が件数を超えたら空の成功にせず断るため）
 */
export const countObjectsAt = (
  page: DesignOpsPage,
  parentObjectId: string | undefined,
): number | undefined => {
  if (parentObjectId === undefined)
    return Array.isArray(page.objectSchemes)
      ? page.objectSchemes.filter(isObjectLike).length
      : 0;
  const parent = findObjectInPage(page, parentObjectId);
  if (parent === undefined) return undefined;
  return Array.isArray(parent.objectSchemes)
    ? parent.objectSchemes.filter(isObjectLike).length
    : 0;
};

/**
 * ページ直下のオブジェクトを要約する。`objectOffset` 個目（0 始まり）から始め、予算が尽きたら
 * 続きの位置を `nextObjectOffset` で返す（PRJ-3-3211）。以前は省いた件数しか返さず、モデルが
 * 省かれたオブジェクトを取り出す手段が無かった（大きいテンプレートの全ページを直せなかった）。
 */
const summarizeTopLevel = (
  objects: unknown,
  budget: ObjectBudget,
  objectOffset: number,
): { objects: ObjectSummary[]; nextObjectOffset?: number } => {
  const list = Array.isArray(objects) ? objects.filter(isObjectLike) : [];
  const out: ObjectSummary[] = [];
  let next: number | undefined;
  for (let index = objectOffset; index < list.length; index += 1) {
    const object = list[index];
    if (budget.left <= 0) {
      next ??= index;
      budget.omitted += countWithDescendants(object);
      continue;
    }
    const leftBefore = budget.left;
    const omittedBefore = budget.omitted;
    const exhaustedBefore = budget.exhausted;
    budget.left -= 1;
    const summary = summarizeObject(object, budget, 1);
    // 子孫の途中で予算が尽きたら、次はこのオブジェクトから取り直す（次の呼び出しは予算が満額）。
    // ただし最初の 1 件は取り直しても同じ所で尽きるので、そのまま進む（同じ位置を返し続けない）
    // 深さの上限だけで省いた子孫は取り直しても同じなので、予算切れで省いたときだけ捨てる
    if (budget.exhausted > exhaustedBefore && index > objectOffset) {
      next ??= index;
      // 要約の途中で捨てるので、使った予算を戻し（全体の予算にも計上しない）、
      // このオブジェクトと子孫をまるごと省略に数え直す。後ろの兄弟は予算 0 として扱う
      budget.left = 0;
      budget.omitted = omittedBefore + countWithDescendants(object);
      budget.exhausted = exhaustedBefore;
      budget.refund += leftBefore;
      continue;
    }
    out.push(summary);
  }
  return {
    objects: out,
    ...(next !== undefined ? { nextObjectOffset: next } : {}),
  };
};

const summarizePage = (
  page: DesignOpsPage,
  pageNumber: number,
  total: { left: number },
  positions: PositionIndex,
  parameters: ParameterIndex,
  objectOffset: number,
  parentObjectId: string | undefined,
) => {
  const allowance = Math.min(MAX_OBJECTS_PER_PAGE, Math.max(total.left, 0));
  const budget: ObjectBudget = {
    left: allowance,
    omitted: 0,
    exhausted: 0,
    refund: 0,
    pageId: typeof page.id === 'string' ? page.id : '',
    positions,
    parameters,
  };
  // parentObjectId を指定したときは、そのオブジェクトの子をページ直下と同じように要約する
  const parent =
    parentObjectId !== undefined
      ? findObjectInPage(page, parentObjectId)
      : undefined;
  const { objects, nextObjectOffset } = summarizeTopLevel(
    parentObjectId !== undefined ? parent?.objectSchemes : page.objectSchemes,
    budget,
    objectOffset,
  );
  total.left -= allowance - budget.left - budget.refund;
  return {
    id: typeof page.id === 'string' ? page.id : '',
    pageNumber,
    label: typeof page.label === 'string' ? clip(page.label) : '',
    ...(parentObjectId !== undefined
      ? { parentObjectId: clipId(parentObjectId) }
      : {}),
    ...(objectOffset > 0 ? { objectOffset } : {}),
    objects,
    ...(budget.omitted > 0 ? { omittedObjects: budget.omitted } : {}),
    ...(nextObjectOffset !== undefined ? { nextObjectOffset } : {}),
  };
};

/**
 * パラメータの要約（PRJ-3-3125）。定義（id・key・type・label・description・indexable）と、
 * object / array の子パラメータの定義を渡す。値（サンプルデータ）は渡さない（PRJ-3-2679 からの方針）。
 *
 * 以前は id / key / type / label だけで、子の id が無かった。子の id が無いと、モデルは子の表示名を
 * update_parameter で変えることも、表の列を子に紐付けることもできなかった。
 */
type ParameterSummary = {
  id: string;
  key: string;
  type: string;
  label?: string;
  description?: string;
  indexable?: true;
  /** object の子、array の行の子（core では各行が同じ子 ID を持つので、行をまたいで key ごとに 1 つ） */
  children?: ParameterSummary[];
  /** array のサンプル行の数（値そのものは渡さない。value を書き直すと何行が置き換わるかを伝える） */
  rowCount?: number;
  /** 上限（深さ・件数）で省いた子の数 */
  omittedChildren?: number;
};

/** 子パラメータの要約の上限（全パラメータ合計）。トップレベルは MAX_PARAMETERS で別に数える */
export const MAX_PARAMETER_CHILDREN = 400;
/** 子パラメータを要約する入れ子の深さの上限（トップレベル = 1） */
export const MAX_PARAMETER_DEPTH = 3;

const isParameterLike = (value: unknown): value is DesignOpsParameter =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * object / array の value から子パラメータを取り出す。array は全行を見て key ごとに最初の 1 つ
 * （行によって子がそろっていないテンプレートでも、どこかの行にある子は見せる）
 */
const childParametersOf = (
  parameter: DesignOpsParameter,
): DesignOpsParameter[] => {
  const { type, value } = parameter;
  if (!Array.isArray(value)) return [];
  if (type === 'object') return value.filter(isParameterLike);
  if (type !== 'array') return [];
  const seen = new Set<string>();
  const children: DesignOpsParameter[] = [];
  for (const row of value) {
    if (!Array.isArray(row)) continue;
    for (const child of row.filter(isParameterLike)) {
      const name = typeof child.key === 'string' ? child.key : '';
      if (seen.has(name)) continue;
      seen.add(name);
      children.push(child);
    }
  }
  return children;
};

/**
 * 省いた子の数。API の値を信用しないので、入れ子を辿る深さに上限を置く（深すぎる入れ子で
 * 再帰が溢れて open_design_editor ごと失敗しないように。上限より深い分は数えない）
 */
const countParameterTree = (
  parameter: DesignOpsParameter,
  depth = 1,
): number =>
  depth > MAX_SCAN_DEPTH
    ? 0
    : childParametersOf(parameter).reduce(
        (sum, child) => sum + 1 + countParameterTree(child, depth + 1),
        0,
      );

const summarizeParameter = (
  parameter: DesignOpsParameter,
  budget: { left: number },
  depth = 1,
): ParameterSummary => {
  const children = childParametersOf(parameter);
  const summarized: ParameterSummary[] = [];
  let omitted = 0;
  for (const child of children) {
    if (depth >= MAX_PARAMETER_DEPTH || budget.left <= 0) {
      omitted += 1 + countParameterTree(child);
      continue;
    }
    budget.left -= 1;
    summarized.push(summarizeParameter(child, budget, depth + 1));
  }
  return {
    id: typeof parameter.id === 'string' ? clipId(parameter.id) : '',
    key: typeof parameter.key === 'string' ? clip(parameter.key) : '',
    type: typeof parameter.type === 'string' ? clipId(parameter.type) : '',
    ...(typeof parameter.label === 'string' && parameter.label !== ''
      ? { label: clip(parameter.label) }
      : {}),
    ...(typeof parameter.description === 'string' &&
    parameter.description !== ''
      ? { description: clip(parameter.description) }
      : {}),
    ...(parameter.indexable === true ? { indexable: true as const } : {}),
    ...(summarized.length > 0 ? { children: summarized } : {}),
    ...(parameter.type === 'array' && Array.isArray(parameter.value)
      ? { rowCount: parameter.value.length }
      : {}),
    ...(omitted > 0 ? { omittedChildren: omitted } : {}),
  };
};

/**
 * パラメータを指すプロパティ（core の collectReferencesByKind が見る欄。PRJ-3-3125）。
 * 式（calculator・表の列・checkbox の checkedFormula など）の中の変数は variableId に入る
 */
const PARAMETER_REFERENCE_FIELDS: ReadonlySet<string> = new Set([
  'variableId',
  'tableName',
  'chartName',
  'checkedParamId',
  'qrText',
  'code',
  'srcParamKey',
]);

/**
 * id のほかに key でも参照できる欄。core `agent-ops/apply.ts` の collectReferencesByKind で、
 * tableName・chartName は byIdOrKey、checkedParamId・qrText・code・srcParamKey と式の variableId は
 * byId に入る（名前に Key と付く srcParamKey も id で解決される。2026-12-05 core main で確認）
 */
const KEY_REFERENCE_FIELDS: ReadonlySet<string> = new Set([
  'tableName',
  'chartName',
]);

/** 1 オブジェクトあたりに渡す参照先の数の上限 */
export const MAX_PARAMETER_REFS_PER_OBJECT = 20;

/**
 * object の子と、array の全行の子（重複を除かない）。参照の索引は、行によって同じ key の子の id が
 * 違うテンプレート（core の「各行が同じ子 ID」の前提が崩れたデータ）でも、どの行の子 id も実在として
 * 数える（要約の children は key ごとに 1 つの {@link childParametersOf}）
 */
const allChildParametersOf = (
  parameter: DesignOpsParameter,
): DesignOpsParameter[] => {
  const { type, value } = parameter;
  if (!Array.isArray(value)) return [];
  if (type === 'object') return value.filter(isParameterLike);
  if (type !== 'array') return [];
  return value.flatMap((row: unknown) =>
    Array.isArray(row) ? row.filter(isParameterLike) : [],
  );
};

/**
 * state に実在するパラメータの id と、トップレベルの key → id（tableName・chartName は key でもよい）。
 * truncated は深さの上限で子を辿りきれなかったこと（索引に無い id も実在するかもしれない）
 */
type ParameterIndex = {
  ids: Set<string>;
  keyToId: Map<string, string>;
  truncated: boolean;
};

const indexParameters = (parameters: DesignOpsParameter[]): ParameterIndex => {
  const ids = new Set<string>();
  const keyToId = new Map<string, string>();
  let truncated = false;
  const visit = (parameter: DesignOpsParameter, depth: number) => {
    if (typeof parameter.id === 'string' && parameter.id !== '') {
      ids.add(parameter.id);
    }
    const children = allChildParametersOf(parameter);
    if (depth > MAX_SCAN_DEPTH) {
      if (children.length > 0) truncated = true;
      return;
    }
    children.forEach((child) => visit(child, depth + 1));
  };
  for (const parameter of parameters) {
    visit(parameter, 1);
    if (
      typeof parameter.key === 'string' &&
      typeof parameter.id === 'string' &&
      parameter.id !== '' &&
      !keyToId.has(parameter.key)
    ) {
      keyToId.set(parameter.key, parameter.id);
    }
  }
  return { ids, keyToId, truncated };
};

/**
 * オブジェクトが参照しているパラメータの id（PRJ-3-3125）。子オブジェクト（objectSchemes）は
 * それぞれの要約で数えるので辿らない。state に実在する id（と、トップレベルの key）に一致するものだけを
 * 返す（どれにも一致しない値は参照切れ。core は既存の参照切れを許し、新しく作る参照切れだけを拒否する
 * ので、既存テンプレートには残りうる。参照先として渡さない）。
 * 件数の上限で切った・深さの上限で探しきれなかった（索引の側で子を辿りきれず、一致しない値が
 * その先の子を指しているかもしれないときを含む）ときは parameterIdsTruncated を付ける
 * （モデルが「参照されていない」と読み違えないように）
 */
const parameterIdsOf = (
  object: DesignOpsObject,
  index: ParameterIndex,
): { parameterIds?: string[]; parameterIdsTruncated?: true } => {
  if (index.ids.size === 0 && !index.truncated) return {};
  const found = new Set<string>();
  let truncated = false;
  const visit = (value: unknown, depth: number) => {
    if (value === null) return;
    if (depth > MAX_SCAN_DEPTH) {
      if (typeof value === 'object') truncated = true;
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    if (typeof value !== 'object') return;
    for (const [field, inner] of Object.entries(value)) {
      if (field === 'objectSchemes') continue;
      if (PARAMETER_REFERENCE_FIELDS.has(field) && typeof inner === 'string') {
        // key でも解決されるのは表の tableName・グラフの chartName だけ（core の danglingReferences）
        const id = index.ids.has(inner)
          ? inner
          : KEY_REFERENCE_FIELDS.has(field)
            ? index.keyToId.get(inner)
            : undefined;
        if (id !== undefined) found.add(id);
        // 索引が深さの上限で切れていたら、一致しない値は辿れなかった深い子への参照かもしれない
        else if (index.truncated && inner !== '') truncated = true;
        continue;
      }
      visit(inner, depth + 1);
    }
  };
  visit(object, 0);
  if (found.size > MAX_PARAMETER_REFS_PER_OBJECT) truncated = true;
  const ids = [...found].slice(0, MAX_PARAMETER_REFS_PER_OBJECT).map(clipId);
  return {
    ...(ids.length > 0 ? { parameterIds: ids } : {}),
    ...(truncated ? { parameterIdsTruncated: true as const } : {}),
  };
};

/** 用紙の大きさ（pt）。形が正しいときだけ返す */
const summarizePageSize = (
  pageSize: unknown,
): { pageSize?: { widthPt: number; heightPt: number } } => {
  if (pageSize === null || typeof pageSize !== 'object') return {};
  const { widthPt, heightPt } = pageSize as Record<string, unknown>;
  return typeof widthPt === 'number' &&
    Number.isFinite(widthPt) &&
    typeof heightPt === 'number' &&
    Number.isFinite(heightPt)
    ? { pageSize: { widthPt: round1(widthPt), heightPt: round1(heightPt) } }
    : {};
};

/**
 * モデルが操作を計画するための要約。ID・種類・文言（上限つき）と配置（位置・大きさ・揃え）、
 * 用紙の大きさ、パラメータの定義（子を含む）と各オブジェクトが参照しているパラメータを渡す。
 * 色などそのほかのスタイル・画像・パラメータの値は渡さない。
 */
export type DesignSummaryScope = {
  /** 要約するページの番号（1 始まり）。省略すると先頭から MAX_PAGES ページ */
  pages?: readonly number[];
  /** ページ直下のオブジェクトを何個目（0 始まり）から要約するか。pages を 1 つだけ指定したときに使う */
  objectOffset?: number;
  /** ページ直下の代わりに、このオブジェクトの子を要約する。pages を 1 つだけ指定したときに使う */
  parentObjectId?: string;
};

export const summarizeDesignState = (
  state: DesignOpsStateResponse,
  scope: DesignSummaryScope = {},
) => {
  const total = { left: MAX_TOTAL_OBJECTS };
  const positions = indexPositions(state.objectPositions);
  // ページ番号は API が返した配列の位置（1 始まり）。形の崩れたページを除いてから数えると、
  // 指定した番号と違うページを引くので、除くのは番号を決めた後にする
  const pages: unknown[] = Array.isArray(state.pages) ? state.pages : [];
  const parameters = (
    Array.isArray(state.examples) ? state.examples : []
  ).filter(isParameterLike);
  // 参照の索引は要約の上限で省いたパラメータも含める（省いたパラメータへの参照も実在する参照）
  const parameterIndex = indexParameters(parameters);
  const childBudget = { left: MAX_PARAMETER_CHILDREN };
  const selected = (
    scope.pages !== undefined
      ? scope.pages
          .filter((n) => Number.isInteger(n) && n >= 1 && n <= pages.length)
          .slice(0, MAX_PAGES)
          .map((n) => ({ page: pages[n - 1], pageNumber: n }))
      : pages
          .slice(0, MAX_PAGES)
          .map((page, index) => ({ page, pageNumber: index + 1 }))
  ).filter((entry): entry is { page: DesignOpsPage; pageNumber: number } =>
    isObjectLike(entry.page),
  );
  const objectOffset = Math.max(0, Math.trunc(scope.objectOffset ?? 0));
  const readableCount = pages.filter(isObjectLike).length;
  const allUnreadable = pages
    .map((page, index) => (isObjectLike(page) ? 0 : index + 1))
    .filter((n) => n > 0);
  // 番号の一覧は MAX_PAGES 件までにし、切ったときは全体の数を unreadablePageCount で返す
  const unreadablePages = allUnreadable.slice(0, MAX_PAGES);
  return {
    ...summarizePageSize(state.pageSize),
    pageCount: pages.length,
    pages: selected.map(({ page, pageNumber }) =>
      summarizePage(
        page,
        pageNumber,
        total,
        positions,
        parameterIndex,
        objectOffset,
        scope.parentObjectId,
      ),
    ),
    // 今回の要約に入れなかった、読めるページの数（pages で絞ったときは、指定しなかったページも数える）。
    // 形の崩れたページ（null など）は pages で指定しても読めないので、ここに数えず unreadablePages に分ける
    ...(readableCount > selected.length
      ? { omittedPages: readableCount - selected.length }
      : {}),
    ...(unreadablePages.length > 0 ? { unreadablePages } : {}),
    ...(allUnreadable.length > unreadablePages.length
      ? { unreadablePageCount: allUnreadable.length }
      : {}),
    parameters: parameters
      .slice(0, MAX_PARAMETERS)
      .map((parameter) => summarizeParameter(parameter, childBudget)),
    ...(parameters.length > MAX_PARAMETERS
      ? { omittedParameters: parameters.length - MAX_PARAMETERS }
      : {}),
  };
};

/**
 * 結果の組み立て方の指定（PRJ-3-3452）。省略時は ChatGPT に合わせた従来の組み立て方。
 * - `resultMaxBytes`: 結果全体の上限（省略時は RESULT_MAX_BYTES）
 * - `modelPreviewImages`: false ならプレビュー画像をモデル（content）に付けず、画面にだけ載せる
 * - `previewCompact`: プレビュー画像の作り直し方（長辺・JPEG の品質）
 */
export type DesignEditorResultOptions = {
  resultMaxBytes?: number;
  modelPreviewImages?: boolean;
  previewCompact?: PreviewCompactOptions;
};

/**
 * Claude（claude.ai / Desktop）向けの組み立て方。Claude は結果がおよそ 15 万字を超えると UI
 * （編集画面と「適用」ボタン）を描画しない。プレビュー画像は、結果全体が 14 万バイトに収まる分だけ、
 * 小さく作り直して画面にだけ載せる（モデルにも付けると同じ画像が 2 回載り、A4 1 ページも収まらない）。
 * テンプレートの要約そのものは削らないので、非常に大きいテンプレートでは上限を超えうる
 */
export const CLAUDE_EDITOR_RESULT_OPTIONS: DesignEditorResultOptions = {
  resultMaxBytes: CLAUDE_RESULT_MAX_BYTES,
  modelPreviewImages: false,
  previewCompact: CLAUDE_PREVIEW_COMPACT,
};

/**
 * モデル向けの ID 要約で、オブジェクトの文言・ラベルとパラメータのラベルを何文字まで載せるか
 * （PRJ-3-3538）。見分けるための手がかりなので短くする（structuredContent は 200 字まで）
 */
export const MODEL_SUMMARY_TEXT_CHARS = 40;

type DesignSummary = ReturnType<typeof summarizeDesignState>;

type ModelObjectSummary = {
  id: string;
  objectType: string;
  label?: string;
  text?: string;
  textTruncated?: true;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  coordinateSpace?: PositionSummary['coordinateSpace'];
  parameterIds?: string[];
  parameterIdsTruncated?: true;
  children?: ModelObjectSummary[];
  childrenOmitted?: true;
};

type ModelParameterSummary = {
  id: string;
  key: string;
  type: string;
  label?: string;
  children?: ModelParameterSummary[];
  omittedChildren?: number;
};

const shortText = (
  value: string | undefined,
): { text: string; truncated: boolean } | undefined => {
  if (value === undefined) return undefined;
  // 元の長さで判定する（summarizeObject が 200 字で切って付けた「…」も、元から末尾にある「…」も
  // 1 文字として数える。末尾の「…」を除いてから数えると 41 字の値を切らずに返していた。PR #292 の指摘）
  return value.length > MODEL_SUMMARY_TEXT_CHARS
    ? { text: value.slice(0, MODEL_SUMMARY_TEXT_CHARS), truncated: true }
    : { text: value, truncated: false };
};

const toModelObject = (object: ObjectSummary): ModelObjectSummary => {
  const text = shortText(object.text);
  // 文言の無いグループ・表は label（例: 集計欄）でしか見分けられないので載せる
  const label = shortText(object.label);
  return {
    id: object.id,
    objectType: object.objectType,
    ...(label !== undefined ? { label: label.text } : {}),
    ...(text !== undefined ? { text: text.text } : {}),
    ...(text?.truncated === true || object.textTruncated === true
      ? { textTruncated: true as const }
      : {}),
    ...(object.x !== undefined ? { x: object.x } : {}),
    ...(object.y !== undefined ? { y: object.y } : {}),
    ...(object.width !== undefined ? { width: object.width } : {}),
    ...(object.height !== undefined ? { height: object.height } : {}),
    ...(object.coordinateSpace !== undefined
      ? { coordinateSpace: object.coordinateSpace }
      : {}),
    ...(object.parameterIds !== undefined
      ? { parameterIds: object.parameterIds }
      : {}),
    ...(object.parameterIdsTruncated === true
      ? { parameterIdsTruncated: true as const }
      : {}),
    ...(object.children !== undefined
      ? { children: object.children.map(toModelObject) }
      : {}),
    ...(object.childrenOmitted === true
      ? { childrenOmitted: true as const }
      : {}),
  };
};

const toModelParameter = (
  parameter: ParameterSummary,
): ModelParameterSummary => ({
  id: parameter.id,
  key: parameter.key,
  type: parameter.type,
  // 利用者が言う名前（例: 宛名）を ID に結び付けるため。値（サンプルデータ）ではなく定義
  ...(parameter.label !== undefined
    ? { label: shortText(parameter.label)?.text }
    : {}),
  ...(parameter.children !== undefined
    ? { children: parameter.children.map(toModelParameter) }
    : {}),
  ...(parameter.omittedChildren !== undefined
    ? { omittedChildren: parameter.omittedChildren }
    : {}),
});

/**
 * モデル向けの ID 要約（PRJ-3-3538）。open_design_editor / create_blank_design の content の
 * text に、コンパクトな JSON 1 行で載せる。
 *
 * structuredContent はモデルに渡らないクライアントがある（2026-12-20、claude.ai から staging に
 * 接続したとき、モデルからはページ・オブジェクト・パラメータの ID が 1 つも見えず、既存ページへの
 * update_object・delete_page や表の列の配列の子への紐付けができなかった）。MCP 仕様
 * （2025-06-18 Tools「Structured Content」）も、structuredContent を返すツールは後方互換のため
 * 直列化した JSON を TextContent にも入れるべき（SHOULD）としている。
 *
 * 文脈を圧迫しないよう、操作を組むのに要る ID・種類・文言とラベルの先頭・位置と大きさ・x / y の基準・
 * 参照しているパラメータ、パラメータの id / key / type / ラベル（子を含む）、revision だけを渡す。
 * 件数の上限は summarizeDesignState と同じ（省いた分は omitted*・nextObjectOffset・childrenOmitted
 * で分かる）。画像は含めない。揃え・文字の大きさ・pageX / pageY などの詳細は structuredContent だけ。
 */
export const modelIdSummary = (
  summary: DesignSummary,
  design: { designId: string; revision: string },
): string =>
  JSON.stringify({
    designId: design.designId,
    revision: design.revision,
    ...(summary.pageSize !== undefined ? { pageSize: summary.pageSize } : {}),
    pageCount: summary.pageCount,
    pages: summary.pages.map((page) => ({
      id: page.id,
      pageNumber: page.pageNumber,
      ...(page.parentObjectId !== undefined
        ? { parentObjectId: page.parentObjectId }
        : {}),
      ...(page.objectOffset !== undefined
        ? { objectOffset: page.objectOffset }
        : {}),
      objects: page.objects.map(toModelObject),
      ...(page.omittedObjects !== undefined
        ? { omittedObjects: page.omittedObjects }
        : {}),
      ...(page.nextObjectOffset !== undefined
        ? { nextObjectOffset: page.nextObjectOffset }
        : {}),
    })),
    ...(summary.omittedPages !== undefined
      ? { omittedPages: summary.omittedPages }
      : {}),
    ...(summary.unreadablePages !== undefined
      ? { unreadablePages: summary.unreadablePages }
      : {}),
    ...(summary.unreadablePageCount !== undefined
      ? { unreadablePageCount: summary.unreadablePageCount }
      : {}),
    parameters: summary.parameters.map(toModelParameter),
    ...(summary.omittedParameters !== undefined
      ? { omittedParameters: summary.omittedParameters }
      : {}),
  });

/** API の state 応答が契約どおりか（fetchJson は実行時検証をしない） */
export const isDesignOpsState = (
  value: DesignOpsStateResponse,
): value is DesignOpsStateResponse =>
  value !== null &&
  typeof value === 'object' &&
  Number.isInteger(value.version) &&
  value.version >= 1 &&
  typeof value.revision === 'string' &&
  value.revision !== '' &&
  Array.isArray(value.pages);

/** ウィジェットへ渡す PNG を、形の正しいものだけに絞る */
export const safePngPages = (pages: DesignOpsPngPage[]): DesignOpsPngPage[] =>
  (Array.isArray(pages) ? pages : []).filter(
    (page) =>
      page !== null &&
      typeof page === 'object' &&
      Number.isInteger(page.page) &&
      typeof page.pngBase64 === 'string' &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(page.pngBase64),
  );

/**
 * 読み取り（state・プレビュー）の HTTP 失敗の文言。読み取りは副作用が無いので、
 * 失敗の原因（再認証・権限・不在・上流障害）だけを区別する。
 */
/** reposts-api の agent-ops がプラン不足で返す 403 の code（PRJ-3-2704） */
export const DESIGN_AGENT_OPS_PLAN_REQUIRED = 'DESIGN_AGENT_OPS_PLAN_REQUIRED';

/**
 * reposts-api の agent-ops が、プランの月間保存回数の上限で返す 429 の code（PRJ-3-3455）。
 * 本文の message は、上限・回数が戻る日・エディタで編集できること（ChatGPT 以外の経路では
 * 料金ページも）を含み、AI がそのまま利用者に伝えられる文になっている
 */
export const DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED =
  'DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED';

const isMonthlyLimitReached = (err: unknown): err is HttpError =>
  err instanceof HttpError &&
  err.status === 429 &&
  err.code === DESIGN_AGENT_OPS_MONTHLY_LIMIT_REACHED;

const isPlanRequired = (err: unknown): boolean =>
  err instanceof HttpError &&
  err.status === 403 &&
  err.code === DESIGN_AGENT_OPS_PLAN_REQUIRED;

export const describeReadError = (err: unknown): string => {
  if (err instanceof AuthRequiredError) return err.message;
  if (isPlanRequired(err)) return PLAN_REQUIRED_MESSAGE;
  if (err instanceof HttpError) {
    if (err.status === 403) {
      return `このテンプレートを開く権限がありません: ${err.message} 接続（認可）に designs:write の許可が含まれていない場合は、接続をやり直してください。`;
    }
    if (err.status === 404) {
      return `テンプレートが見つかりませんでした: ${err.message} designId を list_templates / search で確認してください。`;
    }
    return `Re:port Flow API がエラーを返しました: ${err.message}`;
  }
  const message = err instanceof Error ? err.message : String(err);
  if (/timed out/i.test(message)) {
    return 'Re:port Flow API の応答がタイムアウトしました。時間を置いてもう一度試してください。';
  }
  return `Re:port Flow API に到達できませんでした: ${message}`;
};

/**
 * 適用の HTTP 失敗の文言と、書き込みが起きたか不明かどうか。
 *
 * 適用は executionId で冪等なので、**不明なときは同じ executionId での再送が安全**
 * （同じ batch なら二重に適用されず前回の結果が返る）。不明を「失敗」と断定しない。
 */
export const describeApplyError = (
  err: unknown,
  executionId: string,
): { text: string; outcomeUnknown: boolean } => {
  const retry = `同じ executionId（${executionId}）と同じ batch で再送すれば、二重に適用されることはありません。`;
  if (err instanceof AuthRequiredError) {
    return err.retryAttempted
      ? {
          text: `${err.message} 再認証後の送信が失敗したため、反映されたかは不明です。${retry}`,
          outcomeUnknown: true,
        }
      : { text: err.message, outcomeUnknown: false };
  }
  if (isPlanRequired(err)) {
    return {
      text: `${PLAN_REQUIRED_MESSAGE} 変更は反映されていません。`,
      outcomeUnknown: false,
    };
  }
  if (isMonthlyLimitReached(err)) {
    // 再送しても今月は通らない（executionId の再送の案内は付けない）
    return {
      text: `${err.message} 同じ変更を今月もう一度送っても保存されません。この内容を利用者にそのまま伝えてください。`,
      outcomeUnknown: false,
    };
  }
  if (err instanceof HttpError) {
    if (err.status === 403) {
      return {
        text: `このテンプレートを編集する権限がありません（ワークスペースの編集者以上が必要です）: ${err.message} 変更は反映されていません。`,
        outcomeUnknown: false,
      };
    }
    if (err.status === 400) {
      return {
        text: `入力が不正なため受け付けられませんでした: ${err.message} 変更は反映されていません。`,
        outcomeUnknown: false,
      };
    }
    if (WRITE_REJECTED_STATUSES.has(err.status)) {
      return {
        text: `Re:port Flow API が要求を拒否しました: ${err.message} 変更は反映されていません。`,
        outcomeUnknown: false,
      };
    }
    return {
      text: `Re:port Flow API がエラーを返しました: ${err.message} 反映されたかは不明です。${retry}`,
      outcomeUnknown: true,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    text: `${/timed out/i.test(message) ? '適用の応答がタイムアウトしました' : `Re:port Flow API に到達できませんでした: ${message}`}。反映されたかは不明です。${retry}`,
    outcomeUnknown: true,
  };
};
