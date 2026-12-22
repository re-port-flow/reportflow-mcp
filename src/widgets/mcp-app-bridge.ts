/**
 * MCP Apps（`text/html;profile=mcp-app`）の widget 側ブリッジ（PRJ-3-2694）。
 *
 * ChatGPT は MCP Apps の標準どおり、widget と `ui/*` の JSON-RPC を `postMessage` で
 * やり取りする。仕様（modelcontextprotocol/ext-apps、2026-01-26）では **widget から先に**
 * `ui/initialize` を送り、応答を受けたら `ui/notifications/initialized` を送る。ホストは
 * `initialized` を受けるまで widget に何も送らない。これをしないと ChatGPT は
 * `[sandbox] MCP app initialization timed out` で止まる（2026-11-08 stg で発生）。
 * それまでの widget は `window.openai`（旧 Apps SDK の注入）しか読んでいなかった。
 *
 * メッセージの形は ext-apps の `src/app.ts`（`App.connect` / `callServerTool` /
 * `openLink`）と `src/spec.types.ts` に合わせた:
 * - 初期化: `ui/initialize` { appInfo, appCapabilities, protocolVersion: "2026-01-26" }
 *   → `ui/notifications/initialized`（params なし）
 * - ツールの入力: `ui/notifications/tool-input` { arguments }
 * - ツールの結果: `ui/notifications/tool-result`（params が CallToolResult そのもの）
 * - ツール呼び出し: `tools/call` { name, arguments } → result が CallToolResult
 * - リンク: `ui/open-link` { url }／表示モード: `ui/request-display-mode` { mode }
 * - 大きさ: `ui/notifications/size-changed` { width, height }
 * - モデルの文脈: `ui/update-model-context` { content, structuredContent }（毎回上書き）
 *
 * `window.openai` がある環境ではそちらを優先する（各 widget の `api()`）。ブリッジは
 * `window.openai` が無い・値を持たないときの受け皿で、初期化は常に行う。
 *
 * 各 widget の `<script>` の先頭に文字列として埋め込む（依存を持たない単一 HTML のまま）。
 * 親ウィンドウが無い環境（テストの偽物など）では何もしない。
 */
export const MCP_APP_PROTOCOL_VERSION = '2026-01-26';

/**
 * 応答を待つ上限（ミリ秒）。ホストが応答しないと Promise が終わらず、widget が
 * 「処理中…」のまま戻らない（MCP Apps ではない埋め込み先・初期化が届かないときなど。
 * reportflow-mcp#210 のレビュー指摘）。時間が過ぎたら reject し、呼び出し側の
 * 失敗の表示に任せる。ツール呼び出しはプレビュー画像の生成を含むので長めにする。
 * リンクと表示モードは初期化と同じ短い時間にする（失敗したらブラウザで開く方法に
 * 早く戻すため。長いとユーザー操作の扱いが切れてポップアップが止められる）。
 *
 * **初期化（`ui/initialize`）そのものには時間切れを付けない。** ホストは `initialized` を
 * 受けるまで widget に何も送らないので、初期化を諦めると、応答が遅れて届いただけで
 * ツール結果が二度と届かなくなる（reportflow-mcp#210 のレビュー指摘）。時間切れは、
 * 各呼び出しが初期化を待つ側（`whenReady`）にだけ付ける。
 */
export const MCP_APP_INITIALIZE_TIMEOUT_MS = 10_000;
export const MCP_APP_REQUEST_TIMEOUT_MS = 120_000;
/**
 * `ui/open-link` の待ち時間。失敗したらブラウザで開く方法に戻すが、クリックから時間が
 * 経つとブラウザはポップアップを止める（Chromium では約 5 秒）。そのため短くし、止められた
 * ときは URL を出す（design-editor の openInBrowser）。**時間切れのときはブラウザで開かず
 * URL だけを出す**（ホストが確認ダイアログを出している最中かもしれず、開くと二重になる。
 * reportflow-mcp#210 の指摘）。初期化が済む前のクリックは
 * ブリッジを通さず、クリックの中ですぐブラウザで開く（`bridge.initialized`）。
 */
export const MCP_APP_LINK_TIMEOUT_MS = 5_000;

