// アクセストークン (JWT) の payload 読み出し。
//
// 署名は検証しない。トークンは Re:port Flow の認可サーバーが発行し、実際の
// 検証は上流 API 側で行われる。壊れたトークンは null に落とす。
//
// `workspace_id` は表示・計測に使う。`client_id` / `client_platform` は widget
// カタログの選択にだけ使うが、上流がその Bearer を受理したあとでなければ読まない
// （`widget-publication.ts`）。どちらの claim も、この関数が返した時点では
// 未検証なので、認可の判断には使わない。
//
// auth.ts と telemetry/workspace.ts の両方から使うため独立モジュールに置く
// （auth.ts に置くと telemetry → auth → telemetry の循環 import になる）。

export type JwtPayload = {
  workspace_id?: string;
  /** RFC 9068。発行側は authorization_code / refresh_token の access token に載せる。 */
  client_id?: string;
  /**
   * reposts-api が、登録済み redirect_uri がすべて ChatGPT のコネクタのコールバックの
   * クライアントにだけ載せる（PRJ-3-2950。reposts-api `oauth-client-platform.ts`）。
   * ChatGPT の既存プラグイン（DCR 登録）を client ID を変えずに識別するため。
   * CIMD の接続では、client_id が ChatGPT の文書の URL（固定・接続ごとの
   * どちらも）のときに載る（PRJ-3-3486）。
   */
  client_platform?: string;
  /**
   * RFC 7519 §4.1.4 の有効期限（UNIX 秒）。`workspace-role.ts` が、期限切れと
   * 分かっているトークンで上流へ問い合わせないために読む（PRJ-3-3360）。
   */
  exp?: number;
};

export const decodeJwtPayload = (jwt: string): JwtPayload | null => {
  try {
    const parts = jwt.split('.');
    if (parts.length < 2) return null;
    const json = Buffer.from(parts[1], 'base64url').toString('utf8');
    return JSON.parse(json) as JwtPayload;
  } catch {
    return null;
  }
};
