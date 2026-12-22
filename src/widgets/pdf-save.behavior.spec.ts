import { runInNewContext } from 'node:vm';
import { PDF_SAVE_WIDGET_HTML } from './pdf-save';
import { buildPdfFileMeta, PDF_FILE_META_KEY } from '../tools/pdf-file-embed';

/**
 * generate_pdf_sync の PDF 保存 widget（PRJ-3-3210）の振る舞いを、埋め込みスクリプトを
 * 動かして確かめる。DOM は使う API だけの偽物（pdf-download-probe.behavior.spec.ts と同じ方式）。
 */

type Listener = () => void;

class FakeElement {
  children: FakeElement[] = [];
  style = { cssText: '' };
  listeners: Record<string, Listener[]> = {};
  disabled = false;
  type = '';
  private _text = '';
  constructor(readonly tag: string) {}
  appendChild(child: FakeElement): FakeElement {
    this.children.push(child);
    return child;
  }
  addEventListener(name: string, fn: Listener): void {
    (this.listeners[name] ??= []).push(fn);
  }
  click(): void {
    (this.listeners.click ?? []).forEach((fn) => fn());
  }
  get textContent(): string {
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(value: string) {
    this.children = [];
    this._text = value;
  }
  set innerHTML(_v: string) {
    this.children = [];
    this._text = '';
  }
  getBoundingClientRect() {
    return { bottom: 100 };
  }
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const PDF = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);
const HISTORY_URL =
  'https://re-port-flow.com/ws-1/templates/d-1/outputs?requestId=r-1';

const setup = (
  opts: {
    meta?: Record<string, unknown> | null;
    /** ui/initialize で返す hostCapabilities（省略時は downloadFile あり） */
    hostCapabilities?: Record<string, unknown>;
    downloadResult?: unknown;
    downloadError?: string;
    /** 親フレーム（ホスト）を置かない */
    noParent?: boolean;
  } = {},
) => {
  const root = new FakeElement('div');
  const meta =
    opts.meta === undefined
      ? buildPdfFileMeta({
          data: PDF.buffer,
          fileName: '請求書_山田.pdf',
          fileUrl: HISTORY_URL,
        })
      : opts.meta;
  const messageListeners: ((e: unknown) => void)[] = [];
  const downloads: {
    contents: {
      type: string;
      resource: { blob: string; uri: string; mimeType: string };
    }[];
  }[] = [];
  const opened: string[] = [];
  const win: Record<string, unknown> = {
    openai: {
      toolResponseMetadata: meta,
      openExternal: jest.fn(({ href }: { href: string }) => {
        opened.push(href);
        return Promise.resolve({});
      }),
    },
    document: {
      getElementById: (id: string) => (id === 'rf-pdf' ? root : null),
      createElement: (tag: string) => new FakeElement(tag),
    },
    addEventListener: (name: string, fn: (e: unknown) => void) => {
      if (name === 'message') messageListeners.push(fn);
    },
    open: jest.fn(() => null),
    Math,
    Promise,
    Object,
    String,
    JSON,
    Array,
    setTimeout,
    clearTimeout,
  };
  win.window = win;
  if (!opts.noParent) {
    const parent = {
      postMessage: (m: { id?: number; method?: string; params?: unknown }) => {
        if (m.id == null) return;
        if (m.method === 'ui/download-file')
          downloads.push(m.params as (typeof downloads)[number]);
        const result =
          m.method === 'ui/initialize'
            ? {
                hostCapabilities: opts.hostCapabilities ?? { downloadFile: {} },
              }
            : m.method === 'ui/download-file'
              ? opts.downloadResult
              : {};
        const data =
          m.method === 'ui/download-file' && opts.downloadError != null
            ? {
                jsonrpc: '2.0',
                id: m.id,
                error: { code: -32601, message: opts.downloadError },
              }
            : { jsonrpc: '2.0', id: m.id, result };
        setImmediate(() =>
          messageListeners.forEach((fn) => fn({ source: parent, data })),
        );
      },
    };
    win.parent = parent;
  }
  const script =
    PDF_SAVE_WIDGET_HTML.split('<script>')[1]!.split('</script>')[0]!;
  runInNewContext(script, win);
  const buttons = () =>
    root.children.flatMap((c) => c.children).filter((c) => c.tag === 'button');
  const labels = () => buttons().map((b) => b.textContent);
  const button = (label: string) =>
    buttons().find((b) => b.textContent === label);
  return { root, labels, button, downloads, opened };
};

describe('PDF 保存 widget (PRJ-3-3210)', () => {
  it('ホストが downloadFile を申告し、PDF の本体があれば「PDF を保存」を出す', async () => {
    const w = setup();
    await flush();
    expect(w.root.textContent).toContain('請求書_山田.pdf');
    expect(w.labels()).toEqual(['PDF を保存']);
  });

  it('押すと ui/download-file に埋め込みリソース（PDF・日本語名）を渡す', async () => {
    const w = setup({ downloadResult: {} });
    await flush();
    w.button('PDF を保存')!.click();
    await flush();
    expect(w.downloads).toHaveLength(1);
    const c = w.downloads[0]!.contents[0]!;
    expect(c.type).toBe('resource');
    expect(c.resource.mimeType).toBe('application/pdf');
    expect(c.resource.uri).toBe(
      `file:///${encodeURIComponent('請求書_山田.pdf')}`,
    );
    expect(Buffer.from(c.resource.blob, 'base64')).toEqual(Buffer.from(PDF));
    // 成功したら出力履歴のボタンは出さない
    expect(w.labels()).toEqual(['PDF を保存']);
  });

  it('保存を断られた（Method not found。iPhone の ChatGPT アプリ）ら出力履歴を開くボタンを出す', async () => {
    const w = setup({ downloadError: 'Method not found' });
    await flush();
    w.button('PDF を保存')!.click();
    await flush();
    expect(w.labels()).toEqual(['PDF を保存', '出力履歴を開く']);
    expect(w.root.textContent).toContain('保存できませんでした');
    w.button('出力履歴を開く')!.click();
    await flush();
    expect(w.opened).toEqual([HISTORY_URL]);
  });

  it('isError の結果で返されたときも出力履歴に戻す', async () => {
    const w = setup({ downloadResult: { isError: true, content: [] } });
    await flush();
    w.button('PDF を保存')!.click();
    await flush();
    expect(w.labels()).toContain('出力履歴を開く');
  });

  it('ホストが downloadFile を申告しなければ、出力履歴を開くボタンだけ', async () => {
    const w = setup({ hostCapabilities: {} });
    await flush();
    expect(w.labels()).toEqual(['出力履歴を開く']);
  });

  it('届いた base64 が壊れていれば（途中が「…」）保存を出さず出力履歴に戻す', async () => {
    const meta = buildPdfFileMeta({
      data: PDF.buffer,
      fileName: 'a.pdf',
      fileUrl: HISTORY_URL,
    });
    const f = meta[PDF_FILE_META_KEY];
    f.blob = f.blob!.slice(0, 4) + '…' + f.blob!.slice(5);
    const w = setup({ meta });
    await flush();
    expect(w.labels()).toEqual(['出力履歴を開く']);
  });

  it('本体が無い（1MB 超）ときは出力履歴を開くボタンと理由を出す', async () => {
    const w = setup({
      meta: buildPdfFileMeta({
        fileName: 'big.pdf',
        fileUrl: HISTORY_URL,
        omitted: 'too_large',
      }),
    });
    await flush();
    expect(w.labels()).toEqual(['出力履歴を開く']);
    expect(w.root.textContent).toContain('PDF が大きいため');
  });

  it('本文を受け取れなかったときは、大きさのせいとは言わない', async () => {
    const w = setup({
      meta: buildPdfFileMeta({
        fileName: 'a.pdf',
        fileUrl: HISTORY_URL,
        omitted: 'unavailable',
      }),
    });
    await flush();
    expect(w.labels()).toEqual(['出力履歴を開く']);
    expect(w.root.textContent).not.toContain('大きい');
    expect(w.root.textContent).toContain('ここからは保存できません');
  });

  it('_meta が無い（生成の失敗など）ときは何も出さない', async () => {
    const w = setup({ meta: null });
    await flush();
    expect(w.root.children).toHaveLength(0);
  });

  it('https 以外の fileUrl はリンクにしない', async () => {
    const w = setup({
      hostCapabilities: {},
      meta: buildPdfFileMeta({
        data: PDF.buffer,
        fileName: 'a.pdf',
        fileUrl: 'javascript:alert(1)',
      }),
    });
    await flush();
    expect(w.labels()).toEqual([]);
  });

  it('親フレームが無い環境でも例外にならず、保存は出さない', async () => {
    const w = setup({ noParent: true });
    await flush();
    expect(w.labels()).toEqual(['出力履歴を開く']);
  });
});
