import { createHash } from 'node:crypto';

/**
 * widget の `ui://` URI に HTML の中身のハッシュを入れる（PRJ-3-3211）。
 *
 * ChatGPT は widget のリソースを URI をキーに長くキャッシュするので、URI が同じままだと
 * HTML を直してデプロイしても古い widget が表示され続ける（2026-12-08 本番で、変更案の
 * 「N ページ目」の見出しがデプロイ後も出なかった）。OpenAI の文書も、HTML・JS・CSS を
 * 変えたら新しい URI で公開するよう求めている
 * （https://developers.openai.com/plugins/build/chatgpt-ui 「Treat the resource URI as a cache key」）。
 * 中身から URI を決めれば、直すたびに URI を手で変える必要が無く、変えていない版は同じ URI のまま。
 */
export const versionedWidgetUri = (name: string, html: string): string =>
  `ui://widget/${name}-${createHash('sha256').update(html).digest('hex').slice(0, 12)}.html`;
