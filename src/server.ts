import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { MCP_RESOURCE_URL, REPORTFLOW_OAUTH_ISSUER_URL } from './config.js';
import {
  getDesignParametersTool,
  handleGetDesignParameters,
} from './tools/get-design-parameters.js';
import {
  listTemplatesTool,
  handleListTemplates,
} from './tools/list-templates.js';
import {
  generatePdfSyncTool,
  handleGeneratePdfSync,
} from './tools/generate-pdf-sync.js';
import {
  generatePdfAsyncTool,
  handleGeneratePdfAsync,
} from './tools/generate-pdf-async.js';
import {
  generatePdfsSyncTool,
  handleGeneratePdfsSync,
} from './tools/generate-pdfs-sync.js';
import {
  generatePdfsAsyncTool,
  handleGeneratePdfsAsync,
} from './tools/generate-pdfs-async.js';
import { downloadFileTool, handleDownloadFile } from './tools/download-file.js';
import { downloadZipTool, handleDownloadZip } from './tools/download-zip.js';
import {
  getGenerationStatusTool,
  handleGetGenerationStatus,
} from './tools/get-generation-status.js';
import { authenticateTool, handleAuthenticate } from './tools/authenticate.js';
import {
  suggestParamsTool,
  handleSuggestParams,
} from './tools/suggest-params.js';
import { searchTool, searchInputSchema, handleSearch } from './tools/search.js';
import { fetchTool, fetchInputSchema, handleFetch } from './tools/fetch.js';
import {
  searchGalleryTemplatesTool,
  searchGalleryTemplatesInputSchema,
  handleSearchGalleryTemplates,
} from './tools/search-gallery-templates.js';
import {
  getGalleryTemplateTool,
  getGalleryTemplateInputSchema,
  handleGetGalleryTemplate,
} from './tools/get-gallery-template.js';
import {
  copyGalleryTemplateTool,
  copyGalleryTemplateInputSchema,
  handleCopyGalleryTemplate,
} from './tools/copy-gallery-template.js';
import {
  CHATGPT_SERVER_INSTRUCTIONS,
  DIRECTORY_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
} from './instructions.js';
import { resolvePlanNoticeWithoutUpgrade } from './workspace-usage.js';
import { stripUpgradePromotionDeep } from './upgrade-promotion.js';
import { withToolSecuritySchemes } from './oauth-scopes.js';
import { withEnglishSummary } from './tool-english-summaries.js';
import { withTopLevelTitle } from './tool-title.js';
import { galleryToolDescription } from './tools/gallery-access-note.js';
import { registerPrompts } from './prompts/index.js';
import {
  registerResources,
  type RegisteredResourceHandles,
} from './resources/index.js';
import {
  registerDesignEditorWidgetResource,
  registerPdfDownloadProbeWidgetResource,
  registerPdfSaveWidgetResource,
  registerWidgetResources,
} from './resources/widgets.js';
import { TEMPLATE_LIST_WIDGET_URI } from './widgets/template-list.js';
import { DESIGN_EDITOR_WIDGET_URI } from './widgets/design-editor.js';
import { classifyMcpClient } from './telemetry/client-kind.js';
import {
  openDesignEditorTool,
  openDesignEditorInputSchema,
  handleOpenDesignEditor,
} from './tools/open-design-editor.js';
import {
  createBlankDesignTool,
  createBlankDesignInputSchema,
  handleCreateBlankDesign,
  markRejectedAsNotCreated,
} from './tools/create-blank-design.js';
import {
  previewDesignChangesTool,
  previewDesignChangesInputSchema,
  handlePreviewDesignChanges,
} from './tools/preview-design-changes.js';
import {
  applyDesignChangesTool,
  applyDesignChangesInputSchema,
  handleApplyDesignChanges,
} from './tools/apply-design-changes.js';
import {
  CLAUDE_EDITOR_RESULT_OPTIONS,
  withErrorView,
  withViewMeta,
  type DesignEditorResultOptions,
  type DesignEditorToolResult,
} from './tools/design-editor-common.js';
import {
  claudeEditorDescription,
  claudeEditorToolMeta,
  handleClaudeApplyDiagnostic,
  logClaudeEditorResultSize,
} from './tools/claude-editor.js';
import type {
  ClaudeEditorProfile,
  OAuthClientKind,
} from './widget-publication.js';
import {
  handlePdfDownloadProbe,
  handlePdfDownloadProbeReport,
  isPdfDownloadProbeEnabled,
  pdfDownloadProbeInputSchema,
  pdfDownloadProbeReportInputSchema,
  pdfDownloadProbeReportTool,
  pdfDownloadProbeTool,
  type PdfDownloadProbeVariant,
} from './tools/pdf-download-probe.js';
import {
  isDesignImageImportEnabled,
  isImageHandoffProbeEnabled,
} from './chatgpt-file.js';
import {
  handleImageHandoffProbe,
  imageHandoffProbeInputSchema,
  imageHandoffProbeTool,
} from './tools/image-handoff-probe.js';
import {
  handleRegisterDesignImage,
  registerDesignImageInputSchema,
  registerDesignImageTool,
} from './tools/register-design-image.js';
import { PDF_DOWNLOAD_PROBE_WIDGET_URI } from './widgets/pdf-download-probe.js';
import { PDF_SAVE_WIDGET_URI } from './widgets/pdf-save.js';
import {
  generatePdfFromPublicFormInputSchema,
  generatePdfFromPublicFormTool,
  getPublicFormInputSchema,
  getPublicFormTool,
  handleGeneratePdfFromPublicForm,
  handleGetPublicForm,
  handleListPublicFormPdfs,
  listPublicFormPdfsTool,
} from './tools/public-form.js';
import { resolveDefaultOutputDir, resolveAllowedRoots } from './roots/index.js';
import {
  telemetryClientFromEnv,
  withTelemetry,
  type TelemetryClient,
} from './telemetry/index.js';
import {
  guardToolHandler,
  type GuardedToolResult,
  type WorkspaceAuthorizationResolver,
} from './tool-guard.js';
import {
  applyCapabilities,
  PUBLIC_CAPABILITIES,
  requiredCapabilityForResource,
  requiredCapabilityForTool,
  sameCapabilities,
  type CapabilityToggle,
  type WorkspaceCapability,
} from './workspace-permission.js';
import {
  clearWorkspaceRoleCache,
  resolveWorkspaceAuthorization,
  type WorkspaceAuthorization,
} from './workspace-role.js';
import {
  trackGallerySearched,
  trackGalleryCopied,
} from './telemetry/gallery-demand.js';
import { withClientContext } from './telemetry/client-context.js';
import { trackMcpConnected } from './telemetry/connected.js';
import { getInvocationWorkspaceId } from './telemetry/workspace.js';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const pkg = require('../package.json') as { name: string; version: string };

// ─── Common Zod Schemas ───────────────────────────────────

const designIdSchema = z
  .string()
  .describe(
    'designId（テンプレートのID。list_templates の id。16 文字程度の英数字の文字列で、UUID ではない。例: 0eUDdgAjNXrrItA2）',
  );
const versionSchema = z.number().int().describe('テンプレートのバージョン番号');

export const contentDtoSchema = z.object({
  fileName: z
    .string()
    .describe(
      '出力する PDF のファイル名（例: invoice.pdf）。次の文字は使えない: / \\ : * ? " < > | と制御文字。空白・日本語は使える。複数出力では contents 内で重複不可（大文字小文字を区別しない）。',
    ),
  shareType: z
    .union([
      z
        .literal('01')
        .describe(
          'ワークスペース内共有: 同一ワークスペースのメンバーのみアクセス可能（デフォルト）',
        ),
      z
        .literal('02')
        .describe(
          '招待者共有: 招待されたメールアドレスを持つユーザーのみアクセス可能',
        ),
      z
        .literal('03')
        .describe(
          '公開URL共有: URL を知る誰でもアクセス可能（オプションでパスコード保護）',
        ),
    ])
    .default('01')
    .describe(
      "共有タイプ（数値コード）。省略時は '01'。レスポンスの share.shareType は 'workspace'/'invited'/'public' で返る。",
    ),
  passcodeEnabled: z.boolean().optional().describe('パスコード保護の有効化'),
  params: z
    .record(z.string(), z.unknown())
    .describe(
      'PDFに埋め込むパラメータ（構造は get_design_parameters が返します）',
    ),
  passthrough: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      '任意の透過メタデータ。Webhook 通知と X-File-Mapping ヘッダーにそのまま含まれる。さらにトップレベルの文字列/数値の値は出力した PDF の XMP メタデータに「キー名=値」で埋め込まれ、PDF 受領者や OS のファイル検索 (Spotlight / Windows Search) から閲覧可能になるため、個人情報・機微情報の受け渡しには向きません。',
    ),
});

