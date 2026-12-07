import { runInNewContext } from 'node:vm';
import { DESIGN_EDITOR_WIDGET_HTML } from './design-editor';

/**
 * 編集 widget（PRJ-3-2679）の振る舞いを、埋め込みスクリプトを実際に動かして確かめる
 * （reportflow-mcp#208 のレビュー指摘: 文字列の有無だけでは状態遷移の退行を検出できない）。
 *
 * リポジトリに DOM の実装（jsdom 等）が無いので、スクリプトが使う DOM API だけを持つ
 * 小さな偽物を用意し、`node:vm` で評価する。ホスト（ChatGPT）の `window.openai` も偽物。
 * 実ブラウザでの描画は staging の ChatGPT 実機で確かめる（Notion 仕様案 8）。
 */

type Listener = () => void;

class FakeElement {
  children: FakeElement[] = [];
  style = { cssText: '' };
  attributes: Record<string, string> = {};
  listeners: Record<string, Listener[]> = {};
  disabled = false;
  type = '';
  rows = 0;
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
  get textContent(): string {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    // DOM と同じく、textContent の代入は子要素を消す
    this.children = [];
    this._text = value;
  }
  // textarea の value は改行を LF にそろえて返す（HTML 仕様）
  get value(): string {
    return this._value;
  }
  set value(v: string) {
    this._value = String(v).replace(/\r\n?/g, '\n');
  }
  /** 子孫を深さ優先で列挙する */
  *walk(): Generator<FakeElement> {
    for (const c of this.children) {
      yield c;
      yield* c.walk();
    }
  }
}

type CallResult = {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
  content?: Array<{ type: string; text: string }>;
  _meta?: Record<string, unknown>;
};

const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const scriptOf = (html: string): string => {
  const match = /<script>([\s\S]*)<\/script>/.exec(html);
  if (!match) throw new Error('script が無い');
  return match[1];
};

const currentView = (texts: Record<string, string> = { o1: '請求書' }) => ({
  view: 'current',
  designId: 'd1',
  version: 3,
  revision: 'rev-1',
  pages: [
    {
      id: 'p1',
      objects: Object.entries(texts).map(([id, text]) => ({
        id,
        objectType: 'text',
        text,
      })),
    },
  ],
});

const proposalResult = (): CallResult => ({
  structuredContent: {
    view: 'proposal',
    designId: 'd1',
    version: 3,
    baseRevision: 'rev-1',
    proposalToken: 'v1.widget-proposal',
  },
  _meta: { 'reportflow/preview': { pages: [{ page: 1, pngBase64: PNG }] } },
  content: [{ type: 'text', text: '変更案を作りました' }],
});

