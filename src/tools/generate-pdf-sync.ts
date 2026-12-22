import { generatePdfSync, ContentDto } from '../client.js';
import {
  attachPlanNotice,
  type PlanNoticeResolver,
} from '../workspace-usage.js';
import {
  isSyncGenerationTimeout,
  SYNC_TIMEOUT_GUIDANCE,
} from './sync-timeout.js';
import { PARAMS_VALUE_NOTE } from './sample-policy.js';
import { buildPdfFileMeta, PDF_EMBED_MAX_BYTES } from './pdf-file-embed.js';

export const generatePdfSyncTool = {
  name: 'generate_pdf_sync',
  description:
    'designId（テンプレートのID）とパラメータを指定してPDFを出力します。1 回の呼び出しで生成の完了まで待ち、結果を返します。生成が 60 秒を超えると API がタイムアウト (504) し、PDF を受け取れません (サーバー側では生成が続き、ページが消費されることがあります)。60 秒を超えうる生成には、完了を待たずに受け付ける generate_pdfs_async が向いています。\n- stdio モード (Claude Desktop / Code): ローカルに保存し絶対パスも返します。outputDir で保存先を指定できます (未指定時はクライアントのワークスペース Roots または OS 一時ディレクトリ)。\n- HTTP モード (claude.ai / n8n 等): サーバー側には保存せず、fileUrl と requestId / fileId を返します。fileUrl は Re:port Flow Web アプリの出力履歴画面の URL で、ファイルを直接ダウンロードする URL ではありません (Re:port Flow にログインして開く画面です)。\n\nparams のキーと型は get_design_parameters が返すパラメータ構造に対応します。' +
    PARAMS_VALUE_NOTE +
    '\n\n【passthrough のプライバシー注意】content.passthrough のトップレベルの文字列/数値の値は出力した PDF の XMP メタデータに埋め込まれ、PDF 受領者や OS のファイル検索 (Spotlight / Windows Search) から閲覧可能になるため、個人情報・機微情報の受け渡しには向きません。',
};

export type GeneratePdfSyncInput = {
  designId: string;
  version: number;
  content: ContentDto;
  outputDir?: string;
};

export type GeneratePdfSyncDeps = {
  /**
   * stdio: 'stdio' (デフォルト) — ローカルファイル保存 + 戻り値に filePath を含める
   * http : 'http'  — ローカル保存をスキップ
   */
  mode?: 'stdio' | 'http';
  /**
   * outputDir 未指定時のフォールバック (stdio モード専用)。
   * server.ts で Roots を見てデフォルトディレクトリを返すために使う。
   */
  resolveOutputDir?: () => Promise<string | undefined>;
  /**
   * 明示 `outputDir` 指定時に「ここから外には書かない」と検証するための許可ルート集合
   * (stdio モード専用)。MCP Roots がある場合はそれを、無い場合は `os.tmpdir()/reportflow`
   * を返す `resolveAllowedRoots(server)` を server.ts でバインドして渡す。
   *
   * 未指定なら client.ts → safe-paths.ts のフォールバック (`DEFAULT_FALLBACK_DIR`) が
   * 使われる。テストや非 MCP 経路では未指定で OK。
   */
  resolveAllowedRoots?: () => Promise<string[]>;
  /**
   * 生成成功時に応答へ添えるプラン / 使用量ブロックの解決関数
   * (既定: `workspace-usage.ts` の `resolvePlanNotice`)。テストからの差し替え用。
   */
  resolvePlanNotice?: PlanNoticeResolver;
  /**
   * ChatGPT App 経路（ウィジェット有効）の HTTP モードだけ true（PRJ-3-3210）。
   * 同じ生成応答から PDF を受け取り、{@link PDF_EMBED_MAX_BYTES} 以下なら結果の `_meta` に
   * 載せてウィジェットから保存させる。モデルに渡る content は変えない。
   */
  embedPdfFile?: boolean;
};

type TextContent = { type: 'text'; text: string };

