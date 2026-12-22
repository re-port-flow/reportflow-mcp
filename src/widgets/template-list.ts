/**
 * ChatGPT Apps SDK widget: search ツールの結果（テンプレート一覧）を
 * ChatGPT 上でクリック可能なカード UI として inline 表示する。
 *
 * Apps SDK の仕組み:
 * - サーバーは `ui://...` URI / mimeType `text/html;profile=mcp-app` のリソース
 *   としてこの HTML を公開する。現行の ChatGPT / MCP Apps ランタイムは、この MIME
 *   のリソースに対してのみ App UI ブリッジ (window.openai 注入) を有効化する。
 *   （旧 examples で使われていた `text/html+skybridge` は現行ランタイムでは
 *    ブリッジが有効にならず toolOutput を受け取れない。）
 * - search ツールの `_meta["openai/outputTemplate"]` がこの URI を参照すると、
 *   ChatGPT は tools/call 後にリソースを読み取り iframe 内でレンダリングする。
 * - widget の JS は `window.openai.toolOutput`（= ツールの structuredContent）を
 *   読んで描画する。structuredContent は search.ts が既に返している
 *   `{ results: [{ id, title, url }] }`。
 *
 * MCP Apps の初期化（`ui/initialize`）とツール結果の受け取りは `mcp-app-bridge.ts` の
 * ブリッジが行う（PRJ-3-2694）。`window.openai` があればそちらの値を優先する。
 *
 * 依存を持たないバニラ JS の単一 HTML。ホスティングは別 CDN を使わず、
 * リソース本文としてそのまま配信する（初期疎通段階のため）。
 */
import { MCP_APP_BRIDGE_JS } from './mcp-app-bridge';
import { versionedWidgetUri } from './widget-uri';

export const WIDGET_MIME_TYPE = 'text/html;profile=mcp-app';

export const TEMPLATE_LIST_WIDGET_HTML = `<div id="reportflow-templates" style="font-family:system-ui,-apple-system,sans-serif"></div>
<script>
(function () {
${MCP_APP_BRIDGE_JS}
  var bridge = createMcpAppBridge(window, { name: 'reportflow-template-list', version: '1.0.0' }, 'reportflow-templates');
  // http(s) 以外のスキーム (javascript: 等) を弾いて DOM-based XSS を防ぐ。
  function safeUrl(u) {
    if (typeof u !== 'string') return '#';
    return /^https?:\\/\\//i.test(u) ? u : '#';
  }
  function viewOf(meta) {
    if (!meta || typeof meta !== 'object') return null;
    var m = meta._meta && typeof meta._meta === 'object' ? meta._meta : meta;
    var v = m['reportflow/view'];
    return v && typeof v === 'object' ? v : null;
  }
  function render() {
    var api = window.openai || {};
    // structuredContent（toolOutput）が届かず _meta だけが届くことがある（PRJ-3-2707）。
    // そのときはサーバーが _meta に重ねた同じ内容を使う
    var data = (api.toolOutput != null ? api.toolOutput : bridge.toolOutput) ||
      viewOf(api.toolResponseMetadata) || viewOf(bridge.toolResponseMetadata) || {};
    var results = data && Array.isArray(data.results) ? data.results : [];
    var root = document.getElementById('reportflow-templates');
    if (!root) return;
    root.innerHTML = '';
    if (!results.length) {
      root.textContent = '該当するテンプレートが見つかりませんでした。';
      // ツール結果そのものが届いていないときだけ診断を出す（PRJ-3-2707）
      if (api.toolOutput == null && bridge.toolOutput == null &&
        !viewOf(api.toolResponseMetadata) && !viewOf(bridge.toolResponseMetadata)) {
        var diagEl = document.createElement('div');
        diagEl.textContent = '診断: ' + bridge.diagnostics() + ' / window.openai=' + (window.openai ? 'あり' : 'なし');
        diagEl.style.cssText = 'margin-top:6px;font-size:11px;color:#9ca3af;word-break:break-all';
        root.appendChild(diagEl);
      }
      return;
    }
    results.forEach(function (r) {
      var card = document.createElement('a');
      card.href = safeUrl(r && r.url);
      card.target = '_blank';
      card.rel = 'noopener noreferrer';
      card.style.cssText =
        'display:block;padding:12px 14px;margin:8px 0;border:1px solid #e5e7eb;border-radius:10px;text-decoration:none;color:inherit';
      var title = document.createElement('div');
      title.textContent = (r && r.title) || (r && r.id) || '(無題テンプレート)';
      title.style.cssText = 'font-weight:600;margin-bottom:4px';
      var id = document.createElement('div');
      id.textContent = 'ID: ' + ((r && r.id) || '');
      id.style.cssText = 'font-size:12px;color:#6b7280';
      card.appendChild(title);
      card.appendChild(id);
      root.appendChild(card);
    });
  }
  render();
  // Apps SDK はツール出力更新時に openai:set_globals を発火する。
  window.addEventListener('openai:set_globals', render);
  // MCP Apps はツール結果を ui/notifications/tool-result で届ける
  bridge.subscribe(render);
})();
</script>`;

/** 中身が変わると変わる URI（ChatGPT の widget キャッシュを更新させるため。widget-uri.ts） */
export const TEMPLATE_LIST_WIDGET_URI = versionedWidgetUri(
  'template-list',
  TEMPLATE_LIST_WIDGET_HTML,
);
