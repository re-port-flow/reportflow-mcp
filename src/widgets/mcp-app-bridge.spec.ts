import { runInNewContext, Script } from 'node:vm';
import { DESIGN_EDITOR_WIDGET_HTML } from './design-editor';
import {
  MCP_APP_BRIDGE_JS,
  MCP_APP_INITIALIZE_TIMEOUT_MS,
  MCP_APP_LINK_TIMEOUT_MS,
  MCP_APP_PROTOCOL_VERSION,
  MCP_APP_REQUEST_TIMEOUT_MS,
} from './mcp-app-bridge';
import { TEMPLATE_LIST_WIDGET_HTML } from './template-list';

/**
 * MCP Apps のブリッジ（PRJ-3-2694）を、widget の埋め込みスクリプトを実際に動かして確かめる。
 *
 * ChatGPT は widget から `ui/initialize` が来ないと `[sandbox] MCP app initialization
 * timed out` で止まる（2026-11-08 stg で発生）。メッセージの形は modelcontextprotocol/ext-apps
 * の `src/app.ts` / `src/spec.types.ts` に合わせてある。ホスト（親ウィンドウ）は偽物で、
 * `postMessage` の中身を記録し、`message` イベントを手で流す。
 */

type Listener = (event?: unknown) => void;
type Json = Record<string, unknown>;

class FakeElement {
  children: FakeElement[] = [];
  style = { cssText: '' };
  attributes: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  disabled = false;
  type = '';
  rows = 0;
  href = '';
  target = '';
  rel = '';
  private _text = '';
  private _value = '';

  constructor(readonly tag: string) {}

  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }
  setAttribute(name: string, value: string): void {
    this.attributes[name] = String(value);
  }
  addEventListener(name: string, fn: Listener): void {
    (this.listeners[name] ??= []).push(fn);
  }
  set innerHTML(_value: string) {
    this.children = [];
    this._text = '';
  }
  get textContent(): string {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    this.children = [];
    this._text = value;
  }
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v).replace(/\r\n?/g, '\n');
  }
  *walk(): Generator<FakeElement> {
    for (const c of this.children) {
      yield c;
      yield* c.walk();
    }
  }
}

const scriptOf = (html: string): string => {
  const match = /<script>([\s\S]*)<\/script>/.exec(html);
  if (!match) throw new Error('script が無い');
  return match[1];
};

const flush = async (): Promise<void> => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

/** 親ウィンドウ（MCP Apps のホスト）を偽物にして widget を起動する */
const mount = (html: string, rootId: string, openai?: Json) => {
  const root = new FakeElement('div');
  const sent: Json[] = [];
  let executionSeq = 0;
  const windowListeners: Record<string, Listener[]> = {};
  const parent = {
    postMessage: (message: Json, targetOrigin: string) => {
      expect(targetOrigin).toBe('*');
      sent.push(JSON.parse(JSON.stringify(message)));
    },
  };
  // 高さは widget の中身の要素の下端で測る（documentElement.scrollHeight は使わない）
  const documentElement = { scrollHeight: 999 };
  (
    root as unknown as { getBoundingClientRect: () => { bottom: number } }
  ).getBoundingClientRect = () => ({
    bottom: 321,
  });
  const window: Json = {
    parent,
    innerWidth: 640,
    // 呼ぶたびに別の値を返す（同じ値だと executionId を作り直したかを見分けられない）
    crypto: { randomUUID: () => `exec-${++executionSeq}` },
    // 呼び出し時点の setTimeout を渡す（jest の偽タイマーを使うテストのため）
    setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
    clearTimeout: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
    addEventListener: (name: string, fn: Listener) => {
      (windowListeners[name] ??= []).push(fn);
    },
    open: jest.fn(() => ({})),
    ...(openai ? { openai } : {}),
  };
  const document = {
    documentElement,
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) => (id === rootId ? root : null),
  };
  window['document'] = document;
  runInNewContext(scriptOf(html), {
    window,
    document,
    Uint8Array,
    Promise,
    setTimeout,
  });

  /** ホストから widget へメッセージを送る（source を指定しなければ親） */
  const deliver = (data: Json, source: unknown = parent) =>
    windowListeners['message']?.forEach((fn) => fn({ source, data }));
  const request = (method: string) => sent.find((m) => m['method'] === method);
  /** widget の初期化に応答する */
  const initialize = async () => {
    const init = request('ui/initialize');
    deliver({
      jsonrpc: '2.0',
      id: init?.['id'],
      result: {
        protocolVersion: MCP_APP_PROTOCOL_VERSION,
        hostInfo: { name: 'chatgpt', version: 'test' },
        hostCapabilities: {},
        hostContext: {},
      },
    });
    await flush();
  };
  const buttons = () => [...root.walk()].filter((e) => e.tag === 'button');
  const click = async (label: string) => {
    const target = buttons().find((b) => b.textContent === label);
    if (!target) throw new Error(`ボタン「${label}」が無い`);
    target.listeners['click']?.forEach((fn) => fn());
    await flush();
  };
  return {
    root,
    sent,
    deliver,
    request,
    initialize,
    click,
    window,
    buttons: () => buttons(),
    text: () => root.textContent,
    textareas: () => [...root.walk()].filter((e) => e.tag === 'textarea'),
  };
};