/**
 * Tool 層の戻り値型。`client.ts` の `GeneratePdfSyncResult`
 * ({ data, filePath? }) と区別するため `Tool` を付ける。
 *
 * claude.ai / Claude Desktop は MCP の EmbeddedResource から PDF を inline 表示
 * しないため、base64 blob は返さない (payload bloat を避け、fileUrl / filePath での
 * 受け渡しに一本化する)。content には PDF の本体を入れない。例外は ChatGPT App 経路で、
 * 1MB 以下の PDF をモデルに渡らない `_meta` に載せる (`embedPdfFile`。PRJ-3-3210)。
 */
export type GeneratePdfSyncToolResult = {
  content: TextContent[];
  isError?: true;
  /** ChatGPT App 経路の成功時だけ（`pdf-file-embed.ts`）。モデルには渡らない */
  _meta?: Record<string, unknown>;
};

/**
 * 人間向け 1 行サマリを組み立てる。Claude (LLM) がそのままユーザーに提示できる
 * 形を目指す。stdio は保存先、HTTP は出力履歴画面の URL を提示。
 */
const buildHumanSummary = (
  filePath: string | undefined,
  fileUrl: string | undefined,
): string => {
  if (filePath && fileUrl) {
    return `PDF出力完了\n- 保存先: ${filePath}\n- 出力履歴 (Web アプリ。要ログイン): ${fileUrl}`;
  }
  if (filePath) return `PDF出力完了\n- 保存先: ${filePath}`;
  if (fileUrl)
    return `PDF出力完了\n- 出力履歴 (Web アプリ。要ログイン): ${fileUrl}`;
  return 'PDF出力完了';
};

export const handleGeneratePdfSync = async (
  input: GeneratePdfSyncInput,
  deps: GeneratePdfSyncDeps = {},
): Promise<GeneratePdfSyncToolResult> => {
  const mode = deps.mode ?? 'stdio';
  try {
    const outputDir =
      mode === 'http'
        ? undefined
        : (input.outputDir ?? (await deps.resolveOutputDir?.()));
    // 明示 outputDir があるときだけ allowedRoots を解決する (デフォルト fallback 経路では
    // resolveAllowedRoots を呼ぶ意味がない: outputDir 未指定なら検証対象が無い)。
    const allowedRoots =
      mode !== 'http' && input.outputDir != null && deps.resolveAllowedRoots
        ? await deps.resolveAllowedRoots()
        : undefined;
    const embed = mode === 'http' && deps.embedPdfFile === true;
    const {
      data,
      bodyOmitted,
      fileName,
      filePath,
      fileUrl,
      requestId,
      fileId,
    } = await generatePdfSync({
      designId: input.designId,
      version: input.version,
      content: input.content,
      outputDir,
      skipSave: mode === 'http',
      ...(embed ? { readBodyUpTo: PDF_EMBED_MAX_BYTES } : {}),
      allowedRoots,
    });

    // ─── text content ───────────────────────────────────────────────────
    // 人間向け 1 行 + 構造化 JSON を 1 つの text に同梱。Claude (LLM) が一貫した
    // 形でユーザーに提示できるようにする。
    const structured: Record<string, unknown> = {};
    if (filePath) structured.filePath = filePath;
    if (fileUrl) structured.fileUrl = fileUrl;
    if (requestId) structured.requestId = requestId;
    if (fileId) structured.fileId = fileId;

    // プラン / 使用量 (取得できたときだけ `plan` が生える。失敗は黙って省く)
    const withPlan = await attachPlanNotice(structured, deps.resolvePlanNotice);

    const summary = buildHumanSummary(filePath, fileUrl);
    const text =
      Object.keys(withPlan).length > 0
        ? `${summary}\n\n${JSON.stringify(withPlan, null, 2)}`
        : summary;

    if (!embed) return { content: [{ type: 'text', text }] };
    return {
      content: [{ type: 'text', text }],
      _meta: buildPdfFileMeta({
        data,
        fileName,
        fallbackName: input.content.fileName,
        fileUrl,
        omitted: bodyOmitted,
      }),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const guidance = isSyncGenerationTimeout(err)
      ? SYNC_TIMEOUT_GUIDANCE
      : '対処: designId / version / params を get_design_parameters の出力と照合してください。認証エラーの場合は再認証が必要です。';
    return {
      content: [
        {
          type: 'text',
          text: `PDFの出力に失敗しました: ${message}\n${guidance}`,
        },
      ],
      isError: true,
    };
  }
};
