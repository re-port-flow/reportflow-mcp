import { decodeJwtPayload } from './jwt.js';

/**
 * ChatGPT 固定 OAuth クライアント（reposts-api seed `chatgpt-app`）。
 *
 * 公開識別子であり、本人性や権限の証拠にはならない。カタログを選ぶときだけ
 * 使い、workspace role / capability / call guard は別のままにする。
 */
export const CHATGPT_APP_OAUTH_CLIENT_ID = 'chatgpt-app';

/**
 * reposts-api が ChatGPT 宛てのクライアントのトークンに載せる `client_platform` の値
 * （PRJ-3-2950）。
 *
 * ChatGPT の既存プラグインは DCR（`dcr-<32hex>`）で登録されていて、ChatGPT 側では
 * client ID も接続 URL も変えられない。`dcr-` の接頭辞や個別の DCR ID を条件にすると
 * 誰の DCR でも満たせるので使わない。代わりに reposts-api が**登録済み redirect_uri が
 * すべて ChatGPT のコールバック**のクライアントにだけ署名して載せる値を見る。
 * そのクライアントの認可コードは chatgpt.com にしか届かないので、トークンの持ち主は
 * ChatGPT になる。CIMD の接続では client_id が ChatGPT の文書の URL
 * （固定の `/oauth/client.json` と、接続ごとの `/oauth/{callback_id}/client.json`）の
 * ときに載る（PRJ-3-3486）。上流が受理する前（署名未検証）には読まない。
 */
export const CHATGPT_CLIENT_PLATFORM = 'chatgpt';

export type WidgetPublicationInput = {
  /** URL クエリ `widgets` の値。`'1'` だけが従来経路。 */
  widgetsQuery: string | null;
  /**
   * 上流 API がこのリクエストの Bearer を受理したか。
   *
   * `resolveWorkspaceAuthorization` の `resolved` だけが true。未認証・
   * 不正署名・期限切れ（上流の 401）・403・上流障害は false。MCP は JWT の
   * 署名を検証しないので、受理前の `client_id` は読まない。
   */
  upstreamAccepted: boolean;
  /** 受理判定に使ったのと同じ Bearer。無いときは undefined。 */
  accessToken: string | undefined;
};

/**
 * 受理済みトークンから `client_id` を読む。文字列でなければ null。
 * 前後の空白や大文字小文字の違いは別値（`m_oauth_client.client_id` は
 * utf8mb4_bin）。
 */
export const oauthClientIdFromAccessToken = (token: string): string | null => {
  const clientId = decodeJwtPayload(token)?.client_id;
  return typeof clientId === 'string' && clientId.length > 0 ? clientId : null;
};

/**
 * 受理済みトークンが ChatGPT 宛てに発行されたか（PRJ-3-2950）。
 *
 * - 固定クライアント `chatgpt-app`（`client_id` で決まる）
 * - `client_platform` が `chatgpt`（ChatGPT の DCR 接続と CIMD 接続）
 *
 * `client_platform` は `client_id` があるトークンでだけ見る（reposts-api は
 * authorization_code / refresh_token の発行時に両方を載せる）。値は完全一致。
 */
export const isChatgptAccessToken = (token: string): boolean => {
  const payload = decodeJwtPayload(token);
  if (payload === null || typeof payload !== 'object') return false;
  const clientId = oauthClientIdFromAccessToken(token);
  if (clientId === null) return false;
  if (clientId === CHATGPT_APP_OAUTH_CLIENT_ID) return true;
  return payload.client_platform === CHATGPT_CLIENT_PLATFORM;
};

/**
 * 受理済みトークンのクライアントの大まかな種類（ログ用。PRJ-3-3452）。識別子そのものは返さない。
 * `?widgets=1` の URL で Claude 向けに扱った接続に ChatGPT のクライアントが混ざっていないかを、
 * 本番のログで確かめるために使う。
 * - chatgpt: {@link isChatgptAccessToken}
 * - claude: claude.ai の Client ID Metadata Document（`https://claude.ai/` で始まる client_id）
 * - dcr: 動的登録のクライアント（`dcr-` で始まる。誰の接続かは分からない）
 * - other: それ以外 / none: client_id が無い
 */
export type OAuthClientKind = 'chatgpt' | 'claude' | 'dcr' | 'other' | 'none';

export const oauthClientKind = (token: string): OAuthClientKind => {
  if (isChatgptAccessToken(token)) return 'chatgpt';
  const clientId = oauthClientIdFromAccessToken(token);
  if (clientId === null) return 'none';
  if (clientId.startsWith('https://claude.ai/')) return 'claude';
  if (clientId.startsWith('dcr-')) return 'dcr';
  return 'other';
};

/**
 * HTTP の ChatGPT 用 widget（編集ツール・ui:// リソース・outputTemplate）を
 * このリクエストで公開するか。
 *
 * - `?widgets=1` は Bearer が無くても従来どおり公開する。
 * - クエリが無い固定 URL では、上流が受理したトークンが ChatGPT 宛て
 *   （{@link isChatgptAccessToken}: `client_id` が `chatgpt-app`、または
 *   `client_platform` が `chatgpt`）のときだけ公開する。
 * - stdio はこの関数を通さない（`createMcpServer` は HTTP かつ
 *   `enableWidgets` のときだけ登録する）。
 */
export const widgetsEnabledForHttpRequest = (
  input: WidgetPublicationInput,
): boolean => {
  if (input.widgetsQuery === '1') return true;
  if (!input.upstreamAccepted || input.accessToken === undefined) return false;
  return isChatgptAccessToken(input.accessToken);
};

