/**
 * PDF ダウンロード形式の検証用ウィジェット（PRJ-3-3210。staging 専用）。
 *
 * `pdf_download_probe` の結果（`_meta["reportflow/pdfDownloadProbe"]` の固定ダミー PDF）を受け取り、
 * ウィジェットからできる保存の手段をボタンで 1 つずつ試す。
 * - ホストが申告した機能（`ui/initialize` の `hostCapabilities`）と `window.openai` のキーを表示
 * - `ui/download-file`（埋め込みリソース blob / resource_link）
 * - `window.openai.uploadFile` → `getFileDownloadUrl`
 * - 比較用に `<a download>`（iframe の sandbox で止められるはず）
 * 各結果は画面に出し（新しい順・ボタンより上）、`pdf_download_probe_report` でサーバーのログにも残す（種別と短い文言だけ）。
 * 文字色・背景色は明示する（ホストが暗色テーマのとき、既定の文字色が白になり白いボタンの文字が読めなかった）。
 */
import { MCP_APP_BRIDGE_JS } from './mcp-app-bridge';
import { versionedWidgetUri } from './widget-uri';
import {
  buildProbePdf,
  PDF_DOWNLOAD_PROBE_MAX_PADDING_KB,
} from '../tools/pdf-download-probe';

export const PDF_DOWNLOAD_PROBE_WIDGET_HTML = `<div id="rf-probe" style="font-family:system-ui,-apple-system,sans-serif;font-size:13px;line-height:1.5;color:#111827;background:#ffffff;color-scheme:light;padding:8px;border-radius:8px"></div>
<script>
(function () {
${MCP_APP_BRIDGE_JS}
  var bridge = createMcpAppBridge(window, { name: 'reportflow-pdf-download-probe', version: '0.1.0' }, 'rf-probe');
  var results = [];
  // 実行中のボタン。render() はボタンを作り直すので、DOM ではなくここで持つ
  var running = {};
  function api() { return window.openai || {}; }
  function probeData() {
    var a = api();
    var metas = [a.toolResponseMetadata, bridge.toolResponseMetadata];
    for (var i = 0; i < metas.length; i++) {
      var m = metas[i];
      if (m && typeof m === 'object') {
        var inner = m._meta && typeof m._meta === 'object' ? m._meta : m;
        var v = inner['reportflow/pdfDownloadProbe'];
        if (v && typeof v === 'object' && Array.isArray(v.files)) return v;
      }
    }
    return null;
  }
  function short(e) {
    if (!e) return '';
    var msg = e && e.message ? e.message : String(e);
    // 改行と字下げを 1 つの空白にまとめる（ホストが整形した JSON のエラー文を返したとき、
    // record の 280 文字の上限で末尾の文言が切れないように）
    return fit(String(msg).replace(/\\s+/g, ' '), 280);
  }
  // max 文字に収める。超えたら頭と末尾を残して間を「…」で詰める（エラー文は末尾に
  // "message" が来ることが多く、頭から切ると一番見たい文言が消えるため）
  function fit(text, max) {
    var s = String(text);
    if (s.length <= max) return s;
    var tail = Math.floor((max - 1) / 2);
    return s.slice(0, max - 1 - tail) + '…' + s.slice(s.length - tail);
  }
  // 検査結果（pre）を前に付けても record の 280 文字に収まるよう、本文の側を詰める
  function withPre(pre, text) {
    return pre + fit(text, 280 - pre.length);
  }
  function hostCapKeys() {
    return bridge.hostCapabilities ? Object.keys(bridge.hostCapabilities).slice(0, 40) : [];
  }
  function openaiKeys() {
    return window.openai ? Object.keys(window.openai).slice(0, 60) : [];
  }
  function hostInfoLabel() {
    var h = bridge.hostInfo;
    return h ? String((h.name || '') + ' ' + (h.version || '')).slice(0, 120) : '';
  }
  function report() {
    var args = {
      results: results.slice(-20),
      hostCapabilities: hostCapKeys(),
      openaiKeys: openaiKeys(),
      hostInfo: hostInfoLabel()
    };
    // 記録の失敗（同期の例外を含む）は画面の結果と実行中の状態に影響させない
    try {
      var a = api();
      var p = typeof a.callTool === 'function'
        ? a.callTool('pdf_download_probe_report', args)
        : bridge.callTool('pdf_download_probe_report', args);
      return Promise.resolve(p).catch(function () {});
    } catch (e) {
      return Promise.resolve();
    }
  }
  function record(method, outcome, detail) {
    results.push({ method: method, outcome: outcome, detail: detail ? String(detail).slice(0, 280) : undefined });
    render();
    report();
  }
  function b64ToBytes(b64) {
    var bin = atob(b64);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return bytes;
  }
  // ツールの結果（CallToolResult）なら isError と本文の先頭を、それ以外の object ならキー名を返す。
  // ui/download-file は失敗を reject ではなく isError: true の結果で返すことがあるため
  function describeResult(r) {
    if (!r || typeof r !== 'object') return r;
    var parts = ['result keys=' + Object.keys(r).join(',')];
    if ('isError' in r) parts.push('isError=' + String(r.isError));
    if (Array.isArray(r.content)) {
      var texts = r.content
        .filter(function (c) { return c && c.type === 'text' && typeof c.text === 'string'; })
        .map(function (c) { return c.text; });
      if (texts.length) parts.push('text=' + texts.join(' / ').slice(0, 200));
    }
    return parts.join(' ');
  }
  // 長さの増減・文字種も観測する。atob=ng だけで切り詰めやサイズ上限と断定しない。
  // 内容そのものは出さず、最初の不正文字の位置とコードポイント・空白数だけ記録する。
  // 検査は blob ごとに覚え、render のたびに数 MB を読み直さない。
  var atobCache = [];
  function atobOk(b64) {
    for (var i = 0; i < atobCache.length; i++) {
      if (atobCache[i].b64 === b64) return atobCache[i].ok;
    }
    var ok;
    try { atob(b64); ok = 'ok'; } catch (e) { ok = 'ng'; }
    var whitespace = 0, invalid = 'none';
    for (var j = 0; j < b64.length; j++) {
      var c = b64.charCodeAt(j);
      if (c === 9 || c === 10 || c === 12 || c === 13 || c === 32) { whitespace++; continue; }
      if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 43 || c === 47 || c === 61) continue;
      if (invalid === 'none') invalid = j + ':U+' + b64.codePointAt(j).toString(16).toUpperCase();
    }
    ok += ' mod4=' + (b64.length % 4) + ' ws=' + whitespace + ' invalid=' + invalid;
    atobCache.push({ b64: b64, ok: ok });
    // ファイルは 2 つなので、直近の 2 つだけ持つ
    if (atobCache.length > 2) atobCache.shift();
    return ok;
  }
  function blobCheck(f) {
    if (!f || typeof f.blob !== 'string') return 'blob なし';
    var expected = typeof f.size === 'number' ? 4 * Math.ceil(f.size / 3) : '?';
    return 'blob len=' + f.blob.length + '/期待' + expected + ' atob=' + atobOk(f.blob);
  }
  // 小さな固定 PDF の trailer と startxref の間にコメントを足す。
  // オブジェクト・xref の位置と startxref の数値をすべて保持し、桁数補正を不要にする。
  // PDF 本体は _meta を通さず、受信した size と同じ大きさにする。
  // 数字は未信頼なので検査し、最大でも既存 probe の上限程度に収める。
  var controlSeed = ${JSON.stringify(buildProbePdf('widget-local-control').toString('latin1'))};
  function localControlFile(f) {
    var target = f && f.size;
    if (!Number.isSafeInteger(target) || target < controlSeed.length || target > ${PDF_DOWNLOAD_PROBE_MAX_PADDING_KB * 1024 + 4096}) throw new Error('比較用 size が範囲外');
    var split = controlSeed.indexOf('startxref\\n');
    var prefix = controlSeed.slice(0, split), suffix = controlSeed.slice(split);
    var count = target - controlSeed.length;
    var chunks = [], x = 0x2545f491;
    // 1 行 100 文字までの疑似乱数コメント。単純な繰り返しにして圧縮で縮めない。
    for (var offset = 0; offset < count;) {
      var n = Math.min(100, count - offset), line = '%';
      for (var k = 1; k < n - 1; k++) {
        x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
        line += String.fromCharCode(0x21 + ((x >>> 0) % 94));
      }
      if (n === 1) line = '\\n'; else line += '\\n';
      chunks.push(line); offset += n;
    }
    var pdf = prefix + chunks.join('') + suffix;
    if (pdf.length !== target) throw new Error('比較用 PDF のサイズ不一致');
    return { name: 'reportflow-local-control.pdf', mimeType: 'application/pdf', size: pdf.length, blob: btoa(pdf) };
  }
  function file(index) {
    var d = probeData();
    return d && d.files[index] ? d.files[index] : null;
  }
  var actions = [
    { id: 'dl-embedded-ascii', needsBlob: true, checkBlob: 0, label: 'ui/download-file（埋め込み blob・英数字名）', run: function () {
      var f = file(0);
      return bridge.downloadFile([{ type: 'resource', resource: {
        uri: 'file:///' + encodeURIComponent(f.name), mimeType: f.mimeType, blob: f.blob } }]);
    } },
    { id: 'dl-embedded-ja', needsBlob: true, checkBlob: 1, label: 'ui/download-file（埋め込み blob・日本語名）', run: function () {
      var f = file(1);
      return bridge.downloadFile([{ type: 'resource', resource: {
        uri: 'file:///' + encodeURIComponent(f.name), mimeType: f.mimeType, blob: f.blob } }]);
    } },
    { id: 'dl-local-control', localControl: true, label: 'ui/download-file（ウィジェット内生成・同サイズ）', run: function (f) {
      return bridge.downloadFile([{ type: 'resource', resource: {
        uri: 'file:///' + f.name, mimeType: f.mimeType, blob: f.blob } }]);
    } },
    { id: 'dl-link', label: 'ui/download-file（resource_link・https）', run: function () {
      var f = file(0);
      return bridge.downloadFile([{ type: 'resource_link', uri: f.url, name: f.linkName, mimeType: f.mimeType }]);
    } },
    { id: 'dl-link-ja', label: 'ui/download-file（resource_link・https・日本語名）', run: function () {
      var f = file(1);
      return bridge.downloadFile([{ type: 'resource_link', uri: f.url, name: f.linkName, mimeType: f.mimeType }]);
    } },
    { id: 'upload-file', needsBlob: true, label: 'window.openai.uploadFile → getFileDownloadUrl', run: function () {
      var a = api();
      if (typeof a.uploadFile !== 'function') return Promise.reject(new Error('window.openai.uploadFile なし'));
      var f = file(1);
      var blob = new Blob([b64ToBytes(f.blob)], { type: f.mimeType });
      var fileObj = typeof File === 'function' ? new File([blob], f.name, { type: f.mimeType }) : blob;
      return Promise.resolve(a.uploadFile(fileObj, { library: true })).then(function (r) {
        var fileId = r && (r.fileId || r.id);
        if (!fileId || typeof a.getFileDownloadUrl !== 'function') {
          return 'upload ok keys=' + (r && typeof r === 'object' ? Object.keys(r).join(',') : typeof r) +
            ' getFileDownloadUrl=' + (typeof a.getFileDownloadUrl);
        }
        return Promise.resolve(a.getFileDownloadUrl({ fileId: fileId })).then(function (u) {
          // URL の値は記録しない（キー名だけ）
          return 'upload ok / downloadUrl keys=' + (u && typeof u === 'object' ? Object.keys(u).join(',') : typeof u);
        });
      });
    } },
    { id: 'anchor-download', needsBlob: true, label: '比較用: <a download>（sandbox で止まる想定）', run: function () {
      var f = file(0);
      var url = URL.createObjectURL(new Blob([b64ToBytes(f.blob)], { type: f.mimeType }));
      var a = document.createElement('a');
      a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
      // 押すたびに Blob が残らないよう手放す。ブラウザがダウンロードを始めるのは非同期なので、
      // すぐに手放すと保存前に URL が無効になり、sandbox で止まったのと見分けられなくなる。十分待ってから手放す
      setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
      return Promise.resolve('click dispatched（保存されたかは画面で確認）');
    } }
  ];
  function runAction(action, button) {
    var d = probeData();
    if (!d) { record(action.id, 'no-data', 'ツール結果がまだ届いていない'); return; }
    if (d.error) { record(action.id, 'no-data', 'ツールの呼び出しが断られた（' + d.error + '）。ボタン用の PDF は無い'); return; }
    if (!d.files.length) { record(action.id, 'no-data', 'この variant（' + d.variant + '）はファイルの情報を載せていない'); return; }
    // PDF 本体（blob）を使うボタンは、本体を載せる variant（all / widget_only）だけで動く。
    // resource_link のボタンは url だけで動くので、どの variant でも試せる
    if (action.needsBlob && !d.files[0].blob) { record(action.id, 'no-data', 'この variant（' + d.variant + '）は PDF 本体を載せていない。all か widget_only で呼び直す'); return; }
    if (running[action.id]) return;
    running[action.id] = true;
    button.disabled = true;
    // 埋め込み blob のボタンは、結果の前に受け取った blob の検査を付ける（blobCheck の説明）
    var pre = typeof action.checkBlob === 'number' ? blobCheck(file(action.checkBlob)) + ' / ' : '';
    var p;
    try {
      var control = action.localControl ? localControlFile(file(0)) : null;
      if (control) pre = 'local size=' + control.size + ' ' + blobCheck(control) + ' / ';
      p = Promise.resolve(action.run(control));
    } catch (e) { p = Promise.reject(e); }
    p.then(function (r) {
      record(action.id, r && typeof r === 'object' && r.isError === true ? 'resolved-isError' : 'resolved', withPre(pre, r == null ? '' : describeResult(r)));
    }, function (e) {
      record(action.id, e && e.timeout ? 'timeout' : 'rejected', withPre(pre, short(e)));
    }).then(release, release);
    // 結果の記録・描画が失敗しても、実行中の状態は必ず解除する（finally 相当）
    function release() {
      running[action.id] = false;
      try { render(); } catch (e) { /* 描画の失敗で止めない */ }
    }
  }
  function render() {
    var root = document.getElementById('rf-probe');
    if (!root) return;
    root.innerHTML = '';
    var h = document.createElement('div');
    h.textContent = 'PDF ダウンロード形式の検証（ダミー PDF・staging 専用）';
    h.style.cssText = 'font-weight:600;margin-bottom:6px';
    root.appendChild(h);
    var d = probeData();
    var info = document.createElement('pre');
    info.style.cssText = 'white-space:pre-wrap;background:#f3f4f6;color:#111827;padding:8px;border-radius:6px;font-size:11px;margin:0 0 8px';
    info.textContent = [
      'init: ' + bridge.diagnostics(),
      'hostInfo: ' + (hostInfoLabel() || '(なし)'),
      'hostCapabilities: ' + (hostCapKeys().join(', ') || '(なし)'),
      'downloadFile 宣言: ' + (bridge.hostCapabilities && bridge.hostCapabilities.downloadFile ? 'あり' : 'なし'),
      'window.openai: ' + (openaiKeys().join(', ') || '(なし)'),
      'probe data: ' + (d ? 'あり variant=' + d.variant + (d.files && d.files.length ? ' / ' + d.files.map(blobCheck).join(' / ') : '') : 'なし'),
      'client(server側): ' + (d && d.request ? JSON.stringify(d.request) : '(不明)')
    ].join('\\n');
    root.appendChild(info);
    if (results.length) {
      // 新しい順に、ボタンより上に出す（下に積むと、ウィジェットの高さで切れて読めなかった）
      var out = document.createElement('pre');
      out.style.cssText = 'white-space:pre-wrap;background:#111827;color:#e5e7eb;padding:8px;border-radius:6px;font-size:11px;margin:0 0 8px';
      out.textContent = '結果（新しい順・' + results.length + ' 件）\\n' + results.slice().reverse().map(function (r) {
        return r.method + ' → ' + r.outcome + (r.detail ? ' (' + r.detail + ')' : '');
      }).join('\\n');
      root.appendChild(out);
    }
    actions.forEach(function (action) {
      var b = document.createElement('button');
      b.type = 'button';
      b.textContent = action.label + (running[action.id] ? '（実行中…）' : '');
      b.disabled = !!running[action.id];
      b.style.cssText = 'display:block;width:100%;text-align:left;margin:4px 0;padding:8px 10px;border:1px solid #d1d5db;border-radius:8px;background:#fff;color:#111827;font:inherit;cursor:pointer';
      b.addEventListener('click', function () { runAction(action, b); });
      root.appendChild(b);
    });
  }
  render();
  window.addEventListener('openai:set_globals', render);
  bridge.subscribe(render);
})();
</script>`;

/** 中身が変わると変わる URI（ChatGPT の widget キャッシュを更新させるため。widget-uri.ts） */
export const PDF_DOWNLOAD_PROBE_WIDGET_URI = versionedWidgetUri(
  'pdf-download-probe',
  PDF_DOWNLOAD_PROBE_WIDGET_HTML,
);