export const MCP_APP_BRIDGE_JS = `
  // rootId: widget の中身を入れる要素の id。高さはこの要素で測る（下の reportSize）
  function createMcpAppBridge(win, appInfo, rootId) {
    // 診断（PRJ-3-2707）: ウィジェットにデータが届かないときに、どこで止まったかを
    // 画面とコンソールに出すための記録。メソッド名とキー名だけを持ち、値は持たない
    var diag = { init: 'pending', events: [] };
    function note(entry) {
      diag.events.push(entry);
      if (diag.events.length > 12) diag.events.shift();
      try {
        if (win.console && typeof win.console.debug === 'function') {
          win.console.debug('[reportflow-widget]', entry);
        }
      } catch (e) { /* 診断の失敗で止めない */ }
    }
    function keysOf(value) {
      return value && typeof value === 'object'
        ? Object.keys(value).slice(0, 8).map(function (k) { return String(k).slice(0, 32); }).join(',')
        : typeof value;
    }
    // 送り元が書いた文字列をそのまま出さない（文字列だけ・64 字まで）
    function methodLabel(method) {
      return typeof method === 'string' ? method.slice(0, 64) : '(不明)';
    }
    // 親以外のフレームから来たメッセージの記録の上限（送り元は信頼できないので数を絞る）
    var otherFrameNotes = 0;
    var bridge = {
      available: false,
      // 初期化（ui/initialize の応答）が済んだか。同期で見るためのフラグ
      initialized: false,
      toolOutput: null,
      toolInput: null,
      toolResponseMetadata: null,
      hostCapabilities: null,
      hostInfo: null,
      subscribe: function () {},
      diagnostics: function () {
        return 'init=' + diag.init + ' / ' + (diag.events.length ? diag.events.join(' → ') : 'メッセージ受信なし');
      }
    };
    var parent = win.parent;
    if (!parent || parent === win || typeof parent.postMessage !== 'function' ||
        typeof win.addEventListener !== 'function') {
      diag.init = 'no-parent';
      return bridge;
    }
    bridge.available = true;
    var listeners = [];
    var pending = {};
    var nextId = 1;
    function send(message) {
      parent.postMessage(message, '*');
    }
    var setTimer = typeof win.setTimeout === 'function' ? win.setTimeout.bind(win) : setTimeout;
    var clearTimer = typeof win.clearTimeout === 'function' ? win.clearTimeout.bind(win) : clearTimeout;
    // 時間切れの Error には timeout: true を付ける。ホストが断った（error 応答）のとは
    // 区別する（ホストがまだ処理中かもしれないので、呼び出し側が二重に動かないように）
    function timeoutError(method) {
      var e = new Error('ホストから応答がありませんでした（' + method + '）');
      e.timeout = true;
      return e;
    }
    function request(method, params, timeoutMs) {
      var id = nextId++;
      return new Promise(function (resolve, reject) {
        // timeoutMs が 0 のときは時間切れを付けない（初期化だけ）
        var timer = timeoutMs === 0 ? null : setTimer(function () {
          if (!pending[id]) return;
          delete pending[id];
          reject(timeoutError(method));
        }, timeoutMs || ${MCP_APP_REQUEST_TIMEOUT_MS});
        pending[id] = {
          resolve: function (v) { if (timer !== null) clearTimer(timer); resolve(v); },
          reject: function (e) { if (timer !== null) clearTimer(timer); reject(e); }
        };
        send({ jsonrpc: '2.0', id: id, method: method, params: params });
      });
    }
    function changed() {
      listeners.forEach(function (fn) {
        try { fn(); } catch (e) { /* 描画の失敗でブリッジを止めない */ }
      });
    }
    win.addEventListener('message', function (event) {
      if (!event) return;
      var m = event.data;
      // 親（ホスト）以外からのメッセージは受けない（診断には残す）
      if (event.source !== parent) {
        // 描き直しは起こさない（表示中の編集欄を作り直さない。診断はデータが無いときにしか
        // 出さず、次の描き直しで反映されれば足りる。reportflow-mcp#213 の指摘）
        if (m && typeof m === 'object' && m.jsonrpc === '2.0' && otherFrameNotes < 3) {
          otherFrameNotes += 1;
          note('他のフレームから:' + (m.method !== undefined ? methodLabel(m.method) : '応答'));
        }
        return;
      }
      if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0') return;
      note(m.method ? methodLabel(m.method).split('ui/notifications/').join('') +
        // _meta はキー名も出す（サーバーの _meta がそのまま届いたかを見分ける。PRJ-3-2707）
        (m.method === 'ui/notifications/tool-result'
          ? '{' + keysOf(m.params) +
            (m.params && m.params._meta && typeof m.params._meta === 'object' ? ' _meta:' + keysOf(m.params._meta) : '') + '}'
          : '')
        : '応答#' + methodLabel(String(m.id)).slice(0, 16) + (m.error ? '(error)' : ''));
      if (m.method === undefined && m.id != null) {
        var p = pending[m.id];
        if (!p) return;
        delete pending[m.id];
        if (m.error) p.reject(new Error((m.error && m.error.message) || 'MCP Apps のホストがエラーを返しました'));
        else p.resolve(m.result);
        return;
      }
      if (m.method === 'ui/notifications/tool-input') {
        bridge.toolInput = m.params && m.params.arguments ? m.params.arguments : null;
        // 新しい呼び出しの入力が届いたら、前の呼び出しの結果は今の呼び出しのものではない。
        // 残すと window.openai の結果が切り詰められたときに古い結果を使ってしまう（PRJ-3-3211）
        bridge.toolOutput = null;
        bridge.toolResponseMetadata = null;
        changed();
      } else if (m.method === 'ui/notifications/tool-result') {
        var r = m.params || {};
        bridge.toolOutput = r.structuredContent != null ? r.structuredContent : null;
        bridge.toolResponseMetadata = r._meta && typeof r._meta === 'object' ? r._meta : null;
        changed();
      } else if (m.id != null) {
        // ホストからの要求。後片付けと ping にだけ応え、それ以外は未対応と返す
        if (m.method === 'ui/resource-teardown' || m.method === 'ping') {
          send({ jsonrpc: '2.0', id: m.id, result: {} });
        } else {
          send({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } });
        }
      }
    });
    var ready = request('ui/initialize', {
      appInfo: appInfo,
      appCapabilities: {},
      protocolVersion: '${MCP_APP_PROTOCOL_VERSION}'
    }, 0).then(function (result) {
      diag.init = 'ok';
      bridge.initialized = true;
      // ホストが申告した機能（ui/download-file の可否は downloadFile の有無。PRJ-3-3210）
      bridge.hostCapabilities = result && result.hostCapabilities && typeof result.hostCapabilities === 'object'
        ? result.hostCapabilities : null;
      bridge.hostInfo = result && result.hostInfo && typeof result.hostInfo === 'object'
        ? result.hostInfo : null;
      send({ jsonrpc: '2.0', method: 'ui/notifications/initialized' });
      reportSize();
      // 初期化の後でだけ出すボタン（全画面など）を描き直させる
      changed();
      return result;
    });
    // 初期化の失敗は各呼び出しの reject で伝わる。ここで未処理の reject にしない
    ready.catch(function (e) {
      diag.init = 'error(' + (e && e.message ? String(e.message).slice(0, 80) : 'unknown') + ')';
      changed();
    });
    // 高さは widget の中身の要素で測る。documentElement.scrollHeight はビューポートの高さを
    // 下回らない（CSSOM View）ので、一度大きくなった iframe が縮まなくなる
    // （reportflow-mcp#210 のレビュー指摘）。要素の下端に body の下の余白を足す
    function rootElement() {
      var doc = win.document;
      return doc && typeof doc.getElementById === 'function' ? doc.getElementById(rootId) : null;
    }
    function reportSize() {
      var el = rootElement();
      if (!el || typeof el.getBoundingClientRect !== 'function') return;
      var doc = win.document;
      var marginBottom = 0;
      if (doc.body && typeof win.getComputedStyle === 'function') {
        marginBottom = parseFloat(win.getComputedStyle(doc.body).marginBottom) || 0;
      }
      var height = Math.ceil(el.getBoundingClientRect().bottom + (win.scrollY || 0) + marginBottom);
      send({
        jsonrpc: '2.0',
        method: 'ui/notifications/size-changed',
        params: { width: win.innerWidth, height: height }
      });
    }
    if (typeof win.ResizeObserver === 'function' && rootElement()) {
      new win.ResizeObserver(function () {
        ready.then(reportSize, function () {});
      }).observe(rootElement());
    }
    // 初期化を待つ。上限を過ぎたら呼び出しだけを失敗にする（初期化は待ち続ける）
    function whenReady() {
      return new Promise(function (resolve, reject) {
        var timer = setTimer(function () {
          reject(timeoutError('ui/initialize'));
        }, ${MCP_APP_INITIALIZE_TIMEOUT_MS});
        ready.then(function (v) { clearTimer(timer); resolve(v); },
          function (e) { clearTimer(timer); reject(e); });
      });
    }
    bridge.callTool = function (name, args) {
      return whenReady().then(function () {
        return request('tools/call', { name: name, arguments: args || {} });
      });
    };
    bridge.openLink = function (url) {
      return whenReady().then(function () {
        return request('ui/open-link', { url: url }, ${MCP_APP_LINK_TIMEOUT_MS});
      });
    };
    bridge.requestDisplayMode = function (mode) {
      return whenReady().then(function () {
        return request('ui/request-display-mode', { mode: mode }, ${MCP_APP_INITIALIZE_TIMEOUT_MS});
      });
    };
    // モデルに見せる文脈を更新する（毎回上書き。ホストは次のユーザーの発言で届ける）
    bridge.updateModelContext = function (params) {
      return whenReady().then(function () {
        return request('ui/update-model-context', params, ${MCP_APP_INITIALIZE_TIMEOUT_MS});
      });
    };
    // ホストにファイルの保存を頼む（MCP Apps の ui/download-file。contents は
    // EmbeddedResource か ResourceLink の配列。PRJ-3-3210）
    bridge.downloadFile = function (contents) {
      return whenReady().then(function () {
        return request('ui/download-file', { contents: contents });
      });
    };
    bridge.subscribe = function (fn) { listeners.push(fn); };
    return bridge;
  }
`;