/** ツール名ごとの応答を順に返す偽のホストで widget を起動する */
const mount = (
  host: {
    toolOutput?: unknown;
    toolResponseMetadata?: unknown;
    toolInput?: unknown;
    widgetState?: unknown;
  },
  responses: Record<string, Array<CallResult | Error>> = {},
) => {
  const root = new FakeElement('div');
  const calls: Array<[string, Record<string, unknown>]> = [];
  const windowListeners: Record<string, Listener[]> = {};
  let uuid = 0;
  const openai: Record<string, unknown> = {
    ...host,
    // ホストと同じく、保存した widgetState を次の読み取りで返す
    setWidgetState: jest.fn((state: unknown) => {
      openai['widgetState'] = state;
    }),
    callTool: (name: string, args: Record<string, unknown>) => {
      calls.push([name, JSON.parse(JSON.stringify(args))]);
      const next = responses[name]?.shift();
      if (next === undefined) {
        return Promise.reject(new Error(`想定外の呼び出し: ${name}`));
      }
      return next instanceof Error
        ? Promise.reject(next)
        : Promise.resolve(next);
    },
  };
  const window = {
    openai,
    crypto: { randomUUID: () => `exec-${++uuid}` },
    addEventListener: (name: string, fn: Listener) => {
      (windowListeners[name] ??= []).push(fn);
    },
    open: jest.fn(),
  };
  const document = {
    createElement: (tag: string) => new FakeElement(tag),
    getElementById: (id: string) =>
      id === 'reportflow-design-editor' ? root : null,
  };
  runInNewContext(scriptOf(DESIGN_EDITOR_WIDGET_HTML), {
    window,
    document,
    Uint8Array,
    setTimeout,
  });

  const buttons = () => [...root.walk()].filter((e) => e.tag === 'button');
  const click = async (label: string) => {
    const target = buttons().find((b) => b.textContent === label);
    if (!target) {
      throw new Error(
        `ボタン「${label}」が無い（あるのは ${buttons()
          .map((b) => b.textContent)
          .join(', ')}）`,
      );
    }
    target.listeners['click']?.forEach((fn) => fn());
    // callTool の then を流し切る（reload のように続けて呼ぶ経路もある）
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  const textareas = () => [...root.walk()].filter((e) => e.tag === 'textarea');
  const setGlobals = () =>
    windowListeners['openai:set_globals']?.forEach((fn) => fn());

  return {
    root,
    calls,
    openai,
    click,
    buttons: () => buttons().map((b) => b.textContent),
    textareas,
    images: () => [...root.walk()].filter((e) => e.tag === 'img'),
    text: () => root.textContent,
    setGlobals,
  };
};

/** 文言を 1 つ直して「変更をプレビュー」まで進める */
const toProposal = async (
  responses: Record<string, Array<CallResult | Error>>,
) => {
  const w = mount(
    { toolOutput: currentView(), toolInput: { designId: 'd1' } },
    {
      preview_design_changes: [proposalResult()],
      ...responses,
    },
  );
  w.textareas()[0].value = '御請求書';
  await w.click('変更をプレビュー');
  return w;
};

describe('design-editor widget の振る舞い', () => {
  it('直した欄だけを update_object にして preview_design_changes を呼び、変更案を表示する', async () => {
    const w = await toProposal({});
    expect(w.calls).toEqual([
      [
        'preview_design_changes',
        {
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
      ],
    ]);
    expect(w.text()).toContain('変更案（まだ反映されていません）');
    expect(w.buttons()).toEqual(expect.arrayContaining(['適用', '破棄']));
  });

  it('適用に成功したら batch と executionId を消して読み直す', async () => {
    const w = await toProposal({
      apply_design_changes: [
        {
          structuredContent: {
            view: 'applied',
            designId: 'd1',
            revision: 'rev-2',
          },
          content: [{ type: 'text', text: '反映しました' }],
        },
      ],
      open_design_editor: [
        { structuredContent: currentView({ o1: '御請求書' }), content: [] },
      ],
    });
    await w.click('適用');

    const [, applyArgs] = w.calls[1];
    expect(w.calls[1][0]).toBe('apply_design_changes');
    expect(applyArgs).toMatchObject({
      designId: 'd1',
      version: 3,
      expectedRevision: 'rev-1',
      executionId: 'exec-1',
      // preview の署名をそのまま渡す（サーバーがプレビューした batch と照合する）
      proposalToken: 'v1.widget-proposal',
    });
    expect(w.calls[2]).toEqual(['open_design_editor', { designId: 'd1' }]);
    // 読み直した後は現在のテンプレート。「適用」は出ない
    expect(w.text()).toContain('現在のテンプレート');
    expect(w.buttons()).not.toContain('適用');
    expect(w.textareas()[0].value).toBe('御請求書');
  });

  it('適用後の読み直しが失敗しても「反映済み」を残し、「適用」を出さない', async () => {
    const w = await toProposal({
      apply_design_changes: [
        {
          structuredContent: {
            view: 'applied',
            designId: 'd1',
            revision: 'rev-2',
          },
        },
      ],
      open_design_editor: [
        {
          isError: true,
          content: [{ type: 'text', text: '一時的に失敗しました' }],
        },
      ],
    });
    await w.click('適用');
    expect(w.text()).toContain('変更を反映しました');
    expect(w.text()).toContain('一時的に失敗しました');
    expect(w.buttons()).not.toContain('適用');
    expect(w.buttons()).toContain('読み直す');
  });

  it('反映されたか不明（outcomeUnknown）なら、再送は同じ executionId を使う', async () => {
    const unknown: CallResult = {
      isError: true,
      structuredContent: { view: 'apply_failed', outcomeUnknown: true },
      content: [
        {
          type: 'text',
          text: '反映されたか分かりません。もう一度「適用」を押してください',
        },
      ],
    };
    const w = await toProposal({ apply_design_changes: [unknown, unknown] });
    await w.click('適用');
    expect(w.text()).toContain('反映されたか分かりません');
    await w.click('適用');
    const ids = w.calls
      .filter(([name]) => name === 'apply_design_changes')
      .map(([, args]) => args['executionId']);
    expect(ids).toEqual(['exec-1', 'exec-1']);
  });

  it('拒否が確定した失敗（競合など）では executionId を捨て、次の適用は新しい ID にする', async () => {
    const conflict: CallResult = {
      isError: true,
      structuredContent: { view: 'apply_failed', outcome: 'conflict' },
      content: [{ type: 'text', text: '別の編集が先に反映されました' }],
    };
    const w = await toProposal({ apply_design_changes: [conflict, conflict] });
    await w.click('適用');
    expect(w.text()).toContain('別の編集が先に反映されました');
    await w.click('適用');
    const ids = w.calls
      .filter(([name]) => name === 'apply_design_changes')
      .map(([, args]) => args['executionId']);
    expect(ids).toEqual(['exec-1', 'exec-2']);
  });

  it('破棄の後に読み直しが失敗しても「適用」を出さない', async () => {
    const w = await toProposal({
      open_design_editor: [
        {
          isError: true,
          content: [{ type: 'text', text: '読み込めませんでした' }],
        },
      ],
    });
    await w.click('破棄');
    expect(w.text()).toContain('変更案を破棄しました');
    expect(w.buttons()).not.toContain('適用');
    expect(w.buttons()).toContain('読み直す');
    expect(w.calls.map(([name]) => name)).not.toContain('apply_design_changes');
  });

  // 署名（proposalToken）の無い変更案は apply がサーバーで拒否されるので、「適用」を出さない
  it('proposalToken の無い変更案には「適用」を出さず、プレビューし直しを案内する', async () => {
    const unsigned = proposalResult();
    delete unsigned.structuredContent?.['proposalToken'];
    const w = mount(
      { toolOutput: currentView(), toolInput: { designId: 'd1' } },
      { preview_design_changes: [unsigned] },
    );
    w.textareas()[0].value = '御請求書';
    await w.click('変更をプレビュー');
    expect(w.text()).toContain('変更案（まだ反映されていません）');
    expect(w.buttons()).not.toContain('適用');
    expect(w.text()).toContain('プレビューし直してください');
  });

  it('view=rejected は理由と operations の位置を表示する（空のテンプレートに見せない）', () => {
    const w = mount({
      toolOutput: {
        view: 'rejected',
        designId: 'd1',
        error: {
          code: 'not_found',
          message: 'o9 がありません',
          operationIndex: 2,
        },
      },
    });
    expect(w.text()).toContain('変更案を受け付けられませんでした');
    expect(w.text()).toContain('not_found o9 がありません');
    expect(w.text()).toContain('operations[2]');
    expect(w.textareas()).toHaveLength(0);
    expect(w.buttons()).toContain('読み直す');
  });

  // PRJ-3-3145: 白紙作成で開く処理だけが失敗した結果は、失敗のように見せない
  it('create_blank_design の開く失敗（created 付きの view=error）は「処理できませんでした」と出さず、読み直せる', () => {
    const w = mount({
      toolOutput: {
        view: 'error',
        message:
          '白紙のテンプレート（d1）は作成・保存済みです。「読み直す」で開き直せます。',
        designId: 'd1',
        created: {
          designId: 'd1',
          version: 1,
          replayed: false,
          requestId: 'r1',
        },
      },
    });
    expect(w.text()).toContain('編集画面を開けませんでした');
    expect(w.text()).toContain('作成・保存済み');
    expect(w.text()).not.toContain('処理できませんでした');
    expect(w.buttons()).toContain('読み直す');
  });

  it('create_blank_design の作成失敗（createOutcome=not_created）は「作成できませんでした」と出し、「変更は反映されていません」と出さない', () => {
    const w = mount({
      toolOutput: {
        view: 'error',
        message:
          'テンプレートは作成されていません。理由はチャットの返答をご覧ください。',
        createOutcome: 'not_created',
      },
    });
    expect(w.text()).toContain('白紙のテンプレートを作成できませんでした');
    expect(w.text()).not.toContain('変更は反映されていません');
  });

  it.each([
    [
      '以前の同じ依頼で作成済みの可能性',
      '前回の同じ依頼でテンプレートが作成済みの可能性があります。作り直す前に、テンプレート一覧でご確認ください。',
    ],
    [
      '前回の作成が途中で失敗',
      '前回の作成が途中で失敗しました。作りかけのテンプレートが残っていないか、テンプレート一覧でご確認ください。',
    ],
  ])(
    'create_blank_design の %s（earlierMayExist）は「白紙のテンプレートを作成できませんでした」と前置きしない',
    (_l, message) => {
      const w = mount({
        toolOutput: {
          view: 'error',
          message,
          createOutcome: 'not_created',
          earlierMayExist: true,
        },
      });
      expect(w.text()).toContain(message);
      expect(w.text()).not.toContain(
        '白紙のテンプレートを作成できませんでした',
      );
      expect(w.text()).not.toContain('変更は反映されていません');
    },
  );

  it('create_blank_design の結果不明（createOutcome=unknown）は「作成できませんでした」と言い切らない', () => {
    // handleCreateBlankDesign がタイムアウト等で返す message と同じ文で確かめる
    const w = mount({
      toolOutput: {
        view: 'error',
        message:
          '作成されたかを確認できませんでした。同じ会話のまま、もう一度お試しください。重ねて作られていないか、テンプレート一覧でもご確認ください。',
        createOutcome: 'unknown',
        requestId: 'r1',
      },
    });
    expect(w.text()).toContain('作成されたかを確認できませんでした');
    expect(w.text()).not.toContain('作成できませんでした');
    expect(w.text()).not.toContain('変更は反映されていません');
  });

  it('view=error に designId が無くても、ツール入力の designId で読み直せる', () => {
    const w = mount({
      toolOutput: { view: 'error', message: '見つかりませんでした' },
      toolInput: { designId: 'd1' },
    });
    expect(w.text()).toContain('見つかりませんでした');
    expect(w.buttons()).toContain('読み直す');
  });

  it.each([
    [
      '_meta そのもの',
      { 'reportflow/preview': { pages: [{ page: 1, pngBase64: PNG }] } },
    ],
    [
      '結果全体（_meta を含む）',
      {
        _meta: {
          'reportflow/preview': { pages: [{ page: 1, pngBase64: PNG }] },
        },
      },
    ],
  ])('toolResponseMetadata が %s でもプレビュー画像を出す', (_label, meta) => {
    const w = mount({ toolOutput: currentView(), toolResponseMetadata: meta });
    expect(w.images()).toHaveLength(1);
    expect(w.images()[0].attributes['src']).toBe(
      `data:image/png;base64,${PNG}`,
    );
  });

  it('mimeType が image/jpeg の画像は JPEG の data URI にする（PRJ-3-3211）', () => {
    const w = mount({
      toolOutput: currentView(),
      toolResponseMetadata: {
        'reportflow/preview': {
          pages: [{ page: 1, pngBase64: PNG, mimeType: 'image/jpeg' }],
        },
      },
    });
    expect(w.images()[0].attributes['src']).toBe(
      `data:image/jpeg;base64,${PNG}`,
    );
  });

  it('mimeType が png / jpeg 以外なら png として扱う（任意の MIME を data URI に入れない）', () => {
    const w = mount({
      toolOutput: currentView(),
      toolResponseMetadata: {
        'reportflow/preview': {
          pages: [{ page: 1, pngBase64: PNG, mimeType: 'text/html' }],
        },
      },
    });
    expect(w.images()[0].attributes['src']).toBe(
      `data:image/png;base64,${PNG}`,
    );
  });

  it('base64 の文字種でない画像は出さない', () => {
    const w = mount({
      toolOutput: currentView(),
      toolResponseMetadata: {
        'reportflow/preview': { pages: [{ page: 1, pngBase64: '"><script>' }] },
      },
    });
    expect(w.images()).toHaveLength(0);
  });

  it('改行コードだけが違う未編集の欄は変更として送らない', async () => {
    const w = mount(
      { toolOutput: currentView({ a: '行1\r\n行2', b: 'X\rY', c: '件名' }) },
      { preview_design_changes: [proposalResult()] },
    );
    await w.click('変更をプレビュー');
    expect(w.calls).toHaveLength(0);
    expect(w.text()).toContain('変更がありません。');
  });

  it('set_globals（widgetState の変化など）で、ウィジェットが作った変更案を元のツール結果に戻さない', async () => {
    const w = await toProposal({});
    w.setGlobals();
    expect(w.text()).toContain('変更案（まだ反映されていません）');
    expect(w.buttons()).toContain('適用');
  });

  /**
   * モデルが呼んだ preview_design_changes の結果を描いている widget で適用・破棄したあと、
   * ホストが iframe を作り直す（会話を開き直すなど）と、toolOutput（view=proposal）から
   * view がまた作られる。widgetState に残した識別子で、片付けた変更案に「適用」を出し直さない
   * （reportflow-mcp#208 の指摘）
   */
  describe('ホストのツール結果が変更案のとき', () => {
    const batch = {
      schemaVersion: 2,
      operations: [
        {
          kind: 'update_object',
          pageId: 'p1',
          objectId: 'o1',
          patch: { text: '御請求書' },
        },
      ],
    };
    const host = (b: unknown = batch) => ({
      toolOutput: {
        view: 'proposal',
        designId: 'd1',
        version: 3,
        baseRevision: 'rev-1',
        proposalToken: 'v1.host-proposal',
      },
      toolResponseMetadata: { 'reportflow/proposal': { batch: b } },
      toolInput: { designId: 'd1', batch: b },
    });
    const readFails: CallResult = {
      isError: true,
      content: [{ type: 'text', text: '読み込めませんでした' }],
    };

    it.each([
      [
        '適用',
        '変更を反映しました',
        {
          apply_design_changes: [
            {
              structuredContent: {
                view: 'applied',
                designId: 'd1',
                revision: 'rev-2',
              },
            },
          ],
          open_design_editor: [readFails],
        },
      ],
      ['破棄', '変更案を破棄しました', { open_design_editor: [readFails] }],
    ] as Array<[string, string, Record<string, Array<CallResult | Error>>]>)(
      '%s したあと iframe を作り直しても「適用」を出さない',
      async (label, shown, responses) => {
        const first = mount(host(), { ...responses });
        expect(first.buttons()).toContain('適用');
        await first.click(label);
        const saved = first.openai['widgetState'] as Record<string, unknown>;
        // 識別子には文言を入れない。仕様変更 (PRJ-3-2694): モデル向けの要約（modelContent）
        // にだけ、変えた文言を入れる（続きの改修をモデルができるように）
        const { modelContent, ...ids } = saved;
        expect(JSON.stringify(ids)).not.toContain('御請求書');
        expect(modelContent).toEqual(expect.stringContaining('御請求書'));

        const again = mount({ ...host(), widgetState: saved });
        expect(again.text()).toContain(shown);
        expect(again.buttons()).not.toContain('適用');
        expect(again.buttons()).toContain('読み直す');
      },
    );

    it('破棄の後に set_globals でツール結果から作り直しても「適用」を出さない', async () => {
      const w = mount(host(), { open_design_editor: [readFails] });
      await w.click('破棄');
      w.setGlobals();
      expect(w.text()).toContain('変更案を破棄しました');
      expect(w.buttons()).not.toContain('適用');
    });

    // ホストは window.openai の中身を後から入れて set_globals で知らせることがある
    // （iframe を作り直した直後など）。その経路でも片付けた変更案を戻さない
    it('作り直した iframe にツール結果と widgetState が後から届いても「適用」を出さない', async () => {
      const first = mount(host(), { open_design_editor: [readFails] });
      await first.click('破棄');
      const later = mount({});
      expect(later.text()).toContain('読み込めませんでした');
      Object.assign(later.openai, host(), {
        widgetState: first.openai['widgetState'],
      });
      later.setGlobals();
      expect(later.text()).toContain('変更案を破棄しました');
      expect(later.buttons()).not.toContain('適用');
    });

    // ホストの変更案を破棄 → ウィジェットの中で別の変更案を作って破棄、のあとに作り直しても、
    // ホストの変更案（revision が同じなので押せば反映される）を復活させない（reportflow-mcp#208）
    it('ホストの変更案を破棄したあと、ウィジェット内の変更案を片付けても、ホストの変更案を復活させない', async () => {
      const reads = (): CallResult => ({
        structuredContent: currentView(),
        content: [],
      });
      const w = mount(host(), {
        open_design_editor: [reads(), reads()],
        preview_design_changes: [proposalResult()],
      });
      await w.click('破棄');
      expect(w.text()).toContain('現在のテンプレート');
      w.textareas()[0].value = '納品書';
      await w.click('変更をプレビュー');
      expect(w.buttons()).toContain('適用');
      await w.click('破棄');

      const again = mount({ ...host(), widgetState: w.openai['widgetState'] });
      expect(again.text()).toContain('変更案を破棄しました');
      expect(again.buttons()).not.toContain('適用');
    });

    // PRJ-3-2678: 配置だけを変える変更案を「update_object を実行」としか伝えていなかった
    it('配置を変える変更案は、変えたプロパティ名をモデル向けの要約に書く', async () => {
      const layout = {
        ...batch,
        operations: [
          {
            kind: 'update_object',
            pageId: 'p1',
            objectId: 'o1',
            patch: { x: 380, y: 620, align: 'right' },
          },
          { ...batch.operations[0], patch: { text: '合計', width: 160 } },
        ],
      };
      const w = mount(host(layout), { open_design_editor: [readFails] });
      await w.click('破棄');
      const { modelContent } = w.openai['widgetState'] as {
        modelContent: string;
      };
      expect(modelContent).toContain(
        '- p1/o1 に update_object を実行（x, y, align を変更）',
      );
      expect(modelContent).toContain(
        '文言を「合計」に変更（ほかに width を変更）',
      );
      // 値は入れない
      expect(modelContent).not.toContain('380');
    });

    it('変えたプロパティ名が上限（20 個）を超えたら、省いた件数を書く', async () => {
      const patch = Object.fromEntries(
        Array.from({ length: 23 }, (_, i) => [`p${i}`, i]),
      );
      const many = {
        ...batch,
        operations: [
          { kind: 'update_object', pageId: 'p1', objectId: 'o1', patch },
        ],
      };
      const w = mount(host(many), { open_design_editor: [readFails] });
      await w.click('破棄');
      const { modelContent } = w.openai['widgetState'] as {
        modelContent: string;
      };
      expect(modelContent).toContain('p19 ほか 3 件 を変更');
      expect(modelContent).not.toContain('p20');
    });

    it('同じ baseRevision でも別の変更案なら「適用」を出す', async () => {
      const first = mount(host(), { open_design_editor: [readFails] });
      await first.click('破棄');
      const other = {
        ...batch,
        operations: [{ ...batch.operations[0], patch: { text: '納品書' } }],
      };
      const again = mount({
        ...host(other),
        widgetState: first.openai['widgetState'],
      });
      expect(again.text()).toContain('変更案（まだ反映されていません）');
      expect(again.buttons()).toContain('適用');
    });
  });
});

// PRJ-3-3211: ChatGPT は大きすぎるツール結果を {truncated:true, original_bytes} に置き換える。
// そのまま描くと「現在のテンプレート / プレビュー画像はありません」になり、変更案も「適用」も出ない
describe('中身が捨てられたツール結果（truncated）を取り直す', () => {
  const truncated = { truncated: true, original_bytes: 1048532 };
  const flush = async () => {
    await new Promise((r) => setTimeout(r, 0));
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  };
  const batch = {
    schemaVersion: 2,
    operations: [
      { kind: 'update_object', pageId: 'p1', objectId: 'o1', patch: { x: 70 } },
    ],
  };

  it('ツール入力に batch があれば preview_design_changes を呼び直し、変更案と「適用」を出す', async () => {
    const w = mount(
      { toolOutput: truncated, toolInput: { designId: 'd1', batch } },
      { preview_design_changes: [proposalResult()] },
    );
    expect(w.text()).not.toContain('現在のテンプレート');
    expect(w.text()).toContain(
      '結果が大きすぎて ChatGPT に表示されませんでした',
    );
    await flush();
    expect(w.calls).toEqual([
      ['preview_design_changes', { designId: 'd1', batch }],
    ]);
    expect(w.text()).toContain('変更案（まだ反映されていません）');
    expect(w.buttons()).toEqual(expect.arrayContaining(['適用', '破棄']));
    expect(w.images()).toHaveLength(1);
  });

  it('batch が無ければ open_design_editor で読み直す', async () => {
    const w = mount(
      { toolOutput: truncated, toolInput: { designId: 'd1' } },
      {
        open_design_editor: [
          {
            structuredContent: currentView(),
            _meta: {
              'reportflow/preview': { pages: [{ page: 1, pngBase64: PNG }] },
            },
          },
        ],
      },
    );
    await flush();
    expect(w.calls).toEqual([['open_design_editor', { designId: 'd1' }]]);
    expect(w.text()).toContain('現在のテンプレート');
    expect(w.images()).toHaveLength(1);
  });

  // レビュー指摘 (reportflow-mcp#245): 取り直しの間にホストが新しい結果を届けても、
  // 取り直しの完了で古い変更案に上書きしていた
  it('取り直しの間にホストが新しい結果を届けたら、取り直しの結果を捨てる', async () => {
    let resolve: (r: CallResult) => void = () => undefined;
    const deferred = new Promise<CallResult>((r) => {
      resolve = r;
    });
    const w = mount(
      { toolOutput: truncated, toolInput: { designId: 'd1', batch } },
      {
        preview_design_changes: [deferred as unknown as CallResult],
      },
    );
    await flush();
    expect(w.calls).toHaveLength(1);
    w.openai['toolOutput'] = currentView();
    w.openai['toolInput'] = { designId: 'd1' };
    w.setGlobals();
    expect(w.text()).toContain('現在のテンプレート');
    resolve(proposalResult());
    await flush();
    expect(w.text()).toContain('現在のテンプレート');
    expect(w.text()).not.toContain('変更案（まだ反映されていません）');
    expect(w.buttons()).not.toContain('適用');
  });

  it('batch の無い取り直し（open_design_editor）の間にホストが新しい結果を届けたら、取り直しの結果を捨てる', async () => {
    let resolve: (r: CallResult) => void = () => undefined;
    const deferred = new Promise<CallResult>((r) => {
      resolve = r;
    });
    const w = mount(
      { toolOutput: truncated, toolInput: { designId: 'd1' } },
      { open_design_editor: [deferred as unknown as CallResult] },
    );
    await flush();
    expect(w.calls).toEqual([['open_design_editor', { designId: 'd1' }]]);
    w.openai['toolOutput'] = proposalResult().structuredContent;
    w.openai['toolResponseMetadata'] = proposalResult()._meta;
    w.openai['toolInput'] = { designId: 'd1', batch };
    w.setGlobals();
    expect(w.text()).toContain('変更案（まだ反映されていません）');
    resolve({ structuredContent: currentView() });
    await flush();
    expect(w.text()).toContain('変更案（まだ反映されていません）');
    expect(w.buttons()).toContain('適用');
  });

  it('「変更をプレビュー」の間にホストが新しい結果を届けたら、プレビューの結果を捨てる', async () => {
    let resolve: (r: CallResult) => void = () => undefined;
    const deferred = new Promise<CallResult>((r) => {
      resolve = r;
    });
    const w = mount(
      { toolOutput: currentView(), toolInput: { designId: 'd1' } },
      { preview_design_changes: [deferred as unknown as CallResult] },
    );
    w.textareas()[0].value = '御請求書';
    await w.click('変更をプレビュー');
    expect(w.calls).toHaveLength(1);
    const newer = {
      ...currentView(),
      designId: 'd2',
      name: '別のテンプレート',
    };
    w.openai['toolOutput'] = newer;
    w.openai['toolInput'] = { designId: 'd2' };
    w.setGlobals();
    resolve(proposalResult());
    await flush();
    expect(w.text()).not.toContain('変更案（まだ反映されていません）');
    expect(w.buttons()).not.toContain('適用');
  });

  // レビュー指摘 (reportflow-mcp#245): iframe を作り直すたびに取り直すと、サーバーはその時点の
  // revision で署名し直すので、間に別の編集が入っても古い変更案に「適用」が出ていた
  describe('iframe を作り直したときの取り直し', () => {
    const recoverOnce = async () => {
      const first = mount(
        { toolOutput: truncated, toolInput: { designId: 'd1', batch } },
        { preview_design_changes: [proposalResult()] },
      );
      await flush();
      expect(first.buttons()).toContain('適用');
      return first.openai['widgetState'];
    };
    const withRevision = (rev: string) => {
      const r = proposalResult();
      return {
        ...r,
        structuredContent: { ...r.structuredContent, baseRevision: rev },
      };
    };

    it('前に取り直したときと revision が違えば「適用」を出さない', async () => {
      const saved = await recoverOnce();
      const again = mount(
        {
          toolOutput: truncated,
          toolInput: { designId: 'd1', batch },
          widgetState: saved,
        },
        { preview_design_changes: [withRevision('rev-2')] },
      );
      await flush();
      expect(again.calls).toHaveLength(1);
      expect(again.buttons()).not.toContain('適用');
      expect(again.text()).toContain('この変更案は古くなっています');
    });

    it('revision が同じなら「適用」を出す', async () => {
      const saved = await recoverOnce();
      const again = mount(
        {
          toolOutput: truncated,
          toolInput: { designId: 'd1', batch },
          widgetState: saved,
        },
        { preview_design_changes: [withRevision('rev-1')] },
      );
      await flush();
      expect(again.buttons()).toContain('適用');
    });
  });

  it('取り直しの結果も捨てられていたら繰り返さず、「読み直す」を残す', async () => {
    const w = mount(
      { toolOutput: truncated, toolInput: { designId: 'd1', batch } },
      { preview_design_changes: [{ structuredContent: truncated }] },
    );
    await flush();
    await flush();
    expect(w.calls).toHaveLength(1);
    expect(w.text()).toContain('変更案を表示できませんでした');
    expect(w.buttons()).toContain('読み直す');
  });

  // レビュー指摘 (reportflow-mcp#245): 取り直した変更案を片付けても widgetState に残らず、
  // iframe を作り直すたびに取り直して同じ batch に「適用」が出直していた
  it.each([
    [
      '適用',
      '変更を反映しました',
      {
        apply_design_changes: [
          { structuredContent: { view: 'applied', revision: 'rev-2' } },
        ],
      },
    ],
    ['破棄', '変更案を破棄しました', {}],
  ] as Array<[string, string, Record<string, CallResult[]>]>)(
    '取り直した変更案を%sしたあと iframe を作り直しても、取り直さず「適用」を出さない',
    async (label, shown, responses) => {
      const host = {
        toolOutput: truncated,
        toolInput: { designId: 'd1', batch },
      };
      const first = mount(host, {
        preview_design_changes: [proposalResult()],
        open_design_editor: [
          {
            isError: true,
            content: [{ type: 'text', text: '読めませんでした' }],
          },
        ],
        ...responses,
      });
      await flush();
      expect(first.buttons()).toContain('適用');
      await first.click(label);
      const saved = first.openai['widgetState'];

      const again = mount({ ...host, widgetState: saved });
      await flush();
      expect(again.calls).toEqual([]);
      expect(again.text()).toContain(shown);
      expect(again.buttons()).not.toContain('適用');
      expect(again.buttons()).toContain('読み直す');
    },
  );

  it('別の batch の truncated 結果は、片付けた記録があっても取り直す', async () => {
    const host = {
      toolOutput: truncated,
      toolInput: { designId: 'd1', batch },
    };
    const first = mount(host, {
      preview_design_changes: [proposalResult()],
      open_design_editor: [
        {
          isError: true,
          content: [{ type: 'text', text: '読めませんでした' }],
        },
      ],
    });
    await flush();
    await first.click('破棄');
    const other = {
      ...batch,
      operations: [{ ...batch.operations[0], patch: { x: 80 } }],
    };
    const again = mount(
      {
        toolOutput: truncated,
        toolInput: { designId: 'd1', batch: other },
        widgetState: first.openai['widgetState'],
      },
      { preview_design_changes: [proposalResult()] },
    );
    await flush();
    expect(again.calls).toEqual([
      ['preview_design_changes', { designId: 'd1', batch: other }],
    ]);
    expect(again.buttons()).toContain('適用');
  });

  it('designId が分からなければ呼ばず、会話で依頼するよう案内する', async () => {
    const w = mount({ toolOutput: truncated });
    await flush();
    expect(w.calls).toEqual([]);
    expect(w.text()).toContain('会話で「もう一度開いて」と依頼してください');
  });

  it('view を持つ結果は truncated が付いていても捨てられた結果として扱わない', () => {
    const w = mount({ toolOutput: { ...currentView(), truncated: true } });
    expect(w.text()).toContain('現在のテンプレート');
  });
});