const currentView = {
  view: 'current',
  designId: 'd1',
  version: 3,
  revision: 'rev-1',
  pages: [
    { id: 'p1', objects: [{ id: 'o1', objectType: 'text', text: '請求書' }] },
  ],
};

describe('MCP Apps ブリッジ (PRJ-3-2694)', () => {
  it('ブリッジ単体が JavaScript として構文解析できる', () => {
    expect(() => new Script(MCP_APP_BRIDGE_JS)).not.toThrow();
  });

  it.each([
    ['design-editor', DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor'],
    ['template-list', TEMPLATE_LIST_WIDGET_HTML, 'reportflow-templates'],
  ])(
    '%s: 起動時に ui/initialize を送り、応答の後で initialized と大きさを送る',
    async (name, html, rootId) => {
      const w = mount(html, rootId);
      // 応答前に送るのは ui/initialize だけ（ホストは initialized まで何も送らない）
      expect(w.sent).toEqual([
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'ui/initialize',
          params: {
            appInfo: { name: `reportflow-${name}`, version: '1.0.0' },
            appCapabilities: {},
            protocolVersion: '2026-01-26',
          },
        },
      ]);
      await w.initialize();
      expect(w.sent.slice(1)).toEqual([
        { jsonrpc: '2.0', method: 'ui/notifications/initialized' },
        {
          jsonrpc: '2.0',
          method: 'ui/notifications/size-changed',
          params: { width: 640, height: 321 },
        },
      ]);
    },
  );

  it('高さは widget の中身の要素の下端で測る（documentElement.scrollHeight は使わない）', async () => {
    const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
    await w.initialize();
    const size = w.sent.find(
      (m) => m['method'] === 'ui/notifications/size-changed',
    );
    // documentElement.scrollHeight（999）はビューポートの高さを下回らないので使わない
    expect(size?.['params']).toEqual({ width: 640, height: 321 });
  });

  it('design-editor: ui/notifications/tool-result の structuredContent と _meta で描画する', async () => {
    const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
    expect(w.text()).toContain('テンプレートを読み込めませんでした');
    await w.initialize();
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-input',
      params: { arguments: { designId: 'd1' } },
    });
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: currentView, content: [], _meta: {} },
    });
    expect(w.text()).toContain('現在のテンプレート');
    expect(w.textareas()[0].value).toBe('請求書');
  });

  // レビュー指摘 (reportflow-mcp#245): 前の呼び出しの切り詰められていない結果がブリッジに
  // 残ったまま、次の呼び出しの window.openai の結果が切り詰められると、古い結果を表示していた
  it('design-editor: 新しい tool-input が届いたら、前の呼び出しのブリッジの結果を使わない', async () => {
    const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor', {
      toolOutput: { truncated: true, original_bytes: 1048532 },
    });
    await w.initialize();
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: currentView, content: [], _meta: {} },
    });
    expect(w.text()).toContain('現在のテンプレート');
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-input',
      params: { arguments: { designId: 'd1' } },
    });
    expect(w.text()).not.toContain('現在のテンプレート');
    expect(w.text()).toContain(
      '結果が大きすぎて ChatGPT に表示されませんでした',
    );
    // 古い結果ではなく、今の呼び出しの入力で 1 回だけ取り直す
    await new Promise((r) => setTimeout(r, 0));
    const calls = w.sent.filter((m) => m['method'] === 'tools/call');
    expect(calls).toHaveLength(1);
    expect(calls[0]['params']).toEqual({
      name: 'open_design_editor',
      arguments: { designId: 'd1' },
    });
  });

  // PRJ-3-2707: 2026-11-09 stg の ChatGPT で、ツール結果が content と _meta だけで届いた
  // （診断「tool-result{content,_meta} / window.openai=あり(toolOutput=なし)」）
  describe('structuredContent が届かず _meta だけが届く (PRJ-3-2707)', () => {
    it('design-editor: tool-result の _meta に重ねた表示内容で描画する', async () => {
      const w = mount(
        DESIGN_EDITOR_WIDGET_HTML,
        'reportflow-design-editor',
        {},
      );
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          content: [{ type: 'text', text: 'ok' }],
          _meta: { 'reportflow/view': currentView },
        },
      });
      expect(w.text()).toContain('現在のテンプレート');
      expect(w.textareas()[0].value).toBe('請求書');
    });

    it('design-editor: window.openai.toolResponseMetadata に重ねた表示内容で描画する', () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor', {
        toolOutput: null,
        toolResponseMetadata: { 'reportflow/view': currentView },
      });
      expect(w.text()).toContain('現在のテンプレート');
    });

    it('design-editor: tools/call の結果も _meta から読む', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { _meta: { 'reportflow/view': currentView } },
      });
      w.textareas()[0].value = '御請求書';
      await w.click('変更をプレビュー');
      w.deliver({
        jsonrpc: '2.0',
        id: 2,
        result: {
          content: [{ type: 'text', text: 'ok' }],
          _meta: {
            'reportflow/view': {
              view: 'proposal',
              designId: 'd1',
              version: 3,
              baseRevision: 'rev-1',
              proposalToken: 'v1.t',
            },
          },
        },
      });
      await flush();
      expect(w.text()).toContain('変更案（まだ反映されていません）');
    });

    it('design-editor: structuredContent があればそちらを使う', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: currentView,
          _meta: {
            'reportflow/view': { ...currentView, view: 'error', message: 'x' },
          },
        },
      });
      expect(w.text()).toContain('現在のテンプレート');
    });

    it('診断に tool-result の _meta のキー名も出す（値は出さない）', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          content: [],
          _meta: { 'openai/widgetSessionId': 'secret-value' },
        },
      });
      expect(w.text()).toContain(
        'tool-result{content,_meta _meta:openai/widgetSessionId}',
      );
      expect(w.text()).not.toContain('secret-value');
    });

    it('template-list: tool-result の _meta に重ねた results でカードを描く', async () => {
      const w = mount(TEMPLATE_LIST_WIDGET_HTML, 'reportflow-templates');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          content: [],
          _meta: {
            'reportflow/view': {
              results: [
                { id: 't1', title: '請求書', url: 'https://example.com/t1' },
              ],
            },
          },
        },
      });
      expect(w.text()).toContain('請求書');
      expect(w.text()).not.toContain('診断:');
    });
  });

  it('design-editor: window.openai が無いと tools/call で preview を呼び、結果で描画し直す', async () => {
    const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
    await w.initialize();
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: currentView },
    });
    w.textareas()[0].value = '御請求書';
    await w.click('変更をプレビュー');
    const call = w.request('tools/call');
    expect(call).toEqual({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'preview_design_changes',
        arguments: {
          designId: 'd1',
          batch: {
            schemaVersion: 2,
            operations: [
              {
                kind: 'update_object',
                pageId: 'p1',
                objectId: 'o1',
                patch: { text: '御請求書' },
              },
            ],
          },
        },
      },
    });
    w.deliver({
      jsonrpc: '2.0',
      id: 2,
      result: {
        structuredContent: {
          view: 'proposal',
          designId: 'd1',
          version: 3,
          baseRevision: 'rev-1',
          proposalToken: 'v1.t',
        },
        content: [{ type: 'text', text: 'ok' }],
      },
    });
    await flush();
    expect(w.text()).toContain('変更案（まだ反映されていません）');
  });

  it('design-editor: tools/call のエラー応答は「通信に失敗しました」として出す', async () => {
    const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
    await w.initialize();
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: { structuredContent: currentView },
    });
    w.textareas()[0].value = '御請求書';
    await w.click('変更をプレビュー');
    w.deliver({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32000, message: 'boom' },
    });
    await flush();
    expect(w.text()).toContain('通信に失敗しました: boom');
  });

  it('design-editor: window.openai に値があればそちらを優先する（ブリッジは初期化だけ）', async () => {
    const callTool = jest.fn();
    const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor', {
      toolOutput: currentView,
      toolInput: { designId: 'd1' },
      callTool,
    });
    expect(w.text()).toContain('現在のテンプレート');
    expect(w.request('ui/initialize')).toBeDefined();
    await w.initialize();
    w.textareas()[0].value = '御請求書';
    callTool.mockReturnValue(new Promise(() => {}));
    await w.click('変更をプレビュー');
    expect(callTool).toHaveBeenCalledWith(
      'preview_design_changes',
      expect.objectContaining({ designId: 'd1' }),
    );
    expect(w.request('tools/call')).toBeUndefined();
  });

  it('design-editor: openExternal が無いと ui/open-link で開く', async () => {
    const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
    await w.initialize();
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          ...currentView,
          editorUrl: 'https://stg.re-port-flow.com/e/d1',
        },
      },
    });
    await w.click('ReportFlow で開く');
    expect(w.request('ui/open-link')?.['params']).toEqual({
      url: 'https://stg.re-port-flow.com/e/d1',
    });
    expect(w.window['open']).not.toHaveBeenCalled();
  });

  describe('ホストが応答しないとき・断ったとき (reportflow-mcp#210 の指摘)', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    const withView = () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor', {
        toolOutput: {
          ...currentView,
          editorUrl: 'https://stg.re-port-flow.com/e/d1',
        },
        toolInput: { designId: 'd1' },
      });
      w.textareas()[0].value = '御請求書';
      return w;
    };

    it('初期化に応答が無いと、時間切れで「処理中…」から戻り理由を出す', async () => {
      jest.useFakeTimers();
      const w = withView();
      await w.click('変更をプレビュー');
      expect(w.text()).toContain('処理中…');
      jest.advanceTimersByTime(MCP_APP_INITIALIZE_TIMEOUT_MS);
      await flush();
      expect(w.text()).not.toContain('処理中…');
      expect(w.text()).toContain(
        '通信に失敗しました: ホストから応答がありませんでした（ui/initialize）',
      );
      expect(w.buttons().every((b) => !b.disabled)).toBe(true);
      // 遅れて初期化の応答が届いたら initialized を送る（初期化は諦めない）。時間切れに
      // なった呼び出しは動かさない（tools/call は送らない）
      w.deliver({ jsonrpc: '2.0', id: 1, result: {} });
      await flush();
      expect(w.request('ui/notifications/initialized')).toBeDefined();
      expect(w.request('tools/call')).toBeUndefined();
    });

    it('初期化の応答が上限より遅れても、そのあと届いたツール結果で描画する', async () => {
      jest.useFakeTimers();
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      jest.advanceTimersByTime(MCP_APP_INITIALIZE_TIMEOUT_MS * 3);
      await flush();
      expect(w.request('ui/notifications/initialized')).toBeUndefined();
      await w.initialize();
      expect(w.request('ui/notifications/initialized')).toBeDefined();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: currentView },
      });
      expect(w.text()).toContain('現在のテンプレート');
      // 初期化の後の呼び出しは時間切れにならず送られる
      w.textareas()[0].value = '御請求書';
      await w.click('変更をプレビュー');
      expect(w.request('tools/call')).toBeDefined();
    });

    it('tools/call に応答が無いと、時間切れで「処理中…」から戻る', async () => {
      jest.useFakeTimers();
      const w = withView();
      await w.initialize();
      // 初期化で描き直されるので、入力はその後にする
      w.textareas()[0].value = '御請求書';
      await w.click('変更をプレビュー');
      expect(w.request('tools/call')).toBeDefined();
      jest.advanceTimersByTime(MCP_APP_REQUEST_TIMEOUT_MS - 1);
      await flush();
      expect(w.text()).toContain('処理中…');
      jest.advanceTimersByTime(1);
      await flush();
      expect(w.text()).toContain(
        '通信に失敗しました: ホストから応答がありませんでした（tools/call）',
      );
    });

    it('応答が届けば時間切れにしない', async () => {
      jest.useFakeTimers();
      const w = withView();
      await w.initialize();
      jest.advanceTimersByTime(MCP_APP_INITIALIZE_TIMEOUT_MS * 2);
      w.textareas()[0].value = '御請求書';
      await w.click('変更をプレビュー');
      expect(w.request('tools/call')).toBeDefined();
    });

    it.each([
      ['エラー応答', { error: { code: -32000, message: 'denied' } }],
      ['isError の結果', { result: { isError: true } }],
    ])('ui/open-link が %s ならブラウザで開く', async (_label, reply) => {
      const w = withView();
      await w.initialize();
      await w.click('ReportFlow で開く');
      const req = w.request('ui/open-link');
      expect(req).toBeDefined();
      expect(w.window['open']).not.toHaveBeenCalled();
      w.deliver({ jsonrpc: '2.0', id: req?.['id'], ...reply });
      await flush();
      expect(w.window['open']).toHaveBeenCalledWith(
        'https://stg.re-port-flow.com/e/d1',
        '_blank',
      );
    });

    it('ui/open-link が時間切れなら、ブラウザでは開かず URL だけを出す（二重に開かない）', async () => {
      jest.useFakeTimers();
      const w = withView();
      await w.initialize();
      await w.click('ReportFlow で開く');
      expect(w.request('ui/open-link')).toBeDefined();
      jest.advanceTimersByTime(MCP_APP_LINK_TIMEOUT_MS - 1);
      await flush();
      expect(w.text()).not.toContain('次の URL');
      jest.advanceTimersByTime(1);
      await flush();
      expect(w.window['open']).not.toHaveBeenCalled();
      expect(w.text()).toContain(
        '開いたかを確かめられませんでした。開いていなければ次の URL を開いてください: https://stg.re-port-flow.com/e/d1',
      );
    });

    it('初期化が済む前の「ReportFlow で開く」は、クリックの中ですぐブラウザで開く', () => {
      const w = withView();
      const target = w
        .buttons()
        .find((b) => b.textContent === 'ReportFlow で開く');
      // await しない（クリックの同期処理の中で開いたことを見る。ポップアップを止められないため）
      target?.listeners['click']?.forEach((fn) => fn());
      expect(w.window['open']).toHaveBeenCalledTimes(1);
      expect(w.request('ui/open-link')).toBeUndefined();
    });

    it('window.openai.openExternal（同期で undefined を返す）のときはブラウザで二重に開かない', async () => {
      const openExternal = jest.fn(() => undefined);
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor', {
        toolOutput: {
          ...currentView,
          editorUrl: 'https://stg.re-port-flow.com/e/d1',
        },
        openExternal,
      });
      await w.initialize();
      await w.click('ReportFlow で開く');
      expect(openExternal).toHaveBeenCalledWith({
        href: 'https://stg.re-port-flow.com/e/d1',
      });
      expect(w.window['open']).not.toHaveBeenCalled();
      expect(w.request('ui/open-link')).toBeUndefined();
    });

    it('ui/open-link が成功ならブラウザでは開かない', async () => {
      const w = withView();
      await w.initialize();
      await w.click('ReportFlow で開く');
      w.deliver({
        jsonrpc: '2.0',
        id: w.request('ui/open-link')?.['id'],
        result: {},
      });
      await flush();
      expect(w.window['open']).not.toHaveBeenCalled();
    });

    it('ブラウザで開けたら opener を切り、「開けませんでした」は出さない', async () => {
      const opened: { opener: unknown } = { opener: 'widget' };
      const w = withView();
      (w.window['open'] as jest.Mock).mockReturnValue(opened);
      await w.initialize();
      await w.click('ReportFlow で開く');
      w.deliver({
        jsonrpc: '2.0',
        id: w.request('ui/open-link')?.['id'],
        error: { code: -32000, message: 'denied' },
      });
      await flush();
      expect(opened.opener).toBeNull();
      expect(w.text()).not.toContain('開けませんでした');
    });

    it('ブラウザでも開けなければ URL を出す', async () => {
      const w = withView();
      (w.window['open'] as jest.Mock).mockReturnValue(null);
      await w.initialize();
      await w.click('ReportFlow で開く');
      w.deliver({
        jsonrpc: '2.0',
        id: w.request('ui/open-link')?.['id'],
        error: { code: -32000, message: 'denied' },
      });
      await flush();
      expect(w.text()).toContain(
        '開けませんでした。次の URL を開いてください: https://stg.re-port-flow.com/e/d1',
      );
    });

    it('初期化が済むまで「全画面で編集」を出さず、済んだら出す（送っていない要求を時間切れにしない）', async () => {
      jest.useFakeTimers();
      const w = withView();
      expect(w.buttons().map((b) => b.textContent)).not.toContain(
        '全画面で編集',
      );
      jest.advanceTimersByTime(MCP_APP_INITIALIZE_TIMEOUT_MS);
      await flush();
      expect(w.request('ui/request-display-mode')).toBeUndefined();
      expect(w.text()).not.toContain(
        '全画面に切り替わったかを確かめられませんでした',
      );
      await w.initialize();
      expect(w.buttons().map((b) => b.textContent)).toContain('全画面で編集');
    });

    it('全画面への切り替えが時間切れなら、失敗とは言い切らない', async () => {
      jest.useFakeTimers();
      const w = withView();
      await w.initialize();
      await w.click('全画面で編集');
      jest.advanceTimersByTime(MCP_APP_INITIALIZE_TIMEOUT_MS);
      await flush();
      expect(w.text()).toContain(
        '全画面に切り替わったかを確かめられませんでした。',
      );
    });

    it('全画面への切り替えを断られたら理由を出す（未処理の reject にしない）', async () => {
      const w = withView();
      await w.initialize();
      await w.click('全画面で編集');
      const req = w.request('ui/request-display-mode');
      expect(req?.['params']).toEqual({ mode: 'fullscreen' });
      w.deliver({
        jsonrpc: '2.0',
        id: req?.['id'],
        error: { code: -32000, message: 'no' },
      });
      await flush();
      expect(w.text()).toContain('全画面に切り替えられませんでした。');
    });
  });

  describe('ウィジェットでの編集をモデルに伝える (PRJ-3-2694)', () => {
    const toPreview = async (text: string) => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: currentView },
      });
      w.textareas()[0].value = text;
      await w.click('変更をプレビュー');
      const call = w.request('tools/call');
      w.deliver({
        jsonrpc: '2.0',
        id: call?.['id'],
        result: {
          structuredContent: {
            view: 'proposal',
            designId: 'd1',
            version: 3,
            baseRevision: 'rev-1',
            proposalToken: 'v1.t',
          },
        },
      });
      await flush();
      return w;
    };
    const contexts = (w: ReturnType<typeof mount>) =>
      w.sent.filter((m) => m['method'] === 'ui/update-model-context');

    it('プレビューしたら、変えたオブジェクトと文言を ui/update-model-context で伝える', async () => {
      const w = await toPreview('御請求書');
      const [ctx] = contexts(w);
      expect(ctx?.['params']).toEqual({
        content: [
          {
            type: 'text',
            text: expect.stringContaining(
              'open_design_editor で最新の状態を読み直して',
            ),
          },
        ],
        structuredContent: {
          source: 'reportflow-design-editor',
          designId: 'd1',
          version: 3,
          revision: 'rev-1',
          lastAction: 'previewed',
          changes: [
            {
              kind: 'update_object',
              pageId: 'p1',
              objectId: 'o1',
              text: '御請求書',
            },
          ],
          omittedChanges: 0,
        },
      });
      const text = (ctx?.['params'] as { content: Array<{ text: string }> })
        .content[0].text;
      expect(text).toContain(
        'テンプレート d1 の変更案を作りました（まだ反映していません）',
      );
      expect(text).toContain('p1/o1 の文言を「御請求書」に変更');
      // トークンはモデルに渡さない
      expect(JSON.stringify(ctx)).not.toContain('v1.t');
    });

    it('適用したら、反映後の revision と変えた内容を伝える', async () => {
      const w = await toPreview('御請求書');
      await w.click('適用');
      const apply = w.sent.filter((m) => m['method'] === 'tools/call')[1];
      w.deliver({
        jsonrpc: '2.0',
        id: apply?.['id'],
        result: { structuredContent: { view: 'applied', revision: 'rev-2' } },
      });
      await flush();
      const last = contexts(w).at(-1)?.['params'] as {
        structuredContent: Record<string, unknown>;
      };
      expect(last.structuredContent).toMatchObject({
        lastAction: 'applied',
        revision: 'rev-2',
        changes: [{ objectId: 'o1', text: '御請求書' }],
      });
    });

    // PRJ-3-2707: 適用の callTool の結果が structuredContent なしで _meta だけ届く場合
    it('適用の結果が _meta だけでも、反映したと扱い読み直す', async () => {
      const w = await toPreview('御請求書');
      await w.click('適用');
      const apply = w.sent.filter((m) => m['method'] === 'tools/call')[1];
      w.deliver({
        jsonrpc: '2.0',
        id: apply?.['id'],
        result: {
          content: [{ type: 'text', text: 'ok' }],
          _meta: { 'reportflow/view': { view: 'applied', revision: 'rev-2' } },
        },
      });
      await flush();
      const last = contexts(w).at(-1)?.['params'] as {
        structuredContent: Record<string, unknown>;
      };
      expect(last.structuredContent).toMatchObject({
        lastAction: 'applied',
        revision: 'rev-2',
      });
      // 反映後に読み直す（open_design_editor）。その結果も _meta だけで描画する
      const reload = w.sent.filter((m) => m['method'] === 'tools/call')[2];
      expect((reload?.['params'] as { name: string } | undefined)?.name).toBe(
        'open_design_editor',
      );
      w.deliver({
        jsonrpc: '2.0',
        id: reload?.['id'],
        result: {
          content: [{ type: 'text', text: 'ok' }],
          _meta: {
            'reportflow/view': { ...currentView, revision: 'rev-2' },
          },
        },
      });
      await flush();
      expect(w.text()).toContain('変更を反映しました。');
      expect(w.buttons().some((b) => b.textContent === '適用')).toBe(false);
    });

    it('反映されたか不明な失敗が _meta だけで届いても、同じ executionId で再送できる', async () => {
      const w = await toPreview('御請求書');
      await w.click('適用');
      const calls = () => w.sent.filter((m) => m['method'] === 'tools/call');
      const first = calls()[1];
      w.deliver({
        jsonrpc: '2.0',
        id: first?.['id'],
        result: {
          isError: true,
          content: [{ type: 'text', text: 'エラー: 反映されたか分かりません' }],
          _meta: {
            'reportflow/view': {
              view: 'apply_failed',
              designId: 'd1',
              outcomeUnknown: true,
            },
          },
        },
      });
      await flush();
      expect(w.text()).toContain('反映されたか分かりません');
      await w.click('適用');
      const second = calls()[2];
      const idOf = (m: unknown) =>
        (m as { params: { arguments: { executionId: string } } }).params
          .arguments.executionId;
      expect(idOf(second)).toBe(idOf(first));
    });

    it('破棄したら、反映していないことを伝える', async () => {
      const w = await toPreview('御請求書');
      await w.click('破棄');
      const last = contexts(w).at(-1)?.['params'] as {
        content: Array<{ text: string }>;
        structuredContent: Record<string, unknown>;
      };
      expect(last.structuredContent['lastAction']).toBe('discarded');
      expect(last.content[0].text).toContain(
        '変更案を破棄しました（反映していません）',
      );
    });

    it('文言は 200 字で切り、「…」と textTruncated・本文の注記で全文ではないことを示す', async () => {
      const w = await toPreview('あ'.repeat(250));
      const ctx = contexts(w)[0]?.['params'] as {
        content: Array<{ text: string }>;
        structuredContent: { changes: Array<Record<string, unknown>> };
      };
      expect(ctx.structuredContent.changes[0]).toMatchObject({
        text: 'あ'.repeat(200) + '…',
        textTruncated: true,
      });
      expect(ctx.content[0].text).toContain('（先頭 200 字。全文ではない）');
    });

    it('200 字ちょうどは切らない（印も付けない）', async () => {
      const w = await toPreview('あ'.repeat(200));
      const ctx = contexts(w)[0]?.['params'] as {
        structuredContent: { changes: Array<Record<string, unknown>> };
      };
      expect(ctx.structuredContent.changes[0]['text']).toBe('あ'.repeat(200));
      expect(ctx.structuredContent.changes[0]['textTruncated']).toBeUndefined();
    });

    /** ホストのツール結果が変更案（batch はツール入力）の状態で「破棄」して、送った要約を返す */
    const discardHostProposal = async (operations: unknown[]) => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: {
          arguments: {
            designId: 'd1',
            batch: { schemaVersion: 2, operations },
          },
        },
      });
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: {
            view: 'proposal',
            designId: 'd1',
            version: 3,
            baseRevision: 'rev-1',
            proposalToken: 'v1.t',
          },
        },
      });
      await w.click('破棄');
      return contexts(w).at(-1)?.['params'] as {
        content: Array<{ text: string }>;
        structuredContent: { changes: unknown[]; omittedChanges: number };
      };
    };

    // PRJ-3-3125: 以前は update_parameter が操作の直下に key を持つ形で書いていたが、core の操作は
    // update_parameter / delete_parameter が parameterId、add_parameter が parameter.key を持つ
    // （report-flow-core agent-ops/validate.ts の OPERATION_FIELDS）。実際の形で固定し直す
    it('識別子の無い操作は種類だけ、parameter 系は parameterId か parameter.key を書く（undefined を書かない）', async () => {
      const ctx = await discardHostProposal([
        { kind: 'add_page' },
        { kind: 'add_object', pageId: 'p1', object: { objectType: 'text' } },
        {
          kind: 'add_parameter',
          ref: '$tel',
          parameter: { key: 'customerTel', type: 'string' },
        },
        {
          kind: 'update_parameter',
          parameterId: 'e1',
          patch: { label: '顧客' },
        },
        { kind: 'delete_parameter', parameterId: 'e2' },
      ]);
      const text = ctx.content[0].text;
      expect(text).not.toContain('undefined');
      expect(text).toContain('- add_page を実行');
      expect(text).toContain('- p1 に add_object を実行');
      expect(text).toContain('- customerTel に add_parameter を実行');
      expect(text).toContain('- e1 に update_parameter を実行（label を変更）');
      expect(text).toContain('- e2 に delete_parameter を実行');
      expect(ctx.structuredContent.changes).toEqual([
        { kind: 'add_page' },
        { kind: 'add_object', pageId: 'p1' },
        { kind: 'add_parameter', key: 'customerTel' },
        { kind: 'update_parameter', parameterId: 'e1', fields: ['label'] },
        { kind: 'delete_parameter', parameterId: 'e2' },
      ]);
    });

    it('上限（50 件）を超えた操作は件数を omittedChanges と本文で伝える', async () => {
      const ctx = await discardHostProposal(
        Array.from({ length: 53 }, (_, i) => ({
          kind: 'delete_object',
          pageId: 'p1',
          objectId: `o${i}`,
        })),
      );
      expect(ctx.structuredContent.changes).toHaveLength(50);
      expect(ctx.structuredContent.omittedChanges).toBe(3);
      expect(ctx.content[0].text).toContain('- ほか 3 件（省略）');
    });

    it('window.openai があれば widgetState の modelContent にも同じ内容を入れる', async () => {
      const setWidgetState = jest.fn();
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor', {
        toolOutput: currentView,
        toolInput: { designId: 'd1' },
        setWidgetState,
        callTool: jest.fn(() =>
          Promise.resolve({
            structuredContent: {
              view: 'proposal',
              designId: 'd1',
              version: 3,
              baseRevision: 'rev-1',
              proposalToken: 'v1.t',
            },
          }),
        ),
      });
      w.textareas()[0].value = '御請求書';
      await w.click('変更をプレビュー');
      // Apps SDK の構造化した widgetState（識別子は privateContent）
      expect(setWidgetState).toHaveBeenCalledWith({
        modelContent: expect.stringContaining(
          'p1/o1 の文言を「御請求書」に変更',
        ),
        privateContent: expect.objectContaining({
          designId: 'd1',
          lastAction: 'previewed',
        }),
      });
    });
  });

  describe('データが届かないときの診断 (PRJ-3-2707)', () => {
    it('初期化の前は init=pending と「メッセージ受信なし」を出す', () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      expect(w.text()).toContain('テンプレートを読み込めませんでした');
      expect(w.text()).toContain('診断: init=pending / メッセージ受信なし');
      expect(w.text()).toContain('window.openai=なし');
    });

    it('初期化の後に tool-input だけ届いたら、届いたものを順に出す', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: { arguments: { designId: 'd1' } },
      });
      expect(w.text()).toContain('init=ok');
      expect(w.text()).toContain('応答#1 → tool-input');
    });

    it('想定と違う形の tool-result はキー名を出す（値は出さない）', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          result: {
            structuredContent: { view: 'current', secret: '御請求書' },
          },
        },
      });
      expect(w.text()).toContain('テンプレートを読み込めませんでした');
      expect(w.text()).toContain('tool-result{result}');
      expect(w.text()).not.toContain('御請求書');
    });

    it('親以外のフレームから来たメッセージは使わないが、診断には残す', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver(
        {
          jsonrpc: '2.0',
          method: 'ui/notifications/tool-result',
          params: { structuredContent: currentView },
        },
        { other: true },
      );
      // 他のフレームのメッセージは描き直しを起こさない。親からの次のメッセージで診断が反映される
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: { arguments: { designId: 'd1' } },
      });
      expect(w.text()).toContain('テンプレートを読み込めませんでした');
      expect(w.text()).toContain(
        '他のフレームから:ui/notifications/tool-result',
      );
    });

    it('表示した後に他のフレームからメッセージが来ても描き直さない（編集欄を作り直さない）', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      await w.initialize();
      w.deliver({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: { structuredContent: currentView },
      });
      const before = w.textareas()[0];
      for (let i = 0; i < 5; i += 1) {
        w.deliver(
          {
            jsonrpc: '2.0',
            method: 'ui/notifications/tool-result',
            params: {},
          },
          { other: true },
        );
      }
      expect(w.textareas()[0]).toBe(before);
    });

    it('他のフレームの記録は 3 件まで、メソッド名は 64 字までに切る', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      const long = 'x'.repeat(200);
      for (let i = 0; i < 5; i += 1) {
        w.deliver({ jsonrpc: '2.0', method: long }, { other: true });
      }
      // 描き直しのきっかけ（初期化の応答）で診断が更新される
      await w.initialize();
      const text = w.text();
      expect(text.split('他のフレームから:').length - 1).toBe(3);
      expect(text).toContain('他のフレームから:' + 'x'.repeat(64));
      expect(text).not.toContain('x'.repeat(65));
    });

    it('初期化がエラーで返ったら init=error を出す', async () => {
      const w = mount(DESIGN_EDITOR_WIDGET_HTML, 'reportflow-design-editor');
      w.deliver({
        jsonrpc: '2.0',
        id: 1,
        error: { code: -32602, message: 'Unsupported protocol version' },
      });
      await flush();
      expect(w.text()).toContain('init=error(Unsupported protocol version)');
    });

    it('template-list もツール結果が届かなければ診断を出す', () => {
      const w = mount(TEMPLATE_LIST_WIDGET_HTML, 'reportflow-templates');
      expect(w.text()).toContain('診断: init=pending');
    });
  });

  it('template-list: ui/notifications/tool-result の results でカードを描く', async () => {
    const w = mount(TEMPLATE_LIST_WIDGET_HTML, 'reportflow-templates');
    await w.initialize();
    w.deliver({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-result',
      params: {
        structuredContent: {
          results: [
            { id: 't1', title: '請求書', url: 'https://example.com/t1' },
          ],
        },
      },
    });
    expect(w.text()).toContain('請求書');
    expect(w.text()).toContain('ID: t1');
  });

  it('親ウィンドウ以外からのメッセージは受けない', async () => {
    const w = mount(TEMPLATE_LIST_WIDGET_HTML, 'reportflow-templates');
    await w.initialize();
    w.deliver(
      {
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-result',
        params: {
          structuredContent: { results: [{ id: 'evil', title: '偽物' }] },
        },
      },
      { other: true },
    );
    expect(w.text()).not.toContain('偽物');
  });

  it('ホストからの ping には空の結果、未対応の要求には -32601 を返す', async () => {
    const w = mount(TEMPLATE_LIST_WIDGET_HTML, 'reportflow-templates');
    await w.initialize();
    w.deliver({ jsonrpc: '2.0', id: 'h1', method: 'ping' });
    w.deliver({ jsonrpc: '2.0', id: 'h2', method: 'ui/unknown' });
    expect(w.sent).toContainEqual({ jsonrpc: '2.0', id: 'h1', result: {} });
    expect(w.sent).toContainEqual({
      jsonrpc: '2.0',
      id: 'h2',
      error: { code: -32601, message: 'Method not found' },
    });
  });

  it('親ウィンドウが無い環境では何も送らず、従来どおり window.openai だけで動く', () => {
    const root = new FakeElement('div');
    const listeners: string[] = [];
    expect(() =>
      runInNewContext(scriptOf(TEMPLATE_LIST_WIDGET_HTML), {
        window: {
          openai: { toolOutput: { results: [{ id: 't1', title: '請求書' }] } },
          addEventListener: (name: string) => listeners.push(name),
        },
        document: {
          createElement: (tag: string) => new FakeElement(tag),
          getElementById: () => root,
        },
      }),
    ).not.toThrow();
    expect(root.textContent).toContain('請求書');
    expect(listeners).toEqual(['openai:set_globals']);
  });
});