const outputDirSchema = z
  .string()
  .optional()
  .describe(
    '出力先ディレクトリ (相対/絶対)。未指定時はクライアントのワークスペース (Roots) または現在の作業ディレクトリに保存。保存場所の指定があるときに使います。',
  );

const singlePdfSchema = z.object({
  designId: designIdSchema,
  version: versionSchema,
  content: contentDtoSchema.describe('出力する PDF の内容'),
});

const multiplePdfSchema = z.object({
  designId: designIdSchema,
  version: versionSchema,
  contents: z
    .array(contentDtoSchema)
    .min(1)
    .describe('出力する PDF の内容の配列（PDF 1 件につき 1 要素）'),
});

const singlePdfSyncSchema = singlePdfSchema.extend({
  outputDir: outputDirSchema,
});

const multiplePdfSyncSchema = multiplePdfSchema.extend({
  outputDir: outputDirSchema,
  zipFileName: z
    .string()
    .optional()
    .describe('出力 ZIP のファイル名 (省略時は download.zip)'),
});

export type CreateMcpServerOptions = {
  /**
   * stdio: ローカル CLI として動作。authenticate ツール (ブラウザ起動 + OS keychain 保存) を提供する。
   * http: リモート HTTP サーバー。claude.ai 等の外部クライアントが OAuth を担うため、
   *       authenticate ツールは登録しない (誤呼び出しで stdio 専用処理を走らせない)。
   */
  mode?: 'stdio' | 'http';
  /**
   * Apps SDK の UI widget (ui:// リソース + search の openai/outputTemplate _meta)
   * を公開するか。HTTP モードかつ本フラグが true のときのみ公開する。
   *
   * ChatGPT App 経路でのみ有効化し、固定 URL につながった claude.ai 等の汎用 MCP クライアントには
   * widget を見せない（`?widgets=1` の URL につながったクライアントには見せる。ChatGPT 宛てでない
   * トークンなら Claude 向けに扱う: `chatgptClient`。PRJ-3-3452）。http-server.ts が決める。経路は `?widgets=1`、
   * または上流が受理した access token が ChatGPT 宛て（`client_id` が `chatgpt-app`、
   * または `client_platform` が `chatgpt`）の固定 URL（PRJ-3-2947 / PRJ-3-2950）。既定は false。stdio は本フラグを渡しても登録しない。
   */
  enableWidgets?: boolean;
  /**
   * Claude の MCP Apps で既存帳票を編集する検証プロファイル（PRJ-3-3452）。HTTP モードで、
   * `enableWidgets`（ChatGPT 経路）が無効のときだけ効く。http-server.ts が staging・既定無効・
   * 許可した WS と OAuth クライアントの組み合わせのときだけ渡す（widget-publication.ts）。
   *
   * 出すのは open_design_editor / preview_design_changes（標準の `_meta.ui.resourceUri` で
   * 編集 widget を参照）と、モデルから隠した apply_design_changes（`ui.visibility: ['app']`）、
   * 編集 widget のリソースだけ。白紙作成・画像の登録・ChatGPT 専用のメタデータは出さない。
   * `apply: 'diagnostic'`（既定）の適用は書き込まずに呼ばれたことだけを返す。
   */
  claudeEditor?: ClaudeEditorProfile;
  /**
   * ChatGPT 経路（`enableWidgets`）のリクエストが ChatGPT 宛てのトークンで来たか（PRJ-3-3452）。
   * `?widgets=1` の URL は Claude からもつながる。ChatGPT 宛てでない接続では、編集ツールの結果を
   * Claude が UI を描画できる大きさ（CLAUDE_RESULT_MAX_BYTES）に抑える。既定は true（従来どおり）。
   */
  chatgptClient?: boolean;
  /**
   * 受理済みトークンのクライアントの大まかな種類（widget-publication.ts の oauthClientKind）。
   * 編集ツールの結果の大きさのログ（claude_editor_result_size）にだけ載せる。識別子は持たない
   */
  oauthClientKind?: OAuthClientKind;
  /**
   * Slackbot MCP Client 向けの Block Kit カード (PRJ-3-2563) を出すか。HTTP モードかつ
   * 本フラグが true のときだけ、generate_pdfs_async / get_generation_status の
   * tool 定義に `_meta.slack.supportsBlockKit` を付け、結果に `_meta.slack.blocks`
   * (状態カード) を足す。Slack App の manifest は接続 URL を `?slack=1` 付きにする
   * (http-server.ts がクエリから決める)。既定は false で、他のクライアントの
   * tool 定義・応答は変わらない。
   */
  enableSlackBlocks?: boolean;
  /**
   * 勧誘 (依頼の前の声かけ・アップグレードの案内) を外すか (PRJ-3-3342)。HTTP モードかつ
   * 本フラグが true のときだけ効く。外部の AI サービスのディレクトリ (Meta Muse・Grok・
   * Cursor 等) に掲載する接続 URL を `?directory=1` 付きにし、http-server.ts がクエリから
   * 決める。ChatGPT App 経路 (`enableWidgets`) は本フラグが無くても常に外す。
   *
   * widget・編集ツールとは別の設定にしてある。ChatGPT 専用の画面やツールを、ほかの
   * サービスへ出さないため。既定は false で、Claude などほかの接続の動作は変わらない。
   */
  omitUpgradePromotion?: boolean;
  /**
   * Telemetry client used to emit `integration.mcp.invoked` events. Defaults
   * to a no-op when `TELEMETRY_ENDPOINT_URL` is unset. Override in tests.
   */
  telemetry?: TelemetryClient;
  /**
   * この接続 / リクエストで認可済みのワークスペース capability 集合
   * (PRJ-3-1584 / ST-3)。`tools/list` と `resources/list` はここに含まれる
   * capability を要求するものだけを見せる。
   *
   * **省略時は `PUBLIC_CAPABILITIES` (未認証相当)**。fail-closed の既定にして
   * あるので、呼び出し側が解決を忘れてもワークスペース権限は漏れない
   * (`http-server.ts` の per-request factory と `startServer` が
   * `resolveWorkspaceAuthorization()` の結果を渡す)。
   */
  capabilities?: ReadonlySet<WorkspaceCapability>;
  /**
   * call ガードがロールを引き直すときの解決関数。既定は本番の resolver
   * (`resolveWorkspaceAuthorization`) で、`capabilities` を解決したのと同じ
   * 5 分キャッシュを共有するため、通常はカタログと同じ答えになる。
   *
   * テストからロールを固定するための差し替え口でもある。
   */
  resolveAuthorization?: WorkspaceAuthorizationResolver;
};

/**
 * 全ツール / Prompts / Resources を登録した McpServer を生成して返す。
 * Transport への接続は呼び出し側で行う（stdio: index.ts、HTTP: http-server.ts）。
 */
