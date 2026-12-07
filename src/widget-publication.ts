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
 * ChatGPT になる。上流が受理する前（署名未検証）には読まない。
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
 * - `client_platform` が `chatgpt`（ChatGPT の既存プラグインの DCR 接続）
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
