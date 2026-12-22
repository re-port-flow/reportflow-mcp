/**
 * ChatGPT Apps（MCP Apps）widget: テンプレートの編集画面（PRJ-3-2678 / ST5 = PRJ-3-2679）。
 *
 * 一次仕様: Notion「ChatGPT内デザイン編集（MCP Apps ウィジェット）一次仕様案」
 * 判断記録（2026-11-07）: B（ネイティブ widget）＋ C（「ReportFlow で開く」）／
 * AI の変更は**プレビューの後にユーザーが適用**。
 *
 * open_design_editor / create_blank_design（PRJ-3-3145）/ preview_design_changes の
 * `openai/outputTemplate` から参照される。create_blank_design の結果は open_design_editor と
 * 同じ形（作成情報 `created` が足される）で、開く処理だけが失敗したときは designId 付きの
 * view=error（「読み直す」で open_design_editor を呼ぶ）になる。
 *
 * - 現在の表示（view=current）: プレビュー画像と、テキストオブジェクトの文言を直接直す欄。
 *   「変更をプレビュー」で preview_design_changes を callTool する（まだ書き込まない）
 * - 変更案（view=proposal）: 適用後のプレビュー画像と「適用」「破棄」。「適用」は
 *   apply_design_changes を `expectedRevision = baseRevision` で callTool する。
 *   executionId は変更案ごとに 1 つ作り、同じ変更案の再送（通信失敗時）には同じ値を使う
 * - 適用後は open_design_editor を呼び直して最新の state を表示する
 * - プレビュー・適用・破棄のたびに、何を変えたかをモデルへ伝える（PRJ-3-2694。ウィジェットの
 *   callTool の結果はモデルの文脈に入らないので、伝えないとモデルは変更を知らず続きの改修が
 *   できない）。MCP Apps の `ui/update-model-context` と、`window.openai` があれば widgetState の
 *   `modelContent`。中身は designId・revision・直前の操作・変えたオブジェクトと文言
 *   （1 件 200 字・50 件まで。文言の上限は open_design_editor がモデルへ返す文言と同じ、件数の
 *   上限は batch の上限と同じ。切った文言には「…」と textTruncated、超えた件数は omittedChanges）。
 *   **資格情報・トークン・画像は置かない**
 *
 * 安全のため、データは常に textContent / setAttribute で DOM に入れ innerHTML を使わない。
 * 画像は base64 の文字種を確かめてから data URI にする。外部リンクは http(s) のみ。
 *
 * 依存を持たないバニラ JS の単一 HTML（template-list と同じ方式）。
 * MCP Apps の初期化・ツール結果の受け取り・ツール呼び出しは `mcp-app-bridge.ts` の
 * ブリッジが行う（PRJ-3-2694）。`window.openai` があればそちらを優先する（`api()`）。
 */
import { MCP_APP_BRIDGE_JS } from './mcp-app-bridge';
import { versionedWidgetUri } from './widget-uri';

