/**
 * generate_pdf_sync の結果に付くウィジェット（PRJ-3-3210。ChatGPT App 経路だけ）。
 *
 * 結果の `_meta["reportflow/pdfFile"]`（`tools/pdf-file-embed.ts`）を読み、
 * - PDF の本体があり、ホストが `ui/download-file` に対応する（`hostCapabilities.downloadFile`）
 *   なら「PDF を保存」ボタンを出し、押したら埋め込みリソースとして保存を頼む
 * - 本体が無い（1MB 超・受け取れなかった）・壊れている・ホストが対応しない・保存を断られたときは、
 *   出力履歴を開くボタンに戻す（iPhone の ChatGPT アプリは `ui/download-file` に
 *   「Method not found」を返し、届いた base64 も途中が「…」に置き換わっていた）
 * 結果に `_meta` が無い（生成の失敗など）ときは何も出さない。
 * 文字色・背景色は明示する（ホストが暗色テーマのとき、既定の文字色が白になるため）。
 */
import { MCP_APP_BRIDGE_JS } from './mcp-app-bridge';
import { versionedWidgetUri } from './widget-uri';
import { PDF_FILE_META_KEY } from '../tools/pdf-file-embed';

export const PDF_SAVE_WIDGET_HTML = `<div id="rf-pdf" style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5;color:#111827;background:#ffffff;color-scheme:light;padding:8px;border-radius:8px"></div>
<script>
(function () {
${MCP_APP_BRIDGE_JS}
  var bridge = createMcpAppBridge(window, { name: 'reportflow-pdf-save', version: '1.0.0' }, 'rf-pdf');
  var META_KEY = ${JSON.stringify(PDF_FILE_META_KEY)};
  var state = { running: false, message: '', showLink: false };
  var lastBlob = null;
  function api() { return window.openai || {}; }
  function fileData() {
    var a = api();
    var metas = [a.toolResponseMetadata, bridge.toolResponseMetadata];
    for (var i = 0; i < metas.length; i++) {
      var m = metas[i];
      if (m && typeof m === 'object') {
        var inner = m._meta && typeof m._meta === 'object' ? m._meta : m;
        var v = inner[META_KEY];
        if (v && typeof v === 'object' && typeof v.name === 'string') return v;
      }
    }
    return null;
  }
  // 届いた base64 が壊れていないか（iPhone では途中が「…」に置き換わっていた）。
  // 文字種・長さ・元の大きさとの一致だけを見る。中身は表示しない。blob ごとに 1 回だけ調べる
  var blobCheck = { blob: null, ok: false };
  function blobUsable(f) {
    if (!f || typeof f.blob !== 'string' || typeof f.size !== 'number') return false;
    if (blobCheck.blob === f.blob) return blobCheck.ok;
    var b = f.blob;
    var ok = b.length > 0 && b.length % 4 === 0 && /^[A-Za-z0-9+\\/]*={0,2}$/.test(b) &&
      b.length === 4 * Math.ceil(f.size / 3);
    blobCheck = { blob: b, ok: ok };
    return ok;
  }
  function canDownload() {
    return !!(bridge.hostCapabilities && bridge.hostCapabilities.downloadFile);
  }
  function safeUrl(u) {
    return typeof u === 'string' && /^https:\\/\\/[^\\s]+$/.test(u) ? u : null;
  }
  function el(tag, text, css) {
    var e = document.createElement(tag);
    if (text != null) e.textContent = text;
    if (css) e.style.cssText = css;
    return e;
  }
  function button(label, onClick, primary, disabled) {
    var b = el('button', label, 'display:inline-block;margin:4px 8px 4px 0;padding:8px 14px;border-radius:8px;font:inherit;cursor:pointer;' +
      (primary ? 'background:#111827;color:#ffffff;border:1px solid #111827' : 'background:#ffffff;color:#111827;border:1px solid #d1d5db'));
    b.type = 'button';
    b.disabled = !!disabled;
    b.addEventListener('click', onClick);
    return b;
  }
  function sizeLabel(n) {
    if (typeof n !== 'number' || n <= 0) return '';
    return n >= 1024 * 1024 ? (n / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB';
  }
  function openHistory(href) {
    function openInBrowser() {
      var opened = window.open(href, '_blank');
      if (opened) {
        try { opened.opener = null; } catch (e) { /* 別オリジンで書けなくても開けている */ }
      } else {
        state.message = '開けませんでした。次の URL を開いてください: ' + href;
        render();
      }
    }
    var a = api();
    if (typeof a.openExternal === 'function') {
      Promise.resolve(a.openExternal({ href: href })).then(function (r) {
        if (r && r.isError) openInBrowser();
      }, function (e) {
        if (e && e.timeout) {
          state.message = '開いたかを確かめられませんでした。開いていなければ次の URL を開いてください: ' + href;
          render();
          return;
        }
        openInBrowser();
      });
      return;
    }
    if (bridge.initialized) {
      bridge.openLink(href).then(function (r) {
        if (r && r.isError) openInBrowser();
      }, function (e) {
        if (e && e.timeout) {
          state.message = '開いたかを確かめられませんでした。開いていなければ次の URL を開いてください: ' + href;
          render();
          return;
        }
        openInBrowser();
      });
      return;
    }
    openInBrowser();
  }
  function save(f) {
    if (state.running) return;
    state.running = true;
    state.message = '';
    render();
    var p;
    try {
      p = Promise.resolve(bridge.downloadFile([{ type: 'resource', resource: {
        uri: 'file:///' + encodeURIComponent(f.name), mimeType: f.mimeType, blob: f.blob } }]));
    } catch (e) { p = Promise.reject(e); }
    p.then(function (r) {
      if (r && typeof r === 'object' && r.isError === true) {
        state.message = 'この画面では PDF を保存できませんでした。出力履歴から開いてください。';
        state.showLink = true;
      } else {
        state.message = '';
      }
    }, function (e) {
      state.message = e && e.timeout
        ? '保存できたかを確かめられませんでした。保存されていなければ出力履歴から開いてください。'
        : 'この画面では PDF を保存できませんでした。出力履歴から開いてください。';
      state.showLink = true;
    }).then(function () {
      state.running = false;
      try { render(); } catch (e) { /* 描画の失敗で止めない */ }
    });
  }
  function render() {
    var root = document.getElementById('rf-pdf');
    if (!root) return;
    var f = fileData();
    // 新しい結果が届いたら、前の結果の失敗の表示を持ち越さない
    var blob = f && typeof f.blob === 'string' ? f.blob : null;
    if (blob !== lastBlob) {
      lastBlob = blob;
      state.message = '';
      state.showLink = false;
    }
    root.innerHTML = '';
    if (!f) return;
    root.appendChild(el('div', f.name + (sizeLabel(f.size) ? '（' + sizeLabel(f.size) + '）' : ''), 'font-weight:600;word-break:break-all'));
    var bar = el('div', null, 'margin-top:6px');
    var href = safeUrl(f.fileUrl);
    var downloadable = blobUsable(f) && canDownload();
    if (downloadable) {
      bar.appendChild(button(state.running ? '保存しています…' : 'PDF を保存', function () { save(f); }, true, state.running));
    }
    if (href && (!downloadable || state.showLink)) {
      bar.appendChild(button('出力履歴を開く', function () { openHistory(href); }, !downloadable));
    }
    root.appendChild(bar);
    // 本体が無いときは理由（omitted）で文言を分ける。大きさのせいと言うのは上限超過のときだけ
    if (!blob) {
      root.appendChild(el('div', f.omitted === 'too_large'
        ? 'PDF が大きいため、ここからは保存できません。出力履歴から開いてください。'
        : 'ここからは保存できません。出力履歴から開いてください。', 'margin-top:4px;color:#4b5563;font-size:12px'));
    }
    if (state.message) root.appendChild(el('div', state.message, 'margin-top:4px;color:#92400e;font-size:12px;word-break:break-all'));
  }
  render();
  window.addEventListener('openai:set_globals', render);
  bridge.subscribe(render);
})();
</script>`;

/** 中身が変わると変わる URI（ChatGPT の widget キャッシュを更新させるため。widget-uri.ts） */
export const PDF_SAVE_WIDGET_URI = versionedWidgetUri(
  'pdf-save',
  PDF_SAVE_WIDGET_HTML,
);
