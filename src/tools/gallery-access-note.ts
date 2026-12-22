/**
 * 公開ギャラリーのツール（search_gallery_templates / get_gallery_template）の
 * 説明に入れる「認証の要否」の一文 (PRJ-3-3341)。
 *
 * - stdio: 公開ギャラリー API を Authorization なしで呼ぶので、`authenticate` 前でも使える。
 * - HTTP: `tools/call` を丸ごと認証で保護している（http-server.ts の
 *   `PROTECTED_METHODS`）ので、未認証の実行は 401 になる。連携済みなら
 *   ワークスペースのロールを問わず使える（capability `public`）。
 *
 * 説明と `_meta.securitySchemes`（HTTP だけ。oauth-scopes.ts）を同じ動作に揃える。
 */
export const GALLERY_ACCESS_NOTE_STDIO = '認証不要';
export const GALLERY_ACCESS_NOTE_HTTP =
  'Re:port Flow との連携が必要。連携済みならワークスペースの権限の種類を問わず使えます';

/** 接続の種類に合う説明を返す。 */
export const galleryToolDescription = (
  tool: { description: string; httpDescription: string },
  mode: 'stdio' | 'http',
): string => (mode === 'http' ? tool.httpDescription : tool.description);
