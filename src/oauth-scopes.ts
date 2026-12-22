import { SUPPORTED_SCOPES } from './config.js';
import { requiredCapabilityForTool } from './workspace-permission.js';

/**
 * OAuth scope を MCP クライアントへ伝える口と、足りない scope の補い方 (PRJ-3-2694)。
 *
 * ChatGPT は authorize で `openid profile` だけを要求した（2026-11-08 stg の
 * reposts-api ログで実測）。OpenAI Apps SDK の仕様では、ChatGPT はメタデータの
 * OIDC scope（openid / profile 等）を既定で要求し、それ以外の scope は各ツールの
 * `securitySchemes` を見て要求する。ツールに `securitySchemes` が無いと
 * `pdf:generate` が付かず、content-service の ApplicationGuard が
 * `JWT missing pdf:generate scope` で 401 を返し、どのツールも使えない。
 * Claude は `scopes_supported` を全部要求するので、この問題は起きていなかった。
 *
 * 直すのは次の 3 か所:
 *   1. ツール定義の `_meta.securitySchemes`（{@link withToolSecuritySchemes}）
 *   2. 401 の `WWW-Authenticate` の `scope=`（{@link SCOPE_CHALLENGE_PARAM}）
 *   3. `/register`（DCR）と `/authorize` を上流へ中継するときに足りない scope を
 *      補う（{@link completeRegistrationScope} / {@link completeAuthorizeScope}）
 *
 * 1 と 2 はクライアントに正しい scope を要求させるための宣言で、どう使うかは
 * クライアント次第になる。3 だけがクライアントに依らず結果を決める。
 *
 * **3 は `/register` と `/authorize` の両方に要る。** reposts-api は authorize の
 * 要求 scope を、DCR 登録時に決めたクライアントの `allowed_scopes` と照合し、
 * 上限外を `scope_not_allowed`（400）にする（`oauth.service.ts` の
 * `validateAuthorizeParams`）。DCR で scope を省く・`openid profile` だけを送ると
 * `allowed_scopes` は `openid profile` になる（`anonymousClientAllowedScopes`）。
 * authorize だけ補うと、そうして登録されたクライアントは認可そのものが 400 になる。
 *
 * CIMD のクライアント（PRJ-3-3487）は `/register` を通らず、`allowed_scopes` は文書の
 * `scope` から決まる。`scope` を書かない文書（Claude・ChatGPT）では、reposts-api が
 * SUPPORTED_SCOPES と同じ 4 つを上限にする（PRJ-3-3486 の `cimdClientAllowedScopes`）ので、
 * authorize の補完は上限に収まる。
 *
 * **authorize で補うのは、要求が OIDC の scope（`openid` / `profile`）だけか、
 * 省略・空のときだけ。** MCP サーバーはクライアントの `allowed_scopes` を知らない。
 * ツール用の scope を 1 つでも持つ要求は、その scope で使えるツールが今動いている:
 *   - `pdf:generate`: content-service `/v1/file/*`（ApplicationGuard）を使うツール
 *   - `designs:write`: `copy_gallery_template` とデザイン編集の 4 ツール（白紙作成を含む）
 *     （`config.ts` / `design-ops-client.ts`）
 * そこへ別の scope を足すと上限外になり、動いていたクライアントが認可ごと 400 に
 * なる。OIDC の scope だけの要求は、今もどのツールも動かない token にしかならない
 * ので、補っても失うものが無い。
 */

/** ツールが要求する OAuth scope。全ツールで同じ集合を宣言する（理由は下）。 */
const TOOL_SCOPES: readonly string[] = [...SUPPORTED_SCOPES];

/**
 * Apps SDK の tool descriptor に載せる security scheme。
 * `oauth2` は token が要る、を表す。
 *
 * `noauth`（未認証でも呼べる）は宣言しない (PRJ-3-3341)。HTTP は `tools/call` を
 * 丸ごと認証で保護しており（http-server.ts の `PROTECTED_METHODS`）、未認証の
 * 実行は公開ギャラリーのツールでも 401 になる。宣言を実際の動作に合わせる。
 */
export type ToolSecurityScheme = { type: 'oauth2'; scopes: string[] };

/**
 * ツールの `securitySchemes`。
 *
 * **ツールごとに必要な最小の scope ではなく、全ツールで `SUPPORTED_SCOPES` を
 * 宣言する。** `SUPPORTED_SCOPES` は既に必要な 4 つまで絞ってあり（config.ts）、
 * ワークスペースを解決する reposts-api の呼び出しは openid / profile を、
 * ほぼ全てのツールが呼ぶ content-service は pdf:generate を使う。ツールごとに
 * 分けると、最初に連携したツールの scope しか持たない token ができ、別のツールを
 * 呼ぶたびに再認可が要る。
 *
 * 公開ギャラリーのツール（capability `public`）も `oauth2` だけを宣言する
 * (PRJ-3-3341)。以前は `noauth` を先に置いていたが、HTTP では未認証の
 * `tools/call` が 401 になるため、宣言と動作が食い違っていた。capability
 * `public` は「連携済みならワークスペースのロールを問わず使える」の意味で残る。
 * 宣言は HTTP だけに付ける（server.ts）ので、stdio の動作は変わらない。
 */