// ─── Claude 検証プロファイル（PRJ-3-3452 / PRJ-3-3454） ─────────────────────────
//
// Claude Web / Desktop の MCP Apps で、既存帳票の編集（開く → プレビュー → ウィジェットの
// 「適用」）を staging の限られた接続だけで検証するための公開判定。ChatGPT 経路
// （`enableWidgets`）とは別に持ち、ChatGPT のカタログ・メタデータは変えない。
//
// 次の条件が**すべて**そろったときだけ有効にする（どれかが欠けたら従来のカタログのまま）:
// 1. `NODE_ENV=staging`（本番では設定しても有効にならない）
// 2. `REPORTFLOW_CLAUDE_EDITOR=1`（既定は無効。機能停止はこの値を外すだけ）
// 3. 上流が同じ Bearer を受理した（`resolveWorkspaceAuthorization` が resolved）
// 4. 上流が照合したワークスペース ID が `REPORTFLOW_CLAUDE_EDITOR_WORKSPACE_IDS` にある
// 5. 受理済みトークンの `client_id` が `REPORTFLOW_CLAUDE_EDITOR_CLIENT_IDS` にある
//
// `?widgets=1`・User-Agent・未検証の claim（`client_platform=claude` など）は条件にしない
// （誰でも付けられる。reposts-api は Claude 向けの `client_platform` を発行しない）。
// ここは**カタログを選ぶだけ**で、ツールの実行は従来どおりワークスペースのロール・
// スコープ・プランの認可（call ガード）を通る。

/** 適用ボタンの経路を、書き込まない診断にするか既存の適用処理につなぐか（親タスクの G2 / G3）。 */
export type ClaudeEditorApplyMode = 'diagnostic' | 'live';

export type ClaudeEditorProfile = { apply: ClaudeEditorApplyMode };

export type ClaudeEditorProfileInput = {
  env: Readonly<Record<string, string | undefined>>;
  /** ChatGPT 経路が有効なリクエストか。有効なら Claude のプロファイルは混ぜない。 */
  chatgptWidgetsEnabled: boolean;
  upstreamAccepted: boolean;
  /** 上流が照合済みのワークスペース ID（resolved のときだけ）。 */
  workspaceId: string | undefined;
  accessToken: string | undefined;
};

/** 判定の結果。無効のときは理由を返す（staging の診断ログ用。値は持たない）。 */
export type ClaudeEditorProfileDecision =
  | { enabled: true; profile: ClaudeEditorProfile; clientId: string }
  | {
      enabled: false;
      reason:
        | 'not_staging'
        | 'flag_off'
        | 'chatgpt_route'
        | 'not_accepted'
        | 'workspace_not_allowed'
        | 'client_not_allowed';
      /** 許可リストに入れる値を確かめるため、許可済み WS の接続でだけ返す（公開識別子）。 */
      clientId?: string;
    };

/** カンマ区切りの許可リスト。前後の空白は除き、空の要素は捨てる（値の比較は完全一致）。 */
export const parseAllowList = (value: string | undefined): readonly string[] =>
  (value ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);

/**
 * 適用の経路。既定は書き込まない診断（`diagnostic`）。`live` を明示したときだけ既存の
 * 適用処理につなぐ（ST2 の G2 で、モデルから呼べずボタンからだけ呼べると確かめてから）。
 */
export const claudeEditorApplyMode = (
  env: Readonly<Record<string, string | undefined>>,
): ClaudeEditorApplyMode =>
  env.REPORTFLOW_CLAUDE_EDITOR_APPLY === 'live' ? 'live' : 'diagnostic';

export const decideClaudeEditorProfile = (
  input: ClaudeEditorProfileInput,
): ClaudeEditorProfileDecision => {
  const { env } = input;
  if (env.NODE_ENV !== 'staging')
    return { enabled: false, reason: 'not_staging' };
  if (env.REPORTFLOW_CLAUDE_EDITOR !== '1') {
    return { enabled: false, reason: 'flag_off' };
  }
  if (input.chatgptWidgetsEnabled) {
    return { enabled: false, reason: 'chatgpt_route' };
  }
  if (
    !input.upstreamAccepted ||
    input.accessToken === undefined ||
    input.workspaceId === undefined
  ) {
    return { enabled: false, reason: 'not_accepted' };
  }
  // ChatGPT 宛てのトークンは ChatGPT 経路で扱う（上の chatgptWidgetsEnabled と同じだが、
  // 呼び出し側の組み合わせ違いで混ざらないようにここでも落とす）
  if (isChatgptAccessToken(input.accessToken)) {
    return { enabled: false, reason: 'chatgpt_route' };
  }
  const workspaces = parseAllowList(env.REPORTFLOW_CLAUDE_EDITOR_WORKSPACE_IDS);
  if (!workspaces.includes(input.workspaceId)) {
    return { enabled: false, reason: 'workspace_not_allowed' };
  }
  const clientId = oauthClientIdFromAccessToken(input.accessToken);
  const clients = parseAllowList(env.REPORTFLOW_CLAUDE_EDITOR_CLIENT_IDS);
  if (clientId === null) {
    return { enabled: false, reason: 'client_not_allowed' };
  }
  if (!clients.includes(clientId)) {
    return { enabled: false, reason: 'client_not_allowed', clientId };
  }
  return {
    enabled: true,
    profile: { apply: claudeEditorApplyMode(env) },
    clientId,
  };
};