export const DESIGN_EDITOR_WIDGET_HTML = `<div id="reportflow-design-editor" style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.5"></div>
<script>
(function () {
${MCP_APP_BRIDGE_JS}
  var bridge = createMcpAppBridge(window, { name: 'reportflow-design-editor', version: '1.0.0' }, 'reportflow-design-editor');
  var PREVIEW_KEY = 'reportflow/preview';
  var PROPOSAL_KEY = 'reportflow/proposal';
  // structuredContent と同じ内容。ホストが structuredContent を届けないときに使う（PRJ-3-2707）
  var VIEW_KEY = 'reportflow/view';
  var BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
  // ホストが window.openai を後から注入する（openai:set_globals で通知される）ことがあるので、
  // 起動時に一度だけ取らず毎回読み直す
  // window.openai に無い値・機能は MCP Apps のブリッジで補う
  function openai() {
    return window.openai || {};
  }
  /** ホストが大きすぎるとして中身を捨てたツール結果か（view を持たず truncated だけがある） */
  function isTruncated(x) {
    return !!x && typeof x === 'object' && x.truncated === true && x.view == null;
  }
  function api() {
    var o = openai();
    function pick(name) { return o[name] != null ? o[name] : bridge[name]; }
    function fn(name, viaBridge) {
      if (typeof o[name] === 'function') return o[name].bind(o);
      return bridge.available ? viaBridge : undefined;
    }
    // structuredContent（toolOutput）が届かず _meta だけが届くことがある（2026-11-09 stg の
    // ChatGPT。診断「tool-result{content,_meta} / toolOutput=なし」）。_meta に重ねた内容を使う
    var metas = [o.toolResponseMetadata, bridge.toolResponseMetadata];
    var output = pick('toolOutput');
    var meta = pick('toolResponseMetadata');
    // ChatGPT は大きすぎるツール結果を {truncated:true, original_bytes} に置き換える（2026-12-06
    // 本番で確認。PRJ-3-3211）。ブリッジに切り詰められていない結果が届いていればそちらを使う
    if (isTruncated(output) && bridge.toolOutput != null && !isTruncated(bridge.toolOutput)) {
      output = bridge.toolOutput;
      meta = bridge.toolResponseMetadata;
    }
    if (output == null || isTruncated(output)) {
      for (var i = 0; i < metas.length; i++) {
        var v = viewOf(metas[i]);
        if (v) {
          output = v;
          meta = metas[i];
          break;
        }
      }
    }
    return {
      toolOutput: output,
      toolInput: pick('toolInput'),
      toolResponseMetadata: meta,
      widgetState: o.widgetState,
      setWidgetState: typeof o.setWidgetState === 'function' ? o.setWidgetState.bind(o) : undefined,
      callTool: fn('callTool', bridge.callTool),
      // 初期化が済む前はブリッジを通さない（ボタンを出さない）。初期化の前に押されると、
      // 要求を送らないまま時間切れになり「確かめられませんでした」と誤って出る
      // （reportflow-mcp#210 の指摘）。初期化の後のツール結果で描き直したときに出る
      requestDisplayMode:
        typeof o.requestDisplayMode === 'function'
          ? o.requestDisplayMode.bind(o)
          : bridge.initialized
            ? function (a) {
                return bridge.requestDisplayMode(a && a.mode);
              }
            : undefined,
      // 初期化が済む前はブリッジを通さない（呼び出し側がクリックの中ですぐブラウザで開く。
      // 初期化を待ってから戻すとポップアップとして止められる。reportflow-mcp#210 の指摘）
      openExternal:
        typeof o.openExternal === 'function'
          ? o.openExternal.bind(o)
          : bridge.initialized
            ? function (a) {
                return bridge.openLink(a && a.href);
              }
            : undefined
    };
  }
  var view = null;
  var busy = false;
  var message = '';
  // view がホストのツール結果（toolOutput）から作ったものか。ウィジェットの callTool で
  // 差し替えたら false にして、set_globals で元のツール結果に戻さない
  var viewFromHost = false;
  var shownHostKey = null;
  // 中身が捨てられた結果を自動で取り直したホストの結果の鍵（同じ結果で繰り返さない）
  var autoRecovered = null;
  // 中身が捨てられたホストの変更案を最初に取り直したときの baseRevision（widgetState に残す）。
  // iframe を作り直して取り直すと、サーバーはその時点の revision で署名し直すので、
  // 間に別の編集が入っていれば古い変更案が最新の上で「適用」できてしまう（PR #245 の指摘）
  var recovered = null;
  // 編集欄の入力途中の文言（"pageId/objectId" → 文言）。再描画で欄を作り直しても消さない
  var drafts = {};
  // ホストのツール結果（toolOutput）の変更案を適用・破棄で片付けたこと（{ key, action }）。
  // ホストが iframe を作り直したり set_globals でツール結果から view を作り直したりしても、
  // 片付けた変更案に「適用」を出し直さないために widgetState に識別子だけを残す。
  // 残すのはホストの変更案だけ。ウィジェットの中で作った変更案の片付けで上書きすると、
  // 作り直したときにホストの変更案が復活する（reportflow-mcp#208 の指摘）
  var settled = null;
  // 今のホストのツール結果が変更案なら、その識別子
  var hostProposal = null;

  /** ホストのツール結果が変わったかを見るための鍵（同じ内容でも別オブジェクトで届きうる） */
  function hostOutputKey() {
    try {
      return JSON.stringify([api().toolOutput || null, api().toolInput || null]);
    } catch (e) {
      return null;
    }
  }

  function safeUrl(u) {
    if (typeof u !== 'string') return null;
    return /^https?:\\/\\//i.test(u) ? u : null;
  }
  function newExecutionId() {
    var c = window.crypto || {};
    if (typeof c.randomUUID === 'function') return c.randomUUID();
    var b = new Uint8Array(16);
    c.getRandomValues(b);
    b[6] = (b[6] & 15) | 64;
    b[8] = (b[8] & 63) | 128;
    var h = Array.prototype.map.call(b, function (x) { return (x + 256).toString(16).slice(1); }).join('');
    return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20);
  }
  function el(tag, text, style) {
    var e = document.createElement(tag);
    if (text != null) e.textContent = String(text);
    if (style) e.style.cssText = style;
    return e;
  }
  function button(label, onClick, primary) {
    var b = el('button', label,
      'margin:4px 8px 4px 0;padding:6px 12px;border-radius:8px;cursor:pointer;border:1px solid ' +
      (primary ? '#2563eb;background:#2563eb;color:#fff' : '#d1d5db;background:#fff;color:#111'));
    b.type = 'button';
    b.disabled = busy;
    b.addEventListener('click', onClick);
    return b;
  }
  function textOf(result) {
    var c = result && Array.isArray(result.content) ? result.content : [];
    return c.length && c[0] && typeof c[0].text === 'string' ? c[0].text : '';
  }

  /**
   * _meta を取り出す。toolResponseMetadata が _meta そのものか、結果全体（_meta を含む）かは
   * ホストの版で違いうる（2026-11-07 時点で公式全文を未確認）ので両方を受ける
   */
  function metaOf(x) {
    if (!x || typeof x !== 'object') return {};
    if (x[PREVIEW_KEY] || x[PROPOSAL_KEY] || x[VIEW_KEY]) return x;
    if (x._meta && typeof x._meta === 'object') return x._meta;
    if (x.meta && typeof x.meta === 'object') return x.meta;
    return {};
  }

  /** _meta（またはツール結果全体）に重ねた表示内容。無ければ null */
  function viewOf(x) {
    var v = metaOf(x)[VIEW_KEY];
    return v && typeof v === 'object' ? v : null;
  }
  /** ウィジェットの callTool の結果の表示内容。structuredContent が無ければ _meta から読む */
  function structuredOf(result) {
    if (!result) return null;
    if (result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
    return viewOf(result);
  }

  /** ツール結果（structuredContent と _meta）から表示用の状態を作る */
  // open_design_editor を pages・objectOffset・parentObjectId で絞って開いたときの範囲（PRJ-3-3211）。
  // 読み直す（reload）ときに同じ範囲で開き直す。既定の要約で開いたときは null
  var openScope = null;

  // 範囲を持つのは、モデル（または読み直し）が pages を渡して絞って開いたときだけ。
  // 上限だけで omittedPages が付いた既定の要約は範囲を持たない（ページを消す適用のあとに範囲外にならないように）
  function scopeOf(structured, toolInput) {
    if (!toolInput || typeof toolInput !== 'object' || !Array.isArray(toolInput.pages)) return null;
    var pages = Array.isArray(structured.pages) ? structured.pages : [];
    var numbers = pages
      .map(function (page) { return page && page.pageNumber; })
      .filter(function (n) { return typeof n === 'number'; });
    var first = pages[0] || {};
    if (!numbers.length) return null;
    var scope = { designId: structured.designId, pages: numbers };
    if (numbers.length === 1 && typeof first.objectOffset === 'number') scope.objectOffset = first.objectOffset;
    if (numbers.length === 1 && typeof first.parentObjectId === 'string') scope.parentObjectId = first.parentObjectId;
    return scope;
  }

  /** 用紙の大きさの変更案（mm）。幅・高さの両方が数のときだけ（PRJ-3-3379） */
  function pageSizeMm(value) {
    return value && typeof value === 'object' && typeof value.widthMm === 'number' && typeof value.heightMm === 'number'
      ? { widthMm: value.widthMm, heightMm: value.heightMm }
      : null;
  }

  /** API の用紙の大きさ（pt） */
  function pageSizePt(value) {
    return value && typeof value === 'object' && typeof value.widthPt === 'number' && typeof value.heightPt === 'number'
      ? { widthPt: value.widthPt, heightPt: value.heightPt }
      : null;
  }

  /** ツール入力の変更案。用紙の大きさだけの変更は、サーバーと同じく操作 0 件の batch として扱う */
  function inputBatch(input) {
    if (!input || typeof input !== 'object') return null;
    if (input.batch && typeof input.batch === 'object') return input.batch;
    return pageSizeMm(input.pageSize) ? { schemaVersion: 2, operations: [] } : null;
  }

  /** 用紙の大きさの変更の説明。変更前の大きさが分かれば並べる（pt の整数から戻すので mm は四捨五入） */
  function pageSizeLabel(size, base) {
    var to = size.widthMm + '×' + size.heightMm + 'mm';
    if (!base) return to;
    var mm = function (pt) { return Math.round(pt * 25.4 / 72); };
    return mm(base.widthPt) + '×' + mm(base.heightPt) + 'mm → ' + to;
  }

  function fromResult(structured, meta, toolInput) {
    if (!structured || typeof structured !== 'object') return null;
    var m = metaOf(meta);
    var preview = m[PREVIEW_KEY] && Array.isArray(m[PREVIEW_KEY].pages) ? m[PREVIEW_KEY].pages : [];
    var proposal = m[PROPOSAL_KEY] && m[PROPOSAL_KEY].batch ? m[PROPOSAL_KEY].batch
      : inputBatch(toolInput);
    // batch と同じ所から読む（_meta が届いたのにツール入力の大きさを混ぜない）
    var proposedSize = pageSizeMm(m[PROPOSAL_KEY] && m[PROPOSAL_KEY].batch
      ? m[PROPOSAL_KEY].pageSize
      : toolInput && toolInput.pageSize);
    if (structured && structured.view === 'current') openScope = scopeOf(structured, toolInput);
    return {
      // 中身が捨てられた結果は「現在のテンプレート（画像なし）」に見せず、取り直す（PRJ-3-3211）
      kind: isTruncated(structured) ? 'truncated' : structured.view,
      // 失敗の結果に designId が無いときは、ツール入力の designId を使う（読み直すのため）
      designId:
        typeof structured.designId === 'string' && structured.designId
          ? structured.designId
          : toolInput && typeof toolInput.designId === 'string'
            ? toolInput.designId
            : undefined,
      version: structured.version,
      revision: structured.revision,
      baseRevision: structured.baseRevision,
      // preview の署名。適用の引数に要る（プレビューした変更案以外は API に届かない）
      proposalToken: typeof structured.proposalToken === 'string' ? structured.proposalToken : null,
      editorUrl: structured.editorUrl,
      pages: Array.isArray(structured.pages) ? structured.pages : [],
      batch: proposal,
      // 用紙の大きさの変更案（mm）と、変更前の大きさ（pt）
      pageSize: proposedSize,
      basePageSize: pageSizePt(structured.basePageSize),
      executionId: null,
      // view=rejected（変更案の検証エラー）と view=error（開く・プレビューの失敗）の理由
      error: structured.error && typeof structured.error === 'object' ? structured.error : null,
      errorMessage: typeof structured.message === 'string' ? structured.message : '',
      // create_blank_design（PRJ-3-3145）の結果。白紙は作成済みで、開く処理だけが失敗したかを分ける
      created: structured.created && typeof structured.created === 'object' ? structured.created : null,
      // create_blank_design の作成そのものの失敗（'unknown' = 作られたか不明 / 'not_created'）
      createOutcome: typeof structured.createOutcome === 'string' ? structured.createOutcome : null,
      earlierMayExist: structured.earlierMayExist === true,
      // 変更するページの画像を画面に載せられなかったときの案内（PRJ-3-3211）
      pagesNote: typeof structured.pagesNote === 'string' ? structured.pagesNote : '',
      images: preview.filter(function (p) {
        return p && typeof p.pngBase64 === 'string' && BASE64.test(p.pngBase64);
      })
    };
  }

  /** FNV-1a（32 bit）。JSON にできなければ null */
  function hashOf(value) {
    var text;
    try {
      text = JSON.stringify(value);
    } catch (e) {
      return null;
    }
    var h = 0x811c9dc5;
    for (var i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16);
  }

  /** 識別子に足す用紙の大きさ。変えない変更案の識別子は以前と同じにする（保存済みの記録と合うように） */
  function sizeKeyOf(v) {
    return v.pageSize ? [[v.pageSize.widthMm, v.pageSize.heightMm]] : [];
  }

  /** 変更案の識別子（designId・baseRevision・batch・用紙の大きさのハッシュ）。文言そのものは含めない */
  function proposalKey(v) {
    if (!v || !v.batch) return null;
    // 取り直した変更案（PRJ-3-3211）は、元のホストの結果（truncated）の識別子で数える
    if (typeof v.hostKey === 'string') return v.hostKey;
    // 同じ baseRevision の別の変更案と取り違えないための目印
    var h = hashOf([v.designId, v.baseRevision, v.batch].concat(sizeKeyOf(v)));
    return h === null ? null : String(v.baseRevision) + ':' + h;
  }

  /**
   * 中身が捨てられたホストの結果（view=truncated）の変更案の識別子。baseRevision は届かないので、
   * ツール入力の designId と batch だけで作る（PRJ-3-3211）
   */
  function truncatedKey(v) {
    if (!v || v.kind !== 'truncated' || !v.batch) return null;
    var h = hashOf([v.designId, v.batch].concat(sizeKeyOf(v)));
    return h === null ? null : 'truncated:' + h;
  }

  /** ホストのツール結果から作った view が、既に片付けた変更案なら片付けた状態に戻す */
  function restoreSettled(v) {
    hostProposal = v && v.kind === 'proposal' ? proposalKey(v) : truncatedKey(v);
    // 中身が捨てられた結果も、取り直した変更案を片付けていれば片付けた状態に戻す
    // （戻さないと iframe を作り直すたびに取り直して「適用」が出直す。PRJ-3-3211）
    if (!v || !hostProposal) return v;
    // 識別子は privateContent に置く（Apps SDK の構造化した widgetState）。前の版が
    // トップレベルに置いた state も読む
    var saved = api().widgetState;
    var ws = saved && typeof saved === 'object' && saved.privateContent && typeof saved.privateContent === 'object'
      ? saved.privateContent
      : saved;
    var key = hostProposal;
    if (ws && typeof ws === 'object' && v.kind === 'truncated' && ws.recoveredProposal === key &&
        typeof ws.recoveredBaseRevision === 'string') {
      recovered = {
        key: key,
        baseRevision: ws.recoveredBaseRevision,
        basePageSize: pageSizePt(ws.recoveredBasePageSize)
      };
    }
    if (!ws || typeof ws !== 'object' || !key || ws.settledProposal !== key) return v;
    if (ws.settledAction !== 'applied' && ws.settledAction !== 'discarded') return v;
    settled = { key: key, action: ws.settledAction };
    v.kind = ws.settledAction;
    v.batch = null;
    return v;
  }

  /** 片付けた変更案がホストのツール結果のものなら記録する（ウィジェット内の変更案は記録しない） */
  function settle(v, action) {
    var key = proposalKey(v);
    if (key && key === hostProposal) settled = { key: key, action: action };
  }

  // open_design_editor がモデルへ返す要約（design-editor-common.ts）と同じ書き方にそろえる:
  // 文言は 200 字で切って「…」と textTruncated を付け、省いた件数は omitted で返す。
  // 件数の上限は batch の上限（MAX_OPERATIONS_PER_BATCH = 50）と同じ
  var MODEL_TEXT_LIMIT = 200;
  var MODEL_ID_LIMIT = 128;
  var MODEL_CHANGES_LIMIT = 50;
  var MODEL_FIELDS_LIMIT = 20;
  var ACTION_LABEL = {
    previewed: '変更案を作りました（まだ反映していません）',
    applied: '変更を反映しました',
    discarded: '変更案を破棄しました（反映していません）'
  };

  /**
   * 操作を特定する識別子（あるものだけ）。update_parameter / delete_parameter は parameterId を、
   * add_parameter は parameter.key を持つ（key は changesOf が parameter から写す。PRJ-3-3125: 以前は
   * 操作の直下の key を見ていたが、そこには何も無く、パラメータ操作の対象が要約に出なかった）
   */
  var CHANGE_ID_KEYS = ['pageId', 'objectId', 'parameterId', 'key'];

  /** 変更案の操作を、モデルに伝える形に縮める（画像・トークンは入れない） */
  function changesOf(batch) {
    var ops = batch && Array.isArray(batch.operations) ? batch.operations : [];
    return {
      omitted: Math.max(0, ops.length - MODEL_CHANGES_LIMIT),
      changes: ops.slice(0, MODEL_CHANGES_LIMIT).map(function (op) {
        var c = { kind: op && typeof op.kind === 'string' ? op.kind.slice(0, MODEL_ID_LIMIT) : 'unknown' };
        CHANGE_ID_KEYS.forEach(function (k) {
          if (op && typeof op[k] === 'string' && op[k]) c[k] = op[k].slice(0, MODEL_ID_LIMIT);
        });
        if (op && op.kind === 'add_parameter' && op.parameter && typeof op.parameter.key === 'string' && op.parameter.key) {
          c.key = op.parameter.key.slice(0, MODEL_ID_LIMIT);
        }
        if (op && op.patch && typeof op.patch.text === 'string') {
          var text = op.patch.text;
          if (text.length > MODEL_TEXT_LIMIT) {
            c.text = text.slice(0, MODEL_TEXT_LIMIT) + '…';
            c.textTruncated = true;
          } else {
            c.text = text;
          }
        }
        // オブジェクトの文言以外に変えたプロパティの名前（配置の変更 x / y / width / align など。
        // PRJ-3-2678）。値は渡さない（名前だけで何を変えたかは伝わる）
        // update_parameter も変えた項目（label / description など）の名前を伝える（PRJ-3-3125）
        if (op && (op.kind === 'update_object' || op.kind === 'update_parameter') && op.patch && typeof op.patch === 'object') {
          var allFields = Object.keys(op.patch).filter(function (k) { return k !== 'text'; });
          var fields = allFields.slice(0, MODEL_FIELDS_LIMIT)
            .map(function (k) { return k.slice(0, MODEL_ID_LIMIT); });
          if (fields.length) c.fields = fields;
          // 上限で落としたプロパティ名の数（ほかの上限と同じく、切ったことを伝える）
          if (allFields.length > fields.length) c.omittedFields = allFields.length - fields.length;
        }
        return c;
      })
    };
  }

  /** 要約の 1 行。識別子が無い操作は種類だけを書く（undefined を書かない） */
  function changeLine(c) {
    var target = CHANGE_ID_KEYS.map(function (k) { return c[k]; }).filter(Boolean).join('/');
    var fields = c.fields && c.fields.length
      ? c.fields.join(', ') + (c.omittedFields ? ' ほか ' + c.omittedFields + ' 件' : '')
      : '';
    if (typeof c.text === 'string') {
      return '- ' + (target ? target + ' の' : '') + '文言を「' + c.text + '」に変更' +
        (c.textTruncated ? '（先頭 ' + MODEL_TEXT_LIMIT + ' 字。全文ではない）' : '') +
        (fields ? '（ほかに ' + fields + ' を変更）' : '');
    }
    return '- ' + (target ? target + ' に ' : '') + c.kind + ' を実行' +
      (fields ? '（' + fields + ' を変更）' : '');
  }

  /** ウィジェットで何をしたかをモデル向けにまとめる */
  function modelSummary(lastAction, batch) {
    var revision = view.revision || view.baseRevision || null;
    var summarized = changesOf(batch);
    var changes = summarized.changes;
    var lines = [
      'ReportFlow の編集ウィジェットで、テンプレート ' + view.designId + ' の' +
        (ACTION_LABEL[lastAction] || lastAction) + '。'
    ];
    if (revision) lines.push('revision: ' + revision);
    var CHANGES_HEADING = {
      previewed: '変更案の中身（まだ反映していません）:',
      applied: '反映した変更:',
      discarded: '破棄した変更案の中身（反映していません）:'
    };
    if (changes.length || view.pageSize) lines.push(CHANGES_HEADING[lastAction] || '変更:');
    if (view.pageSize) lines.push('- 用紙の大きさを ' + pageSizeLabel(view.pageSize, null) + ' に変更（全ページ）');
    changes.forEach(function (c) { lines.push(changeLine(c)); });
    if (summarized.omitted) lines.push('- ほか ' + summarized.omitted + ' 件（省略）');
    lines.push('続けて編集するときは、open_design_editor で最新の状態を読み直してから変更案を作ってください。');
    var structured = {
      source: 'reportflow-design-editor',
      designId: view.designId,
      version: view.version,
      revision: revision,
      lastAction: lastAction,
      changes: changes,
      omittedChanges: summarized.omitted
    };
    if (view.pageSize) structured.pageSize = view.pageSize;
    return { text: lines.join('\\n'), structured: structured };
  }

  /** 取り直した変更案の baseRevision を、ほかの widgetState を変えずに残す */
  function persistRecovered() {
    if (!recovered || typeof api().setWidgetState !== 'function') return;
    var saved = api().widgetState;
    var base = saved && typeof saved === 'object' ? saved : {};
    var out = {};
    var pc = {};
    var k;
    for (k in base) if (Object.prototype.hasOwnProperty.call(base, k)) out[k] = base[k];
    var prev = base.privateContent && typeof base.privateContent === 'object' ? base.privateContent : {};
    for (k in prev) if (Object.prototype.hasOwnProperty.call(prev, k)) pc[k] = prev[k];
    pc.recoveredProposal = recovered.key;
    pc.recoveredBaseRevision = recovered.baseRevision;
    pc.recoveredBasePageSize = recovered.basePageSize;
    out.privateContent = pc;
    api().setWidgetState(out);
  }

  function remember(lastAction, batch) {
    if (!view) return;
    var summary = modelSummary(lastAction, batch);
    if (typeof api().setWidgetState === 'function') {
      // Apps SDK の構造化した widgetState。modelContent はモデルに見せ、privateContent は
      // ウィジェットにだけ戻す（識別子をトップレベルに混ぜると保たれないおそれがある。
      // reportflow-mcp#210 の指摘）
      api().setWidgetState({
        modelContent: summary.text,
        privateContent: {
          designId: view.designId,
          revision: view.revision || view.baseRevision || null,
          lastAction: lastAction,
          settledProposal: settled ? settled.key : null,
          settledAction: settled ? settled.action : null,
          recoveredProposal: recovered ? recovered.key : null,
          recoveredBaseRevision: recovered ? recovered.baseRevision : null,
          recoveredBasePageSize: recovered ? recovered.basePageSize : null
        }
      });
    }
    // MCP Apps: モデルに見せる文脈を更新する（次のユーザーの発言からモデルに届く）
    if (bridge.initialized) {
      bridge.updateModelContext({
        content: [{ type: 'text', text: summary.text }],
        structuredContent: summary.structured
      }).then(null, function () {
        /* 伝えられなくても編集の結果は変わらない。会話で依頼すれば open_design_editor で読める */
      });
    }
  }

  function call(name, args, after) {
    if (typeof api().callTool !== 'function') {
      message = 'この環境ではウィジェットからの操作に対応していません。会話で依頼してください。';
      render();
      return;
    }
    busy = true;
    message = '';
    render();
    api().callTool(name, args).then(function (result) {
      busy = false;
      after(result || {});
    }, function (err) {
      busy = false;
      message = '通信に失敗しました: ' + (err && err.message ? err.message : String(err));
      render();
    });
  }

  function reload(note, droppedScope) {
    if (!view) return;
    var startKey = hostOutputKey();
    var args = { designId: view.designId };
    // 範囲は開いたテンプレートのものだけ使う（別のテンプレートの結果が来たら既定の要約で開く）
    if (!droppedScope && openScope && openScope.designId === view.designId) {
      args.pages = openScope.pages;
      if (openScope.objectOffset !== undefined) args.objectOffset = openScope.objectOffset;
      if (openScope.parentObjectId !== undefined) args.parentObjectId = openScope.parentObjectId;
    }
    call('open_design_editor', args, function (result) {
      // 呼び出しの間にホストが新しいツール結果を届けたら、そちらを優先して古い取り直しの結果を捨てる
      if (hostOutputKey() !== startKey) {
        render();
        return;
      }
      // 読み直しに失敗したときは今の表示（「読み直す」ボタンを含む）を残し、理由だけを出す。
      // 失敗の結果で view を置き換えると designId が消えて再試行できなくなる
      if (result.isError) {
        // 範囲を付けた読み直しが失敗したら（適用でページやグループが消えたなど）、範囲を外して既定の要約で読み直す
        // 範囲（openScope）は、既定の範囲での読み直しが成功したときに fromResult が外す。
        // 一時的な失敗で既定の範囲の読み直しも失敗したら、範囲を残す（次の「読み直す」でまた範囲付きで試す）
        if (args.pages) {
          reload(note, true);
          return;
        }
        var why = textOf(result) || '読み直せませんでした。';
        // 直前の操作の結果（「変更を反映しました。」など）を消さずに、読み直しの失敗を添える
        message = note ? note + '（最新の表示を読み込めませんでした: ' + why + '）' : why;
        render();
        return;
      }
      var next = fromResult(structuredOf(result), result, args);
      if (next) {
        view = next;
        viewFromHost = false;
        drafts = {};
      }
      // 範囲を外したことは、既定の範囲で読み直せたときにだけ伝える
      message = droppedScope
        ? (note ? note + ' ' : '') + '前に開いた範囲を読めなかったので、既定の範囲で読み直しました。'
        : note || '';
      render();
    });
  }

  /**
   * 中身が捨てられた結果（view=truncated）を取り直す。ツール入力に変更案（batch）があれば
   * preview_design_changes を、無ければ open_design_editor を呼ぶ（PRJ-3-3211）
   */
  function recover() {
    if (!view || view.kind !== 'truncated' || typeof view.designId !== 'string' || !view.designId) return;
    var input = api().toolInput;
    var batch = inputBatch(input);
    if (!batch) {
      // ツール入力に pages などがあれば、同じ範囲で取り直す（捨てられた結果からは範囲を読めない）
      if (input && typeof input === 'object' && Array.isArray(input.pages)) {
        openScope = { designId: view.designId, pages: input.pages };
        if (typeof input.objectOffset === 'number') openScope.objectOffset = input.objectOffset;
        if (typeof input.parentObjectId === 'string') openScope.parentObjectId = input.parentObjectId;
      } else {
        // ツール入力が既定の範囲なら、前に開いた範囲を引き継がない
        openScope = null;
      }
      reload('');
      return;
    }
    var designId = view.designId;
    // 取り直した変更案を、元のホストの結果の変更案として片付けられるようにする
    var hostKey = truncatedKey(view);
    var startKey = hostOutputKey();
    var previewArgs = { designId: designId };
    // サーバーは操作 0 件の batch を受け付けないので、用紙の大きさだけのときは付けない
    if (input.batch) previewArgs.batch = input.batch;
    if (pageSizeMm(input.pageSize)) previewArgs.pageSize = pageSizeMm(input.pageSize);
    call('preview_design_changes', previewArgs, function (result) {
      // 呼び出しの間にホストが新しいツール結果を届けたら、そちらを優先して古い取り直しの結果を捨てる
      if (hostOutputKey() !== startKey) {
        render();
        return;
      }
      var next = fromResult(structuredOf(result), result, previewArgs);
      if (next && next.kind !== 'truncated') {
        if (next.kind === 'proposal' && hostKey) {
          next.hostKey = hostKey;
          if (recovered && recovered.key === hostKey) {
            // 前に取り直したときと revision か用紙の大きさが違う（用紙の変更では revision が変わらない）。
            // 古い変更案を最新の上で適用させない
            var before = recovered.basePageSize;
            var now = next.basePageSize;
            if (recovered.baseRevision !== next.baseRevision ||
                (before && now && (before.widthPt !== now.widthPt || before.heightPt !== now.heightPt))) {
              message = 'テンプレートが変更されたため、この変更案は古くなっています（反映されていません）。' +
                '会話で変更案を作り直してください。';
              render();
              return;
            }
          } else if (typeof next.baseRevision === 'string') {
            recovered = { key: hostKey, baseRevision: next.baseRevision, basePageSize: next.basePageSize };
            persistRecovered();
          }
        }
        view = next;
        viewFromHost = false;
        drafts = {};
        message = '';
      } else {
        message = textOf(result) || '変更案を表示できませんでした。会話で依頼し直してください。';
      }
      render();
    });
  }

  function normalizeNewlines(text) {
    return String(text).replace(/\\r\\n?/g, '\\n');
  }

  function previewEdits(inputs) {
    var operations = [];
    inputs.forEach(function (i) {
      if (i.input.value !== i.original) {
        operations.push({ kind: 'update_object', pageId: i.pageId, objectId: i.objectId, patch: { text: i.input.value } });
      }
    });
    if (!operations.length) {
      message = '変更がありません。';
      render();
      return;
    }
    var batch = { schemaVersion: 2, operations: operations };
    var startKey = hostOutputKey();
    call('preview_design_changes', { designId: view.designId, batch: batch }, function (result) {
      // 呼び出しの間にホストが新しいツール結果を届けたら、そちらを優先して古い取り直しの結果を捨てる
      if (hostOutputKey() !== startKey) {
        render();
        return;
      }
      if (result.isError) {
        message = textOf(result);
        render();
        return;
      }
      var next = fromResult(structuredOf(result), result, { batch: batch });
      if (next) {
        view = next;
        viewFromHost = false;
      }
      remember('previewed', batch);
      render();
    });
  }

  function apply() {
    if (!view || !view.batch || !view.proposalToken) return;
    if (!view.executionId) view.executionId = newExecutionId();
    // 以後この view はウィジェットの状態（executionId）を持つので、set_globals で作り直さない
    viewFromHost = false;
    var args = {
      designId: view.designId,
      version: view.version,
      expectedRevision: view.baseRevision,
      executionId: view.executionId,
      batch: view.batch,
      proposalToken: view.proposalToken
    };
    if (view.pageSize) args.pageSize = view.pageSize;
    call('apply_design_changes', args, function (result) {
      var s = structuredOf(result) || {};
      if (!result.isError && s.view === 'applied') {
        var appliedBatch = view.batch;
        // 反映済み。後の読み直しが失敗しても「未反映の変更案」と「適用」ボタンを見せない
        settle(view, 'applied');
        view.kind = 'applied';
        view.batch = null;
        view.executionId = null;
        view.revision = s.revision;
        remember('applied', appliedBatch);
        reload('変更を反映しました。');
        return;
      }
      message = textOf(result) || '反映できませんでした。';
      // 反映されたか不明なときは同じ executionId を残して再送できるようにする
      if (!s.outcomeUnknown) view.executionId = null;
      render();
    });
  }

  function renderImages(root) {
    if (!view.images.length) {
      root.appendChild(el('div', 'プレビュー画像はありません。', 'color:#6b7280;margin:8px 0'));
      return;
    }
    // 変更するページを先に並べるので、1 ページ目だけのとき以外はページ番号を見せる（PRJ-3-3211）
    // pages で 1 ページ目以外を要約したとき（open_design_editor の pages）は、下の編集欄と画像のページが
    // 違うので、画像のページ番号と、編集欄が別のページだという注記を出す（PRJ-3-3211）
    var imagePages = view.images.map(function (p) { return p.page; });
    var summarized = view.pages
      .map(function (page) { return page && page.pageNumber; })
      .filter(function (n) { return typeof n === 'number'; });
    // 画像のページが要約したページに 1 つも無いとき（pages で別のページを指定したとき）だけ注記する。
    // pages を指定しない既定の要約は 1 ページ目を含むので、以前と同じ表示になる
    var mismatch = summarized.length > 0 && summarized.every(function (n) { return imagePages.indexOf(n) < 0; });
    var labelPages = view.images.length > 1 || view.images[0].page !== 1 || mismatch;
    if (mismatch) {
      root.appendChild(el('div', '画像は ' + imagePages.join(', ') + ' ページ目の見た目です（下の内容は ' + summarized.join(', ') + ' ページ目）。', 'color:#92400e;margin:8px 0'));
    }
    view.images.forEach(function (p) {
      if (labelPages) root.appendChild(el('div', p.page + ' ページ目', 'font-size:12px;color:#6b7280;margin-top:8px'));
      var img = document.createElement('img');
      img.setAttribute('alt', (view.kind === 'proposal' ? '変更案のプレビュー ' : 'プレビュー ') + p.page + ' ページ');
      // サーバーは縮小した JPEG を返す（PRJ-3-3211）。キー名は以前の版との互換のため pngBase64 のまま
      img.setAttribute('src', 'data:' + (p.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png') + ';base64,' + p.pngBase64);
      img.style.cssText = 'display:block;max-width:100%;border:1px solid #e5e7eb;border-radius:6px;margin:8px 0';
      root.appendChild(img);
    });
  }

  function renderTextEditor(root) {
    var inputs = [];
    view.pages.forEach(function (page) {
      // parentObjectId で開いた要約の objects はグループの子（ページ直下ではない）ので、編集欄にしない（PRJ-3-3211）
      if (page.parentObjectId) return;
      (Array.isArray(page.objects) ? page.objects : []).forEach(function (o) {
        // ページ直下のテキストだけ。上限で切った文言は書き戻すと欠けるので編集させない
        if (!o || o.objectType !== 'text' || typeof o.text !== 'string' || o.textTruncated) return;
        var row = el('label', null, 'display:block;margin:6px 0');
        row.appendChild(el('div', (page.label || 'ページ') + ' / ' + (o.label || o.id), 'font-size:12px;color:#6b7280'));
        var input = document.createElement('textarea');
        var draftKey = page.id + '/' + o.id;
        input.value = Object.prototype.hasOwnProperty.call(drafts, draftKey) ? drafts[draftKey] : o.text;
        input.addEventListener('input', function () { drafts[draftKey] = input.value; });
        input.rows = Math.min(4, o.text.split('\\n').length);
        input.style.cssText = 'width:100%;box-sizing:border-box;padding:6px;border:1px solid #d1d5db;border-radius:6px';
        input.disabled = busy;
        row.appendChild(input);
        root.appendChild(row);
        // textarea の value は改行を LF にそろえて返す（HTML 仕様）。比べる側もそろえないと、
        // CR を含む文言は触っていなくても変更として送られる（reportflow-mcp#208 の指摘）
        inputs.push({ input: input, original: normalizeNewlines(o.text), pageId: page.id, objectId: o.id });
      });
    });
    if (!inputs.length) {
      root.appendChild(el('div', 'ここで直せるテキストはありません。会話で依頼するか、ReportFlow で開いて編集してください。', 'color:#6b7280'));
      return;
    }
    root.appendChild(button('変更をプレビュー', function () { previewEdits(inputs); }, true));
  }

  function render() {
    var root = document.getElementById('reportflow-design-editor');
    if (!root) return;
    root.textContent = '';
    if (!view) {
      view = restoreSettled(fromResult(api().toolOutput, api().toolResponseMetadata, api().toolInput));
      if (view) {
        viewFromHost = true;
        shownHostKey = hostOutputKey();
      }
    }
    if (!view) {
      root.textContent = 'テンプレートを読み込めませんでした。';
      // 診断（PRJ-3-2707）。どこで止まったかの手がかり（メソッド名・キー名だけ。値は出さない）
      root.appendChild(el('div',
        '診断: ' + bridge.diagnostics() + ' / window.openai=' +
          (window.openai
            ? 'あり(toolOutput=' + (window.openai.toolOutput == null ? 'なし' : typeof window.openai.toolOutput) + ')'
            : 'なし'),
        'margin-top:6px;font-size:11px;color:#9ca3af;word-break:break-all'));
      return;
    }
    var bar = el('div', null, 'margin-bottom:8px');
    if (typeof api().requestDisplayMode === 'function') {
      bar.appendChild(button('全画面で編集', function () {
        // ブリッジ経由はホストが断ると reject する。未処理の reject にせず理由を出す
        Promise.resolve(api().requestDisplayMode({ mode: 'fullscreen' })).then(null, function (e) {
          // 時間切れはホストが処理中かもしれないので、失敗とは言い切らない
          message = e && e.timeout
            ? '全画面に切り替わったかを確かめられませんでした。'
            : '全画面に切り替えられませんでした。';
          render();
        });
      }));
    }
    var href = safeUrl(view.editorUrl);
    if (href) {
      bar.appendChild(button('ReportFlow で開く', function () {
        // ブラウザで開く。開けなければ URL を出す（ポップアップが止められたときなど）。
        // features に noopener を付けると、開けても window.open は常に null を返す（HTML
        // 仕様の window open steps）。成否を戻り値で見るため noopener は付けず、開いた
        // ウィンドウの opener を切る（reportflow-mcp#210 のレビュー指摘）
        function openInBrowser() {
          var opened = window.open(href, '_blank');
          if (opened) {
            try {
              opened.opener = null;
            } catch (e) {
              /* 別オリジンで書けないときも、開けたことに変わりはない */
            }
          } else {
            message = '開けませんでした。次の URL を開いてください: ' + href;
            render();
          }
        }
        if (typeof api().openExternal !== 'function') {
          openInBrowser();
          return;
        }
        // ブリッジ経由（ui/open-link）はホストが断ると reject か isError になる。そのときは
        // ブラウザで開く方法に戻す（reportflow-mcp#210 のレビュー指摘）
        // ただし時間切れは「断られた」とは限らない（ホストが確認中かもしれない）ので、
        // ブラウザでは開かず URL だけを出す（二重に開かないため）
        Promise.resolve(api().openExternal({ href: href })).then(function (result) {
          if (result && result.isError) openInBrowser();
        }, function (e) {
          if (e && e.timeout) {
            message = '開いたかを確かめられませんでした。開いていなければ次の URL を開いてください: ' + href;
            render();
            return;
          }
          openInBrowser();
        });
      }));
    }
    root.appendChild(bar);

    if (view.kind === 'proposal') {
      root.appendChild(el('div', '変更案（まだ反映されていません）', 'font-weight:600'));
      if (view.pageSize) {
        root.appendChild(el('div', '用紙の大きさ: ' + pageSizeLabel(view.pageSize, view.basePageSize) + '（全ページに適用されます）', 'margin:8px 0'));
      }
      if (view.pagesNote) root.appendChild(el('div', view.pagesNote, 'color:#92400e;margin:8px 0'));
      renderImages(root);
      // 署名の無い変更案は API に届かないので「適用」を出さない
      if (view.batch && view.proposalToken) root.appendChild(button('適用', apply, true));
      else if (view.batch) root.appendChild(el('div', 'この変更案は適用できません。会話で変更案をプレビューし直してください。', 'color:#6b7280'));
      root.appendChild(button('破棄', function () {
        // 先に変更案を捨てる。読み直しが失敗しても「適用」を残さない（reportflow-mcp#208 の指摘）
        var discardedBatch = view.batch;
        settle(view, 'discarded');
        viewFromHost = false;
        view.kind = 'discarded';
        view.batch = null;
        view.executionId = null;
        remember('discarded', discardedBatch);
        reload('変更案を破棄しました。');
      }));
    } else if (view.kind === 'applied' || view.kind === 'discarded') {
      // 適用は成功したが、最新の表示をまだ（または読み直しに失敗して）取れていない
      root.appendChild(el('div', view.kind === 'applied' ? '変更を反映しました' : '変更案を破棄しました', 'font-weight:600'));
      root.appendChild(button('読み直す', function () { reload(''); }));
    } else if (view.kind === 'rejected' || view.kind === 'error') {
      // 失敗の結果を空のテンプレートのように見せない。理由を出し、読み直せるようにする
      var e = view.error || {};
      var reason = view.kind === 'rejected'
        ? '変更案を受け付けられませんでした（反映されていません）: ' +
          [e.code, e.message].filter(function (x) { return typeof x === 'string' && x; }).join(' ') +
          (typeof e.operationIndex === 'number' ? '（operations[' + e.operationIndex + ']）' : '')
        : view.created
          // 白紙は作成・保存済みで、編集画面を開く処理だけが失敗した（失敗のように見せない）
          ? '編集画面を開けませんでした: ' + view.errorMessage
          : view.createOutcome === 'unknown' || view.earlierMayExist
            // 作られたかが分からない／以前の同じ依頼で作られているかもしれない。「作成できませんでした」と
            // 言い切ると、利用者が別の依頼で作り直させて 2 件になるおそれがあるので、前置きを付けず本文だけを出す
            ? view.errorMessage
            : view.createOutcome
              // 白紙の作成そのものの失敗（「変更は反映されていません」は意味が合わないので使わない）
              ? '白紙のテンプレートを作成できませんでした: ' + view.errorMessage
              : '処理できませんでした（変更は反映されていません）: ' + view.errorMessage;
      root.appendChild(el('div', reason, 'white-space:pre-wrap;color:#b91c1c'));
      if (typeof view.designId === 'string' && view.designId) {
        root.appendChild(button('読み直す', function () { reload(''); }));
      }
    } else if (view.kind === 'truncated') {
      root.appendChild(el('div', '結果が大きすぎて ChatGPT に表示されませんでした。', 'font-weight:600'));
      if (typeof view.designId === 'string' && view.designId) {
        root.appendChild(button('読み直す', recover));
        // 1 つのホストの結果につき 1 回だけ自動で取り直す（失敗しても繰り返さない）
        if (!busy && autoRecovered !== shownHostKey && typeof api().callTool === 'function') {
          autoRecovered = shownHostKey;
          setTimeout(recover, 0);
        }
      } else {
        root.appendChild(el('div', '会話で「もう一度開いて」と依頼してください。', 'color:#6b7280'));
      }
    } else {
      root.appendChild(el('div', '現在のテンプレート', 'font-weight:600'));
      renderImages(root);
      renderTextEditor(root);
    }
    if (busy) root.appendChild(el('div', '処理中…', 'color:#6b7280;margin-top:8px'));
    if (message) root.appendChild(el('div', message, 'margin-top:8px;white-space:pre-wrap;color:#111'));
  }

  render();
  // openai:set_globals は toolOutput だけでなく widgetState・displayMode・theme などが変わる
  // たびに来る（setWidgetState や全画面への切り替えでも来る）。ウィジェットの中で作った
  // 状態（変更案・結果不明のときに残した executionId）を元のツール結果で上書きしないよう、
  // view を作り直すのは「ホストのツール結果から作った view のまま」か「ホストのツール結果
  // 自体が変わった」ときだけにする。それ以外は描き直すだけ
  function onHostChange() {
    var key = hostOutputKey();
    if (viewFromHost || key !== shownHostKey) {
      var next = restoreSettled(fromResult(api().toolOutput, api().toolResponseMetadata, api().toolInput));
      if (next) {
        if (key !== shownHostKey) drafts = {};
        view = next;
        viewFromHost = true;
        shownHostKey = key;
      }
    }
    render();
  }
  window.addEventListener('openai:set_globals', onHostChange);
  // MCP Apps はツールの入力・結果を ui/notifications/tool-input / tool-result で届ける
  bridge.subscribe(onHostChange);
})();
</script>`;

/** 中身が変わると変わる URI（ChatGPT の widget キャッシュを更新させるため。widget-uri.ts） */
export const DESIGN_EDITOR_WIDGET_URI = versionedWidgetUri(
  'design-editor',
  DESIGN_EDITOR_WIDGET_HTML,
);