export const createMcpServer = (
  opts: CreateMcpServerOptions = {},
): McpServer => {
  const mode = opts.mode ?? 'stdio';
  // widget は HTTP モードかつ明示的に有効化されたとき (ChatGPT App 経路) のみ公開。
  // claude.ai 等の汎用クライアントには見せない。
  const enableWidgets = mode === 'http' && (opts.enableWidgets ?? false);
  // Claude の検証プロファイル（PRJ-3-3452）。ChatGPT 経路とは混ぜない。
  const claudeEditor =
    mode === 'http' && !enableWidgets ? opts.claudeEditor : undefined;
  // 編集ツールの結果を Claude の UI の上限に抑えるか（PRJ-3-3452）。Claude の検証プロファイルと、
  // ChatGPT 経路の URL に ChatGPT 宛てでないトークンで来た接続（Claude の `?widgets=1` など）
  const compactEditorResults =
    claudeEditor !== undefined ||
    (enableWidgets && opts.chatgptClient === false);
  // Slack の状態カードも HTTP モードかつ明示的に有効化されたとき (Slack App の
  // `?slack=1` 経路) のみ。出力履歴リンクは Web アプリ (OAuth issuer と同じホスト)
  // のものだけを許す。
  const enableSlackBlocks =
    mode === 'http' && (opts.enableSlackBlocks ?? false);
  const slackCard = enableSlackBlocks
    ? { allowedLinkHosts: [new URL(REPORTFLOW_OAUTH_ISSUER_URL).hostname] }
    : undefined;
  const slackToolMeta = enableSlackBlocks
    ? { _meta: { slack: { supportsBlockKit: true } } }
    : {};
  // 勧誘を外す経路: ChatGPT App 経路 (PRJ-3-2957。OpenAI Plugin guidelines 5.1) と、
  // 外部ディレクトリ経由の接続 (`?directory=1`。PRJ-3-3342)。widget の有無とは別に持つ。
  const omitUpgradePromotion =
    enableWidgets || (mode === 'http' && (opts.omitUpgradePromotion ?? false));
  // 勧誘を外す経路では生成応答の plan ブロックからアップグレードの導線を外す。
  // ほかの経路は既定の resolver。
  const resolvePlanNotice = omitUpgradePromotion
    ? resolvePlanNoticeWithoutUpgrade
    : undefined;
  const baseTelemetry = opts.telemetry ?? telemetryClientFromEnv();
  const server = new McpServer(
    {
      name: pkg.name,
      version: pkg.version,
      // title / websiteUrl / icons は MCP 2025-11-25 spec の Implementation 拡張
      // (SDK v2 の Implementation 型で公式サポート)。旧仕様接続では initialize 応答の
      // serverInfo、2026-07-28 接続では server/discover と結果 _meta の serverInfo に
      // 反映され、リモート接続したクライアント (Claude.ai 等) が表示名・掲載アイコン
      // として利用する。
      // icons の src は server と同一オリジン (mcp.re-port-flow.com) で配信中の実アイコン
      // → MCP spec の icon same-origin 推奨を満たす。
      title: 'Re:port Flow MCP',
      websiteUrl: 'https://re-port-flow.com',
      icons: [
        {
          src: 'https://mcp.re-port-flow.com/favicon.svg',
          mimeType: 'image/svg+xml',
        },
        {
          src: 'https://mcp.re-port-flow.com/favicon.ico',
          mimeType: 'image/png',
        },
      ],
    },
    {
      // 接続直後の初回行動をクライアント AI に指示する (PRJ-3-1373)。
      // SDK は旧仕様接続の initialize 応答と 2026-07-28 の server/discover の
      // 両方にそのまま載せる (ServerOptions.instructions)。stdio / http 共通。
      // ChatGPT App 経路だけは審査基準に合わせた版を渡す (PRJ-3-2957)。
      // 外部ディレクトリ経由の接続も勧誘を外した版を渡す (PRJ-3-3342)。
      instructions: enableWidgets
        ? CHATGPT_SERVER_INSTRUCTIONS
        : omitUpgradePromotion
          ? DIRECTORY_SERVER_INSTRUCTIONS
          : SERVER_INSTRUCTIONS,
    },
  );

  // HTTP では全ツールの定義に `_meta.securitySchemes` を付ける (PRJ-3-2694)。
  // ChatGPT はこれを見て authorize の scope を決める (無いと OIDC の scope だけに
  // なり、pdf:generate の無い token で全ツールが 401 になる)。登録箇所ごとに
  // 書くと付け忘れが出るので、registerTool をここで 1 回だけ包む。
  // stdio は OAuth をクライアントが担わない (authenticate ツール) ので付けない。
  // 同じラッパーで、汎用 14 ツールの説明の先頭に英語の要約を足す (PRJ-3-3342。
  // 外部ディレクトリの審査者・英語圏の利用者が用途と副作用を読めるように)。
  //
  // トップレベルの `title` は両モードの全ツールに付ける (PRJ-3-3483。`annotations.title`
  // の写し。コネクタの審査要件。withTopLevelTitle の説明を参照)。
  const registerTool = server.registerTool.bind(server);
  server.registerTool = ((
    name: string,
    config: {
      _meta?: Record<string, unknown>;
      description?: string;
      annotations?: { title?: string };
    },
    cb: unknown,
  ) =>
    (registerTool as (n: string, c: unknown, f: unknown) => unknown)(
      name,
      withTopLevelTitle(
        name,
        mode === 'http'
          ? withToolSecuritySchemes(name, {
              ...config,
              description: withEnglishSummary(name, config.description),
            })
          : config,
      ),
      cb,
    )) as typeof server.registerTool;

  // `integration.mcp.*` に MCP クライアント種別を付ける (PRJ-3-1438 / ST-1)。
  // **遅延解決にする**: initialize ハンドシェイクはここより後に完了するので、
  // 生成時点で `getClientVersion()` を読むと必ず undefined になる。
  // 呼び出し側 (withTelemetry の 15 箇所以上) は変更しない。
  const telemetry = withClientContext(baseTelemetry, () =>
    server.server.getClientVersion(),
  );

  // ─── ワークスペース権限 (PRJ-3-1584 / ST-3) ────────────────────────────────
  // 認可は**二重**にする。
  //
  // 1. カタログ: ツールとリソースを全部登録したうえで、許可されないものを
  //    `disable()` する。`registerTool` の戻り値 (`RegisteredTool`) が持つ
  //    `enable()` / `disable()` と `server.sendToolListChanged()` は SDK v2 の
  //    公式 API で、内部実装には触らない。「登録しない」ではなく「無効にする」
  //    のは、stdio が接続ごとに 1 インスタンスで、`authenticate` の後や降格の
  //    後に一覧を貼り替えられる必要があるため。
  //    **SDK は無効なツールへの `tools/call` を handler より前に
  //    `ProtocolError(InvalidParams, "Tool X disabled")` で拒否する**
  //    (SDK 実装の tools/call ハンドラが `enabled` を検査。実読で確認済み)。
  //    副作用は起きないが、文言は「権限不足」とは読めない。
  //
  // 2. call ガード (`withGuardedTelemetry`): handler の直前でロールを引き直す。
  //    カタログが古い場合 —— HTTP でロール解決のキャッシュが切れた後や、stdio で
  //    接続後に降格された場合 —— **カタログ上は有効なまま呼び出しが届く**ので、
  //    ここが実際の認可境界になる。上流 fetch の前に止め、原因 (未認証 /
  //    権限不足 / 上流障害) を区別した文言と `tool_denied` テレメトリを返す。
  //
  // どちらか一方では足りない: 1 だけだと降格が次の一覧取得まで反映されず、
  // 2 だけだと権限外のツールが一覧に出続ける。
  let appliedCapabilities = opts.capabilities ?? PUBLIC_CAPABILITIES;
  const toolHandles = new Map<string, CapabilityToggle>();
  // 登録は関数の末尾で行うが、`syncCatalog` が閉包で参照するため先に宣言する。
  let resourceHandles: RegisteredResourceHandles = new Map();

  /** `server.registerTool` の戻り値を名前付きで控える (一覧の出し入れに使う)。 */
  const recordTool = <T extends CapabilityToggle>(
    name: string,
    registered: T,
  ): T => {
    // 表に無いツールをここで落とす。登録時に落ちるので、capability 未定義のまま
    // 出荷されることがない (`requiredCapabilityForTool` は throw する)。
    requiredCapabilityForTool(name);
    toolHandles.set(name, registered);
    return registered;
  };

  /**
   * ロール解決の結果で一覧を貼り替える (**stdio 専用**)。
   *
   * HTTP はリクエストごとに `createMcpServer` を作り直すため、次のリクエストで
   * 自動的に最新のロールが反映される。そこで通知を送っても、stateless な
   * per-request サーバーからの `notifications/tools/list_changed` になり意味が無い。
   */
  const syncCatalog = (authorization: WorkspaceAuthorization): void => {
    if (mode !== 'stdio') return;
    if (sameCapabilities(authorization.capabilities, appliedCapabilities))
      return;
    appliedCapabilities = authorization.capabilities;
    const toolsChanged = applyCapabilities(
      toolHandles,
      appliedCapabilities,
      requiredCapabilityForTool,
    );
    const resourcesChanged = applyCapabilities(
      resourceHandles,
      appliedCapabilities,
      requiredCapabilityForResource,
    );
    // 変化があったときだけ通知する (毎回送るとクライアントが一覧を取り直し続ける)。
    // 送信失敗でツール実行を壊さない —— 認可そのものは call ガードが担うので、
    // 通知が届かなくても「見えているが呼べない」に留まり、権限は漏れない。
    if (toolsChanged) {
      try {
        server.sendToolListChanged();
      } catch {
        // 未接続 / 送信失敗は無視する。
      }
    }
    if (resourcesChanged) {
      try {
        server.sendResourceListChanged();
      } catch {
        // 同上。
      }
    }
  };

  /**
   * `withTelemetry` と capability ガードをまとめて掛ける。
   *
   * ガードは `withTelemetry` の**内側**。拒否も 1 回の呼び出しとして
   * `integration.mcp.invoked` に残り (`success: false`)、加えて
   * `integration.mcp.tool_denied` が拒否理由つきで出る。
   */
  const withGuardedTelemetry = <I, R extends GuardedToolResult>(
    toolName: string,
    handler: (input: I) => Promise<R>,
  ): ((input: I) => Promise<R>) => {
    const guarded = guardToolHandler(toolName, handler, {
      mode,
      telemetry,
      onAuthorized: syncCatalog,
      ...(opts.resolveAuthorization
        ? { resolve: opts.resolveAuthorization }
        : {}),
    });
    // 勧誘を外す経路 (ChatGPT App・外部ディレクトリ) では、上流のエラー本文に入った
    // アップグレードの勧誘文をツールの出力から外す (PRJ-3-2957 / PRJ-3-3342)。全ツールが
    // ここを通るので 1 箇所で済む。ほかの経路の出力は変えない。
    // かけるのは上流のエラー本文が入る失敗の結果 (isError) だけ。成功した一覧・
    // パラメータ・編集中の文言・ファイル名 (利用者のデータ) には触れない (セルフレビューの
    // 指摘)。get_generation_status は成功の結果に失敗理由が入るので、handler が
    // error.message / failedFiles[].message の欄だけから外す (omitUpgrade)。
    const output = omitUpgradePromotion
      ? async (input: I) => {
          const result = await guarded(input);
          return result.isError === true
            ? stripUpgradePromotionDeep(result)
            : result;
        }
      : guarded;
    return withTelemetry(telemetry, toolName, output);
  };

  // authenticate (OAuth2 PKCE flow — stdio モードのみ提供)
  if (mode === 'stdio') {
    recordTool(
      authenticateTool.name,
      server.registerTool(
        authenticateTool.name,
        {
          description: authenticateTool.description,
          inputSchema: z.object({
            force: z
              .boolean()
              .optional()
              .describe('既存トークンを破棄して再認証する場合 true'),
          }),
          annotations: {
            title: 'Authenticate with Re:port Flow',
            openWorldHint: true,
            destructiveHint: false,
          },
        },
        withGuardedTelemetry(authenticateTool.name, async (input) => {
          const result = await handleAuthenticate(input);
          // OAuth 完了 = ST-1 の `mcp_connected`。**成功時だけ**送る。
          //
          // 帰属先は**この呼び出しのスコープに記録された**資格情報から読む:
          // `authorize()` が交換直後に `recordCredentialWorkspace` へ書いているので
          // (`auth.ts` の `rememberWorkspace`)、ここでは同期・I/O 無しで確定する。
          // 保存済みトークンを読み直す (`getAuthWorkspaceId()`) 形にすると、並行する
          // `authenticate force=true` が別ワークスペースを保存した瞬間に帰属先が
          // すり替わる (PRJ-3-1117 が設計から消した競合)。
          //
          // handleAuthenticate の戻り値から抜くのも採らない — 人間向けテキストで、
          // 文言を変えるだけで壊れる。
          // 読めなければ帰属を付けずに送る — 接続した事実は失わない。
          if (result.isError !== true) {
            trackMcpConnected(telemetry, {
              workspaceId: getInvocationWorkspaceId(),
            });
            // 認証が変わればロールも変わる (別ワークスペースを選び直せる)。
            // 古い解決結果を捨ててから引き直し、ツール一覧を貼り替える
            // (`force: true` でのワークスペース切り替えを次の tools/list に反映)。
            clearWorkspaceRoleCache();
            syncCatalog(
              await (
                opts.resolveAuthorization ??
                (() => resolveWorkspaceAuthorization('stdio'))
              )(),
            );
          }
          return result;
        }),
      ),
    );
  }

  // get_design_parameters
  recordTool(
    getDesignParametersTool.name,
    server.registerTool(
      getDesignParametersTool.name,
      {
        description: getDesignParametersTool.description,
        inputSchema: z.object({
          designId: designIdSchema,
          version: versionSchema
            .optional()
            .describe('バージョン番号（省略時は最新版）'),
        }),
        annotations: {
          title: 'Get Template Parameters',
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      withGuardedTelemetry(getDesignParametersTool.name, async (input) =>
        handleGetDesignParameters(input),
      ),
    ),
  );

  // list_templates
  recordTool(
    listTemplatesTool.name,
    server.registerTool(
      listTemplatesTool.name,
      {
        description: listTemplatesTool.description,
        inputSchema: z.object({}),
        annotations: {
          title: 'List Re:port Flow Templates',
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      withGuardedTelemetry(listTemplatesTool.name, async (input) =>
        handleListTemplates(input),
      ),
    ),
  );

  // ─── generate_pdf_sync (両モード共通) ──────────────────────────────────
  // HTTP モードでは fileUrl + requestId + fileId を返すのみで、サーバー側
  // filesystem には保存しない (コンテナ内パスはクライアント不可達)。
  // stdio モードでは Roots/outputDir に保存し絶対パスを返す。
  // どちらのモードでも content に PDF の base64 blob は返さない (claude.ai / Claude Desktop は
  // MCP EmbeddedResource から PDF を inline 表示しないため、payload bloat を避ける)。
  // 例外は ChatGPT App 経路で、1MB 以下の PDF をモデルに渡らない `_meta` に載せる (下の HTTP 側)。
  if (mode === 'stdio') {
    recordTool(
      generatePdfSyncTool.name,
      server.registerTool(
        generatePdfSyncTool.name,
        {
          description: generatePdfSyncTool.description,
          inputSchema: singlePdfSyncSchema,
          annotations: {
            title: 'Generate PDF (sync)',
            readOnlyHint: false,
            // url 型パラメータの任意の URL を生成時に取りに行く (content-service
            // external-image-fetch.ts, PRJ-3-1389) = arbitrary destinations (PRJ-3-2957)
            openWorldHint: true,
            destructiveHint: false,
            idempotentHint: false,
          },
        },
        withGuardedTelemetry(generatePdfSyncTool.name, async (input) =>
          handleGeneratePdfSync(input, {
            mode: 'stdio',
            resolveOutputDir: () => resolveDefaultOutputDir(server),
            resolveAllowedRoots: () => resolveAllowedRoots(server),
          }),
        ),
      ),
    );
  } else {
    // HTTP モード: outputDir は受け付けない (サーバ filesystem には保存しない)。
    // 応答は fileUrl + requestId + fileId のみ。ChatGPT App 経路 (enableWidgets) だけ、
    // 同じ生成応答から 1MB 以下の PDF を受け取り、モデルに渡らない `_meta` に載せて
    // widget から保存させる (PRJ-3-3210。content は変えない)。
    recordTool(
      generatePdfSyncTool.name,
      server.registerTool(
        generatePdfSyncTool.name,
        {
          description: generatePdfSyncTool.description,
          inputSchema: singlePdfSchema,
          annotations: {
            title: 'Generate PDF (sync)',
            readOnlyHint: false,
            // url 型パラメータの任意の URL を生成時に取りに行く (content-service
            // external-image-fetch.ts, PRJ-3-1389) = arbitrary destinations (PRJ-3-2957)
            openWorldHint: true,
            destructiveHint: false,
            idempotentHint: false,
          },
          ...(enableWidgets
            ? { _meta: { 'openai/outputTemplate': PDF_SAVE_WIDGET_URI } }
            : {}),
        },
        withGuardedTelemetry(generatePdfSyncTool.name, async (input) =>
          handleGeneratePdfSync(input, {
            mode: 'http',
            resolvePlanNotice,
            embedPdfFile: enableWidgets,
          }),
        ),
      ),
    );
  }

  // ─── 他の filesystem-writing tools は stdio モード専用 ──────────────────
  // generate_pdfs_sync (ZIP) と download_* は claude.ai 等のリモートクライアントから
  // プレビュー対象にならないため、HTTP モードでは async 版のみ提供する。
  if (mode === 'stdio') {
    // generate_pdfs_sync (Roots-aware)
    recordTool(
      generatePdfsSyncTool.name,
      server.registerTool(
        generatePdfsSyncTool.name,
        {
          description: generatePdfsSyncTool.description,
          inputSchema: multiplePdfSyncSchema,
          annotations: {
            title: 'Generate Multiple PDFs (sync)',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
          },
        },
        withGuardedTelemetry(generatePdfsSyncTool.name, async (input) =>
          handleGeneratePdfsSync(input, {
            resolveOutputDir: () => resolveDefaultOutputDir(server),
            resolveAllowedRoots: () => resolveAllowedRoots(server),
          }),
        ),
      ),
    );

    // download_file
    recordTool(
      downloadFileTool.name,
      server.registerTool(
        downloadFileTool.name,
        {
          description: downloadFileTool.description,
          inputSchema: z.object({
            requestId: z
              .string()
              .describe(
                'generate_pdf_asyncで返されたrequestId（16 文字の英数字。UUID ではない）',
              ),
            fileId: z.string().describe('generate_pdf_asyncのfiles[].fileId'),
            fileName: z
              .string()
              .optional()
              .describe('保存ファイル名（省略時はfileId.pdf）'),
            outputDir: outputDirSchema,
          }),
          annotations: {
            title: 'Download Generated PDF',
            // Writes the downloaded PDF to disk (saveTempFile → fs.writeFile)
            // under outputDir or cwd, so NOT read-only despite "download" naming.
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
          },
        },
        withGuardedTelemetry(downloadFileTool.name, async (input) =>
          handleDownloadFile(input, {
            resolveAllowedRoots: () => resolveAllowedRoots(server),
          }),
        ),
      ),
    );

    // download_zip
    recordTool(
      downloadZipTool.name,
      server.registerTool(
        downloadZipTool.name,
        {
          description: downloadZipTool.description,
          inputSchema: z.object({
            requestId: z
              .string()
              .describe(
                'generate_pdfs_asyncで返されたrequestId（16 文字の英数字。UUID ではない）',
              ),
            fileName: z
              .string()
              .optional()
              .describe('保存ファイル名（省略時はrequestId.zip）'),
            outputDir: outputDirSchema,
          }),
          annotations: {
            title: 'Download Batch ZIP',
            // Writes the batch ZIP to disk under outputDir or cwd
            // (same rationale as download_file).
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
          },
        },
        withGuardedTelemetry(downloadZipTool.name, async (input) =>
          handleDownloadZip(input, {
            resolveAllowedRoots: () => resolveAllowedRoots(server),
          }),
        ),
      ),
    );

    // generate_pdf_async は HTTP モードでは非公開化 (sync が data+fileUrl+fileId を
    // 1 リクエストで返せるため、リモートクライアント側で async を呼び分ける合理性が
    // 薄く、Claude がツール選択を誤る原因になる)。stdio モードでは Claude Desktop /
    // Code 内のローカル開発で個別生成 → download_file の組み合わせを使うケースが
    // あるため引き続き提供。
    recordTool(
      generatePdfAsyncTool.name,
      server.registerTool(
        generatePdfAsyncTool.name,
        {
          description: generatePdfAsyncTool.description,
          inputSchema: singlePdfSchema,
          annotations: {
            title: 'Generate PDF (async)',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: false,
          },
        },
        withGuardedTelemetry(generatePdfAsyncTool.name, async (input) =>
          handleGeneratePdfAsync(input),
        ),
      ),
    );
  }

  // generate_pdfs_async (両モード共通: 複数 PDF を非同期生成。
  // 単数 sync では捌けない bulk 用途のため HTTP モードでも残す)
  recordTool(
    generatePdfsAsyncTool.name,
    server.registerTool(
      generatePdfsAsyncTool.name,
      {
        description: generatePdfsAsyncTool.description,
        inputSchema: multiplePdfSchema,
        annotations: {
          title: 'Generate Multiple PDFs (async)',
          readOnlyHint: false,
          // generate_pdf_sync と同じ理由 (PRJ-3-2957)
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: false,
        },
        ...slackToolMeta,
      },
      withGuardedTelemetry(generatePdfsAsyncTool.name, async (input) =>
        handleGeneratePdfsAsync(input, { slackCard, resolvePlanNotice }),
      ),
    ),
  );

  // get_generation_status (両モード共通, PRJ-3-2018): 非同期生成の完了・失敗を
  // ダウンロードを試さずに確認する読み取りツール。HTTP モードでも
  // generate_pdfs_async が登録されるので、その状態確認の手段として両モードに置く。
  recordTool(
    getGenerationStatusTool.name,
    server.registerTool(
      getGenerationStatusTool.name,
      {
        description: getGenerationStatusTool.description,
        inputSchema: z.object({
          requestId: z
            .string()
            .describe(
              'generate_pdf_async / generate_pdfs_async で返された requestId（16 文字の英数字。UUID ではない）',
            ),
        }),
        annotations: {
          title: 'Get PDF Generation Status',
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
        ...slackToolMeta,
      },
      withGuardedTelemetry(getGenerationStatusTool.name, async (input) =>
        handleGetGenerationStatus(input, {
          mode,
          slackBlocks: enableSlackBlocks,
          // 勧誘を外す経路ではアップグレードの案内を伝えさせない (PRJ-3-2957 / PRJ-3-3342)
          omitUpgrade: omitUpgradePromotion,
        }),
      ),
    ),
  );

  // suggest_params (Sampling-backed)
  // NOTE: Sampling は 2026-07-28 で Deprecated (SEP-2577)。旧仕様接続 (stdio の
  // Claude Desktop 等) では従来どおり push 型 sampling/createMessage を使い、
  // 2026-07-28 接続や Sampling 非対応クライアントでは既存のスキーマフォールバック
  // (samplingUnavailableResult) が自動で効く (capability 判定 + 例外捕捉)。
  recordTool(
    suggestParamsTool.name,
    server.registerTool(
      suggestParamsTool.name,
      {
        description: suggestParamsTool.description,
        inputSchema: z.object({
          designId: designIdSchema,
          version: versionSchema
            .optional()
            .describe('バージョン番号（省略時は最新版）'),
          description: z
            .string()
            .describe(
              '出力する PDF の内容を書いた自然文（例: "請求書、宛先A社、合計1万円"）',
            ),
        }),
        annotations: {
          title: 'Suggest Parameters via Sampling',
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
        },
      },
      withGuardedTelemetry(suggestParamsTool.name, async (input) =>
        handleSuggestParams(server, input),
      ),
    ),
  );

  // ─── ChatGPT Apps コネクター規約ツール (search / fetch) ──────────────────
  // ChatGPT は Developer Mode 無し (一般 Apps 経路) の MCP サーバーに対し、
  // 固定名ツール `search` / `fetch` の存在を期待する。list_templates /
  // get_design_parameters のラッパーで、両モードに登録する (Claude 系クライアント
  // でも検索導線として機能するため stdio でも提供)。
  // widget 有効時 (ChatGPT App 経路) は search の結果を ui:// widget でカード表示する。
  // _meta["openai/outputTemplate"] が widget リソース URI を参照し、ChatGPT は
  // tools/call 後にそのリソースを読み取り iframe でレンダリングする。widget 無効時
  // (claude.ai / stdio 等) では _meta を付けない。
  recordTool(
    searchTool.name,
    server.registerTool(
      searchTool.name,
      {
        description: searchTool.description,
        inputSchema: z.object(searchInputSchema),
        annotations: {
          title: 'Search Re:port Flow Templates',
          readOnlyHint: true,
          // 参照範囲はユーザー自身のワークスペース内テンプレートカタログに限定され、
          // 外部サイト / Web へはアクセスしない (closed-world)。ChatGPT 等の安全判定で
          // 「外部探索ツール」と誤認されるのを避けるため明示する。
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
        ...(enableWidgets
          ? { _meta: { 'openai/outputTemplate': TEMPLATE_LIST_WIDGET_URI } }
          : {}),
      },
      withGuardedTelemetry(searchTool.name, async (input) => {
        const result = await handleSearch(input);
        // ウィジェットには structuredContent が届かないことがあるので、ChatGPT App 経路では
        // 同じ内容を _meta にも載せる（PRJ-3-2707。widget 無効時は結果を変えない）
        return enableWidgets ? withViewMeta(result) : result;
      }),
    ),
  );

  recordTool(
    fetchTool.name,
    server.registerTool(
      fetchTool.name,
      {
        description: fetchTool.description,
        inputSchema: z.object(fetchInputSchema),
        annotations: {
          title: 'Fetch Re:port Flow Template Details',
          readOnlyHint: true,
          // search と同様 closed-world: 内部テンプレートカタログのみを参照する。
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      withGuardedTelemetry(fetchTool.name, async (input) => handleFetch(input)),
    ),
  );

  // ─── 公開ギャラリーツール (search_gallery_templates / get_gallery_template) ──
  // ワークスペース内デザインを対象とする既存 search / fetch / list_templates とは
  // 別系統で、公開テンプレートギャラリー (認証不要 API) を参照する。テンプレートを
  // 1 件も持たないユーザーでも会話が詰まらないようにするための読み取り導線
  // (PRJ-3-1237)。両モード (stdio / HTTP) に登録する。説明の「認証の要否」は
  // 接続の種類で書き分ける (HTTP は tools/call を認証で保護する。PRJ-3-3341)。
  recordTool(
    searchGalleryTemplatesTool.name,
    server.registerTool(
      searchGalleryTemplatesTool.name,
      {
        description: galleryToolDescription(searchGalleryTemplatesTool, mode),
        inputSchema: z.object(searchGalleryTemplatesInputSchema),
        annotations: {
          title: 'Search Public Template Gallery',
          readOnlyHint: true,
          // 参照先は Re:port Flow 自身の公開ギャラリー API に限定され、
          // 外部サイト / Web へはアクセスしない (closed-world)。
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      // integration.mcp.invoked (呼び出し回数) に加えて、検索語そのものを
      // integration.mcp.gallery.searched として送る (PRJ-3-1350)。公開一覧 API に
      // テキスト検索が無くフィルタは MCP 側で行うため、ここで拾わないと
      // 「どの帳票が探されたか」はどこにも残らない。
      withGuardedTelemetry(searchGalleryTemplatesTool.name, async (input) =>
        handleSearchGalleryTemplates(input, {
          onSearched: (observation) =>
            trackGallerySearched(telemetry, observation),
        }),
      ),
    ),
  );

  recordTool(
    getGalleryTemplateTool.name,
    server.registerTool(
      getGalleryTemplateTool.name,
      {
        description: galleryToolDescription(getGalleryTemplateTool, mode),
        inputSchema: z.object(getGalleryTemplateInputSchema),
        annotations: {
          title: 'Get Public Gallery Template Details',
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      withGuardedTelemetry(getGalleryTemplateTool.name, async (input) =>
        handleGetGalleryTemplate(input),
      ),
    ),
  );

  // copy_gallery_template (PRJ-3-1238): report-mcp 初の書き込みツール。
  // 複製先はアクセストークン JWT の workspace_id 固定（引数で受けない）。
  // 呼ぶたびに新しいデザインが作成されるため idempotentHint: false。
  recordTool(
    copyGalleryTemplateTool.name,
    server.registerTool(
      copyGalleryTemplateTool.name,
      {
        description: copyGalleryTemplateTool.description,
        inputSchema: z.object(copyGalleryTemplateInputSchema),
        annotations: {
          title: 'Copy Gallery Template to Workspace',
          readOnlyHint: false,
          openWorldHint: false,
          // 既存データを一切変更・削除しない（新規作成のみ）
          destructiveHint: false,
          idempotentHint: false,
        },
      },
      // 検索 → 複製の転換を見るため slug も記録する (PRJ-3-1350)。
      withGuardedTelemetry(copyGalleryTemplateTool.name, async (input) =>
        handleCopyGalleryTemplate(input, {
          onCopied: (observation) => trackGalleryCopied(telemetry, observation),
        }),
      ),
    ),
  );

  // 公開フォームの実行 (PRJ-3-3505)。ログイン済みなら、ワークスペースのロールや、公開者の
  // ワークスペースに所属しているかを問わない (capability `authenticated`)。
  recordTool(
    getPublicFormTool.name,
    server.registerTool(
      getPublicFormTool.name,
      {
        description: getPublicFormTool.description,
        inputSchema: z.object(getPublicFormInputSchema),
        annotations: {
          title: 'Get Public Form Fields',
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      withGuardedTelemetry(getPublicFormTool.name, async (input) =>
        handleGetPublicForm(input),
      ),
    ),
  );

  recordTool(
    generatePdfFromPublicFormTool.name,
    server.registerTool(
      generatePdfFromPublicFormTool.name,
      {
        description: generatePdfFromPublicFormTool.description,
        inputSchema: z.object(generatePdfFromPublicFormInputSchema),
        annotations: {
          title: 'Generate PDF from Public Form',
          readOnlyHint: false,
          // 公開者のワークスペースに残り、url 型の項目は生成時に外部へ取りに行く
          openWorldHint: true,
          destructiveHint: false,
          idempotentHint: false,
        },
      },
      withGuardedTelemetry(generatePdfFromPublicFormTool.name, async (input) =>
        handleGeneratePdfFromPublicForm(
          input,
          mode === 'stdio'
            ? {
                mode,
                resolveOutputDir: () => resolveDefaultOutputDir(server),
                resolveAllowedRoots: () => resolveAllowedRoots(server),
              }
            : { mode },
        ),
      ),
    ),
  );

  recordTool(
    listPublicFormPdfsTool.name,
    server.registerTool(
      listPublicFormPdfsTool.name,
      {
        description: listPublicFormPdfsTool.description,
        inputSchema: z.object({}),
        annotations: {
          title: 'List My Public Form PDFs',
          readOnlyHint: true,
          openWorldHint: false,
          destructiveHint: false,
          idempotentHint: true,
        },
      },
      withGuardedTelemetry(listPublicFormPdfsTool.name, async () =>
        handleListPublicFormPdfs(),
      ),
    ),
  );

  // ─── ChatGPT 内のデザイン編集 (PRJ-3-2678 / PRJ-3-2679) ─────────────────────
  // 一次仕様: Notion「ChatGPT内デザイン編集（MCP Apps ウィジェット）一次仕様案」の判断記録
  // （2026-11-07）: ネイティブ widget ＋「ReportFlow で開く」、AI の変更はプレビューの後に
  // ユーザーが適用、新ツールは **HTTP の ChatGPT App 経路のときだけ**登録する
  // （`?widgets=1`、または上流が受理した ChatGPT 宛てトークンの固定 URL。PRJ-3-2947 / PRJ-3-2950）。
  // stdio と通常の HTTP（claude.ai 等）のツール集合は変えない。
  //
  // Claude の検証プロファイル（PRJ-3-3452。staging・既定無効・許可した WS と OAuth クライアント
  // だけ）も同じツール・同じ handler を使う。違いは次の 4 点だけ:
  // - UI の参照を MCP Apps 標準の `_meta.ui.resourceUri` にする（ChatGPT 宛ての接続のメタデータは変えない）
  // - 白紙作成（create_blank_design）を出さない（既存帳票の編集に限る）
  // - 適用は既定で書き込まない診断にする（モデルから呼べないことを実機で確かめるまで。親タスクの G2）
  // - 結果を Claude が UI を描画できる大きさに抑え、プレビュー画像は画面にだけ載せる
  //   （CLAUDE_EDITOR_RESULT_OPTIONS。`?widgets=1` で ChatGPT 宛てでないトークンの接続も同じ。PRJ-3-3452）
  if (enableWidgets || claudeEditor !== undefined) {
    const editorTemplate: Record<string, unknown> = enableWidgets
      ? {
          'openai/outputTemplate': DESIGN_EDITOR_WIDGET_URI,
          // ウィジェットからの callTool を許す（OpenAI 固有の legacy キー）
          'openai/widgetAccessible': true,
          // ChatGPT 宛てでない接続（`?widgets=1` の URL につながった Claude など）には MCP Apps
          // 標準のキーも付ける。Claude は `openai/*` を読まないので、標準のキーが無いと編集画面と
          // 「適用」ボタンを描画しない（2026-12-20 の実機。PRJ-3-3452）。指す widget は同じ。
          // ChatGPT 宛ての接続の定義は変えない
          ...(compactEditorResults ? claudeEditorToolMeta() : {}),
        }
      : claudeEditorToolMeta();
    // Claude では結果が大きすぎると UI が描画されない（約 15 万字。Claude の troubleshooting）。
    // そうした接続では結果を Claude の上限に抑え（CLAUDE_EDITOR_RESULT_OPTIONS）、
    // 実機の切り分けのため結果の大きさと画像の数をログに残す
    const resultOptions: DesignEditorResultOptions = compactEditorResults
      ? CLAUDE_EDITOR_RESULT_OPTIONS
      : {};
    const measured = <I, R extends DesignEditorToolResult>(
      toolName: string,
      handler: (input: I) => Promise<R>,
    ): ((input: I) => Promise<R>) =>
      !compactEditorResults
        ? handler
        : async (input: I) => {
            const result = await handler(input);
            logClaudeEditorResultSize(toolName, result, {
              // どの経路で Claude 向けに扱ったか（`?widgets=1` に ChatGPT が混ざっていないかを見る）
              route:
                claudeEditor !== undefined
                  ? 'claude_profile'
                  : 'widgets_non_chatgpt',
              ...(opts.oauthClientKind !== undefined
                ? { clientKind: opts.oauthClientKind }
                : {}),
              // トークン以外の手がかり: クライアントが名乗った名前の種類（実名は載せない。
              // HTTP では名乗りが届かず other になることがある。client-kind.ts）
              mcpClient: classifyMcpClient(
                server.server.getClientVersion()?.name,
              ),
            });
            return result;
          };

    recordTool(
      openDesignEditorTool.name,
      server.registerTool(
        openDesignEditorTool.name,
        {
          // Claude 向けに扱う接続（`?widgets=1` の Claude を含む）では「ChatGPT 内の」を直す
          description:
            enableWidgets && !compactEditorResults
              ? openDesignEditorTool.description
              : claudeEditorDescription(openDesignEditorTool.description),
          inputSchema: z.object(openDesignEditorInputSchema),
          annotations: {
            title: 'Open Template Editor',
            readOnlyHint: true,
            openWorldHint: false,
            destructiveHint: false,
            idempotentHint: true,
          },
          _meta: editorTemplate,
        },
        measured(
          openDesignEditorTool.name,
          withErrorView(
            withGuardedTelemetry(openDesignEditorTool.name, async (input) =>
              handleOpenDesignEditor(input, resultOptions),
            ),
          ),
        ),
      ),
    );

    // 白紙から新しく作る（PRJ-3-3145）。作ったら同じ designId で編集画面を開いて返すので、
    // 開く処理と同じ widget を描画する。新しいテンプレートを 1 件作る書き込み（既存は変えない）。
    // ChatGPT 経路だけ
    if (enableWidgets) {
      recordTool(
        createBlankDesignTool.name,
        server.registerTool(
          createBlankDesignTool.name,
          {
            description: compactEditorResults
              ? claudeEditorDescription(createBlankDesignTool.description)
              : createBlankDesignTool.description,
            inputSchema: z.object(createBlankDesignInputSchema),
            annotations: {
              title: 'Create Blank Template',
              readOnlyHint: false,
              openWorldHint: false,
              // 既存データを変更・削除しない（新規作成のみ）
              destructiveHint: false,
              // 同じ requestId の再送は 2 件目を作らないが、requestId を省略した呼び出しは毎回作る
              idempotentHint: false,
            },
            _meta: editorTemplate,
          },
          measured(
            createBlankDesignTool.name,
            withErrorView(
              markRejectedAsNotCreated(
                withGuardedTelemetry(
                  createBlankDesignTool.name,
                  async (input) =>
                    handleCreateBlankDesign(input, { resultOptions }),
                ),
              ),
            ),
          ),
        ),
      );
    }

    recordTool(
      previewDesignChangesTool.name,
      server.registerTool(
        previewDesignChangesTool.name,
        {
          description: compactEditorResults
            ? claudeEditorDescription(previewDesignChangesTool.description)
            : previewDesignChangesTool.description,
          inputSchema: z.object(previewDesignChangesInputSchema),
          annotations: {
            title: 'Preview Template Changes',
            // 書き込まない（API は適用後の姿をメモリ上で描画するだけ）
            readOnlyHint: true,
            openWorldHint: false,
            destructiveHint: false,
            idempotentHint: true,
          },
          _meta: editorTemplate,
        },
        measured(
          previewDesignChangesTool.name,
          withErrorView(
            withGuardedTelemetry(previewDesignChangesTool.name, async (input) =>
              handlePreviewDesignChanges(input, resultOptions),
            ),
          ),
        ),
      ),
    );

    // 反映はウィジェットの「適用」ボタンから呼ぶ（判断 Q2）。モデルには見せない
    // （MCP Apps の `_meta.ui.visibility`）。ホストがこれを解釈しない場合も、
    // 書き込みツールとしてホストの確認 UI に掛かり、`expectedRevision` の不一致は API が拒否する。
    // Claude の検証プロファイルでは `ui.visibility` だけを付け、`live` を明示するまでは同じ名前・
    // 同じ入力・同じ権限（WRITE 以上）のまま書き込まない診断の応答にする（親タスクの G2）。
    const applyDiagnostic = claudeEditor?.apply === 'diagnostic';
    recordTool(
      applyDesignChangesTool.name,
      server.registerTool(
        applyDesignChangesTool.name,
        {
          description: applyDesignChangesTool.description,
          inputSchema: z.object(applyDesignChangesInputSchema),
          annotations: {
            title: 'Apply Template Changes',
            readOnlyHint: false,
            openWorldHint: false,
            // 既存のテンプレートの内容を書き換える
            destructiveHint: true,
            // 同じ executionId・同じ batch の再送は二重に適用されない
            idempotentHint: true,
          },
          _meta: enableWidgets
            ? {
                'openai/widgetAccessible': true,
                // モデルから隠す。MCP Apps 標準のキーと、widget 接続と同じく OpenAI 独自の
                // キーの両方を付ける（どちらを解釈するかはホストの版による。reportflow-mcp#208 の指摘）
                ui: { visibility: ['app'] },
                'openai/visibility': 'private',
              }
            : { ui: { visibility: ['app'] } },
        },
        withGuardedTelemetry(applyDesignChangesTool.name, async (input) =>
          // ウィジェットの callTool の結果にも structuredContent が届かないことがある（PRJ-3-2707）
          withViewMeta(
            applyDiagnostic
              ? handleClaudeApplyDiagnostic(input)
              : await handleApplyDesignChanges(input),
          ),
        ),
      ),
    );
  }

  // ─── 会話の画像の受け取り（PRJ-3-3371。ChatGPT App 経路だけ） ────────────────────
  // `openai/fileParams` に挙げた引数へ、ChatGPT が会話のファイルを入れて呼ぶ。
  if (enableWidgets && isDesignImageImportEnabled()) {
    recordTool(
      registerDesignImageTool.name,
      server.registerTool(
        registerDesignImageTool.name,
        {
          description: registerDesignImageTool.description,
          inputSchema: z.object(registerDesignImageInputSchema),
          annotations: {
            title: 'Register Image for Page Background',
            readOnlyHint: false,
            openWorldHint: false,
            // テンプレートも既存の画像も変えない
            destructiveHint: false,
            // 同じ画像の再送は重複しない
            idempotentHint: true,
          },
          _meta: { 'openai/fileParams': ['file'] },
        },
        withGuardedTelemetry(registerDesignImageTool.name, async (input) =>
          handleRegisterDesignImage(input),
        ),
      ),
    );
  }
  // 受け渡しの検証（staging だけ。保存しない）。実機の確認（PRJ-3-3372）が済んだら外す。
  if (enableWidgets && isImageHandoffProbeEnabled()) {
    recordTool(
      imageHandoffProbeTool.name,
      server.registerTool(
        imageHandoffProbeTool.name,
        {
          description: imageHandoffProbeTool.description,
          inputSchema: z.object(imageHandoffProbeInputSchema),
          annotations: {
            title: 'Image Handoff Probe (staging)',
            readOnlyHint: true,
            openWorldHint: false,
            destructiveHint: false,
            idempotentHint: true,
          },
          _meta: { 'openai/fileParams': ['file'] },
        },
        withGuardedTelemetry(imageHandoffProbeTool.name, async (input) =>
          handleImageHandoffProbe(input),
        ),
      ),
    );
  }

  // ─── PDF ダウンロード形式の検証（PRJ-3-3210。staging の ChatGPT App 経路だけ） ──
  // 固定のダミー PDF を候補の形式すべてで返し、ChatGPT 実機でどれがファイルとして
  // 扱われるかを確かめる。効いた形式を generate_pdf_sync に組み込んだら外す。
  const enablePdfDownloadProbe = enableWidgets && isPdfDownloadProbeEnabled();
  if (enablePdfDownloadProbe) {
    recordTool(
      pdfDownloadProbeTool.name,
      server.registerTool(
        pdfDownloadProbeTool.name,
        {
          description: pdfDownloadProbeTool.description,
          inputSchema: z.object(pdfDownloadProbeInputSchema),
          annotations: {
            title: 'PDF Download Probe (staging)',
            readOnlyHint: true,
            openWorldHint: false,
            destructiveHint: false,
            idempotentHint: true,
          },
          _meta: {
            'openai/outputTemplate': PDF_DOWNLOAD_PROBE_WIDGET_URI,
            'openai/widgetAccessible': true,
          },
        },
        async (input, ctx) =>
          withGuardedTelemetry(
            pdfDownloadProbeTool.name,
            (probeInput: {
              variant?: PdfDownloadProbeVariant;
              paddingKb?: number;
            }) => {
              const result = handlePdfDownloadProbe(probeInput, {
                baseUrl: MCP_RESOURCE_URL,
                request: {
                  envelope: ctx.mcpReq.envelope,
                  requestMeta: ctx.mcpReq._meta,
                  initializeCapabilities: server.server.getClientCapabilities(),
                  clientInfo: server.server.getClientVersion(),
                },
              });
              // 何が申告されたかをログにも残す（キー名だけ）
              console.log(
                JSON.stringify({
                  event: 'pdf_download_probe_called',
                  variant: result.structuredContent.variant,
                  request: result.structuredContent.request,
                }),
              );
              return Promise.resolve(result);
            },
          )(input),
      ),
    );
    recordTool(
      pdfDownloadProbeReportTool.name,
      server.registerTool(
        pdfDownloadProbeReportTool.name,
        {
          description: pdfDownloadProbeReportTool.description,
          inputSchema: z.object(pdfDownloadProbeReportInputSchema),
          annotations: {
            title: 'PDF Download Probe Report (staging)',
            readOnlyHint: true,
            openWorldHint: false,
            destructiveHint: false,
            idempotentHint: true,
          },
          _meta: {
            'openai/widgetAccessible': true,
            ui: { visibility: ['app'] },
            'openai/visibility': 'private',
          },
        },
        withGuardedTelemetry(pdfDownloadProbeReportTool.name, (input) =>
          Promise.resolve(handlePdfDownloadProbeReport(input)),
        ),
      ),
    );
  }

  // Prompts (recipe cards) & Resources (read-only data) — 各 register 関数が
  // 内部で server.registerPrompt() / server.registerResource() を呼んで
  // capability を自動登録します。
  //
  // Prompts はロールで出し分けない。中身は静的なレシピ文だけで、ワークスペースの
  // API を一切叩かないため (`prompts/*.ts` は上流呼び出しを持たない)。ST-1 判断3 の
  // 「未認証では公開ギャラリー系ツールと静的リソースのみ」に対応する。
  registerPrompts(server);
  resourceHandles = registerResources(server, pkg, () => appliedCapabilities);

  // Apps SDK widget リソース (ui://) は widget 有効時 (ChatGPT App 経路) のみ登録。
  // search の outputTemplate から参照される。claude.ai / stdio では登録しない。
  // widget は静的 HTML なので capability は public (ChatGPT 経路だけ権限集合が
  // ずれることが無いよう、通常経路と同じ表から引く)。
  if (enableWidgets) {
    resourceHandles.set(
      'template-list-widget',
      registerWidgetResources(server),
    );
    resourceHandles.set(
      'design-editor-widget',
      registerDesignEditorWidgetResource(server),
    );
    resourceHandles.set(
      'pdf-save-widget',
      registerPdfSaveWidgetResource(server),
    );
  }
  // Claude の検証プロファイル（PRJ-3-3452）は編集 widget だけ（一覧・PDF 保存の widget は出さない）
  if (claudeEditor !== undefined) {
    resourceHandles.set(
      'design-editor-widget',
      registerDesignEditorWidgetResource(server),
    );
  }
  if (enablePdfDownloadProbe) {
    resourceHandles.set(
      'pdf-download-probe-widget',
      registerPdfDownloadProbeWidgetResource(server),
    );
  }

  // 認可済み capability を初期状態として反映する (未許可のものは `disable()`)。
  applyCapabilities(
    toolHandles,
    appliedCapabilities,
    requiredCapabilityForTool,
  );
  applyCapabilities(
    resourceHandles,
    appliedCapabilities,
    requiredCapabilityForResource,
  );

  return server;
};

/**
 * stdio 接続を開くときの capability 解決。
 *
 * 未認証 (トークン未保存) なら 1 バイトもネットワークへ出ずに
 * `unauthenticated` へ落ちる (`getAuthHeaders` が `AuthRequiredError`)。
 * 保存済みトークンがあるときだけ `GET /workspace/list` を 1 回引く。
 * どちらの場合も**例外は投げない**ので、オフラインでも接続そのものは成立し、
 * 公開ギャラリーツールと `authenticate` は使える。
 */
export const resolveStdioCapabilities = async (): Promise<
  ReadonlySet<WorkspaceCapability>
> => (await resolveWorkspaceAuthorization('stdio')).capabilities;

/**
 * stdio エントリ。serveStdio が接続の opening exchange で世代を判定し、
 * 旧仕様 (initialize ハンドシェイク) と 2026-07-28 (server/discover +
 * per-request _meta envelope) の両方を単一 factory で処理する。
 * serveStdio は同期にハンドルを返し、以降のライフサイクル (transport の
 * 起動・切断) はハンドル側が持つ。HTTP モードはこの関数を使わない。
 */
export const startServer = (): void => {
  serveStdio(
    async () =>
      createMcpServer({ capabilities: await resolveStdioCapabilities() }),
    {
      // stdout は MCP プロトコルチャンネルのため、エラーは stderr へ流す
      // (v1 の connect().catch(console.error) 相当の可視性を維持)。
      onerror: (err: Error) => console.error('[reportflow-mcp]', err),
    },
  );
};