export const securitySchemesForTool = (name: string): ToolSecurityScheme[] => {
  // 表に無いツール名はここで throw させる（宣言漏れのまま出荷しない）。
  requiredCapabilityForTool(name);
  return [{ type: 'oauth2', scopes: [...TOOL_SCOPES] }];
};

/**
 * `registerTool` の config に `_meta.securitySchemes` を足す。既存の `_meta`
 * （widget の outputTemplate・Slack の supportsBlockKit 等）は残す。
 *
 * 置き場所は `_meta`。Apps SDK の参照には tool descriptor 直下の
 * `securitySchemes` もあるが、MCP SDK の `registerTool` の config は直下の
 * 未知のキーを受け付けない（型が `_meta` までしか持たない）。
 * `_meta["securitySchemes"]` は Apps SDK の参照で「`_meta` だけを読む
 * クライアント向けの写し」として定義されている。
 */
export const withToolSecuritySchemes = <
  C extends { _meta?: Record<string, unknown> },
>(
  name: string,
  config: C,
): C & { _meta: Record<string, unknown> } => ({
  ...config,
  _meta: { ...config._meta, securitySchemes: securitySchemesForTool(name) },
});

/**
 * `WWW-Authenticate` に載せる `scope` パラメータ（RFC 6750 §3）。
 * MCP の認可仕様は、クライアントが要求する scope をまずここから選ぶとしている。
 */
export const SCOPE_CHALLENGE_PARAM = `scope="${TOOL_SCOPES.join(' ')}"`;

/**
 * `scope`（空白区切り）に、足りない `SUPPORTED_SCOPES` を補う。
 *
 * - 要求された scope の並びをそのまま残し、足りないものを `SUPPORTED_SCOPES` の
 *   順で後ろに足す。`SUPPORTED_SCOPES` に無い scope も消さない（受け付けるかは
 *   上流が決める）。
 * - `scope` が無い（`undefined`）ときも `SUPPORTED_SCOPES` 全部にする。上流は
 *   省略を `openid profile` と読む（authorize の要求・DCR の上限のどちらも）ので、
 *   省略のまま渡すと同じくツールが使えない token になる。
 *
 * RFC 6749 §3.3 は、認可サーバーが要求と違う scope で発行することを認めている
 * （発行した scope は token 応答の `scope` で返る）。補うのは、この MCP の
 * ツールがどれも動かない token（`pdf:generate` の無い token）を作らせないため。
 * 利用者は上流の同意画面で、補った後の scope を見て同意する。
 */
export const completeRequestedScope = (
  requested: string | undefined,
): string => {
  const scopes = (requested ?? '').split(' ').filter((s) => s !== '');
  for (const scope of TOOL_SCOPES) {
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  return scopes.join(' ');
};

/** 識別だけに使う scope。これだけの token ではどのツールも動かない。 */
const IDENTITY_ONLY_SCOPES: ReadonlySet<string> = new Set([
  'openid',
  'profile',
]);

/**
 * `/authorize` の `scope` を補う。要求が {@link IDENTITY_ONLY_SCOPES} だけか、
 * 省略・空のときだけ {@link completeRequestedScope} で足りない scope を全部足す。
 * それ以外の scope を 1 つでも含む要求はそのまま返す（並びも変えない）。
 * `email` のように SUPPORTED_SCOPES に無い scope を含む要求も変えない
 * （そのクライアントが何を前提にしているか、ここでは分からないため）。
 * 理由はファイル冒頭の説明を参照。
 */
export const completeAuthorizeScope = (
  requested: string | undefined,
): string | undefined => {
  const scopes = (requested ?? '').split(' ').filter((s) => s !== '');
  if (scopes.some((s) => !IDENTITY_ONLY_SCOPES.has(s))) return requested;
  return completeRequestedScope(requested);
};

/**
 * DCR（RFC 7591）の登録リクエスト本文の `scope` を {@link completeRequestedScope}
 * で補う。登録は上限（`allowed_scopes`）を決めるだけで、既存のクライアントには
 * 影響しないので、authorize と違って常に全部を補う。
 *
 * `scope` が文字列でも省略でもない（数値・配列など）ときは本文を変えない。
 * 形の誤りは上流が 400 で返すので、ここで別の値に直して通さない。
 * 本文がオブジェクトでないときもそのまま返す（同じ理由）。
 */
export const completeRegistrationScope = (body: unknown): unknown => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }
  const record = body as Record<string, unknown>;
  const scope = record['scope'];
  if (scope !== undefined && typeof scope !== 'string') return body;
  return { ...record, scope: completeRequestedScope(scope) };
};
