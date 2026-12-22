import { runInNewContext } from 'node:vm';
import { PDF_DOWNLOAD_PROBE_WIDGET_HTML } from './pdf-download-probe';
import {
  buildProbePdf,
  handlePdfDownloadProbe,
  PDF_DOWNLOAD_PROBE_META_KEY,
} from '../tools/pdf-download-probe';

/**
 * PDF ダウンロード検証 widget（PRJ-3-3210）の振る舞いを、埋め込みスクリプトを動かして確かめる。
 * DOM は使う API だけの偽物（design-editor.behavior.spec.ts と同じ方式）。
 */

type Listener = () => void;

class FakeElement {
  children: FakeElement[] = [];
  style = { cssText: '' };
  listeners: Record<string, Listener[]> = {};
  disabled = false;
  type = '';
  href = '';
  download = '';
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
  remove(): void {}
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

const flush = () => new Promise((r) => setImmediate(r));

const setup = (
  opts: {
    variant?: Parameters<typeof handlePdfDownloadProbe>[0]['variant'];
    paddingKb?: number;
    /** 指定すると親フレーム（ホスト）を置き、ui/download-file にこの結果を返す */
    downloadResult?: unknown;
    /** 指定すると ui/download-file に、この文言の error 応答を返す（downloadResult より優先） */
    downloadError?: string;
  } = {},
) => {
  const root = new FakeElement('div');
  const body = new FakeElement('body');
  const meta = handlePdfDownloadProbe(
    { variant: opts.variant, paddingKb: opts.paddingKb },
    { baseUrl: 'https://mcp.stg.re-port-flow.com', request: {} },
  )._meta;
  const messageListeners: ((e: unknown) => void)[] = [];
  const uploads: { resolve: (v: unknown) => void }[] = [];
  const toolCalls: string[] = [];
  const downloads: {
    contents: { resource: { blob: string; uri: string } }[];
  }[] = [];
  const url = {
    createObjectURL: jest.fn(() => 'blob:x'),
    revokeObjectURL: jest.fn(),
  };
  const openai = {
    toolResponseMetadata: {
      [PDF_DOWNLOAD_PROBE_META_KEY]: meta[PDF_DOWNLOAD_PROBE_META_KEY],
    },
    uploadFile: jest.fn(
      () =>
        new Promise((resolve) => {
          uploads.push({ resolve });
        }),
    ),
    getFileDownloadUrl: jest.fn(() =>
      Promise.resolve({ downloadUrl: 'https://x' }),
    ),
    callTool: jest.fn((name: string) => {
      toolCalls.push(name);
      return Promise.resolve({});
    }),
  };
  const win: Record<string, unknown> = {
    openai,
    document: {
      getElementById: (id: string) => (id === 'rf-probe' ? root : null),
      createElement: (tag: string) => new FakeElement(tag),
      body,
    },
    addEventListener: (name: string, fn: (e: unknown) => void) => {
      if (name === 'message') messageListeners.push(fn);
    },
    // Buffer の緩いデコードや独自の正規表現ではなく、Web API と同じ実装で検査する。
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    Blob: class {
      constructor(readonly parts: unknown[]) {}
    },
    File: class {
      constructor(
        readonly parts: unknown[],
        readonly name: string,
      ) {}
    },
    URL: url,
    Uint8Array,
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
  if ('downloadResult' in opts || 'downloadError' in opts) {
    const parent = {
      postMessage: (m: { id?: number; method?: string; params?: unknown }) => {
        if (m.id == null) return;
        if (m.method === 'ui/download-file')
          downloads.push(m.params as (typeof downloads)[number]);
        const result =
          m.method === 'ui/initialize'
            ? { hostCapabilities: { downloadFile: {} } }
            : m.method === 'ui/download-file'
              ? opts.downloadResult
              : {};
        const data =
          m.method === 'ui/download-file' && opts.downloadError != null
            ? {
                jsonrpc: '2.0',
                id: m.id,
                error: { code: -32602, message: opts.downloadError },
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
    PDF_DOWNLOAD_PROBE_WIDGET_HTML.split('<script>')[1]!.split('</script>')[0]!;
  runInNewContext(script, win);
  const buttons = () => root.children.filter((c) => c.tag === 'button');
  const button = (label: string) =>
    buttons().find((b) => b.textContent.startsWith(label))!;
  const resultLog = () =>
    root.children.find(
      (c) => c.tag === 'pre' && c.textContent.startsWith('結果（新しい順'),
    )?.textContent ?? '';
  return {
    root,
    openai,
    uploads,
    toolCalls,
    downloads,
    button,
    resultLog,
    url,
  };
};

describe('pdf-download-probe widget (PRJ-3-3210)', () => {
  it('ツール結果の情報とボタンを描画する', () => {
    const { root, button } = setup();
    expect(root.textContent).toContain('probe data: あり variant=all');
    expect(root.textContent).toContain('uploadFile');
    expect(button('window.openai.uploadFile')).toBeDefined();
  });

  it('upload の完了前に別の操作で描き直されても、同じ操作を二重に始めない', async () => {
    const { openai, uploads, button } = setup();
    button('window.openai.uploadFile').click();
    await flush();
    expect(openai.uploadFile).toHaveBeenCalledTimes(1);
    // 別の操作が先に終わって描き直される
    button('比較用').click();
    await flush();
    const again = button('window.openai.uploadFile');
    expect(again.disabled).toBe(true);
    expect(again.textContent).toContain('実行中');
    again.click();
    await flush();
    expect(openai.uploadFile).toHaveBeenCalledTimes(1);

    // 完了したら押せるようになり、結果を記録する
    uploads[0]!.resolve({ fileId: 'file_1' });
    await flush();
    await flush();
    const done = button('window.openai.uploadFile');
    expect(done.disabled).toBe(false);
    expect(openai.getFileDownloadUrl).toHaveBeenCalledWith({
      fileId: 'file_1',
    });
  });

  it('記録の呼び出しが同期の例外を投げても、実行中の状態を解除する', async () => {
    const { openai, uploads, button } = setup();
    openai.callTool.mockImplementation(() => {
      throw new Error('sync failure');
    });
    button('window.openai.uploadFile').click();
    await flush();
    uploads[0]!.resolve({ fileId: 'file_1' });
    await flush();
    await flush();
    const done = button('window.openai.uploadFile');
    expect(done.disabled).toBe(false);
    expect(done.textContent).not.toContain('実行中');
  });

  it('結果は新しい順にボタンより上へ出し、文字色を明示する', async () => {
    const { root, openai, button, resultLog } = setup();
    openai.uploadFile.mockImplementation(() =>
      Promise.reject(new Error('upload denied')),
    );
    button('比較用').click();
    await flush();
    button('window.openai.uploadFile').click();
    await flush();
    await flush();
    const lines = resultLog().split('\n');
    expect(lines[0]).toBe('結果（新しい順・2 件）');
    expect(lines[1]).toBe('upload-file → rejected (upload denied)');
    expect(lines[2]).toContain('anchor-download → resolved');
    const logIndex = root.children.findIndex((c) =>
      c.textContent.startsWith('結果（新しい順'),
    );
    const firstButton = root.children.findIndex((c) => c.tag === 'button');
    expect(logIndex).toBeLessThan(firstButton);
    // 暗色テーマでも読めるよう、ボタンの文字色を指定する
    expect(button('比較用').style.cssText).toContain('color:#111827');
  });

  it('<a download> の比較で作った Blob URL は、ダウンロードが始まる時間を置いてから手放す', () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      const { button, url } = setup();
      button('比較用').click();
      expect(url.createObjectURL).toHaveBeenCalledTimes(1);
      // すぐには手放さない（保存前に URL が無効にならないように）
      jest.advanceTimersByTime(1_000);
      expect(url.revokeObjectURL).not.toHaveBeenCalled();
      jest.advanceTimersByTime(29_000);
      expect(url.revokeObjectURL).toHaveBeenCalledWith('blob:x');
    } finally {
      jest.useRealTimers();
    }
  });

  it('ui/download-file が isError: true で返したら、その値と本文を記録する', async () => {
    const { button, resultLog } = setup({
      downloadResult: {
        isError: true,
        content: [{ type: 'text', text: 'download not supported' }],
      },
    });
    await flush();
    await flush();
    button('ui/download-file（resource_link・https）').click();
    for (let i = 0; i < 5; i++) await flush();
    expect(resultLog()).toContain(
      'dl-link → resolved-isError (result keys=isError,content isError=true text=download not supported)',
    );
  });

  it('PDF 本体を載せない variant では、本体を使うボタンだけ no-data にし、resource_link のボタンは動かす', async () => {
    const { button, resultLog } = setup({
      variant: 'resource_link',
      downloadResult: {},
    });
    await flush();
    await flush();
    button('比較用').click();
    await flush();
    expect(resultLog()).toContain('anchor-download → no-data');
    expect(resultLog()).toContain('all か widget_only で呼び直す');
    button('ui/download-file（resource_link・https）').click();
    for (let i = 0; i < 5; i++) await flush();
    expect(resultLog()).toContain('dl-link → resolved');
  });

  it('ツールの呼び出しが断られた結果では、届いていないではなく断られたと記録する', async () => {
    const { openai, button, resultLog } = setup();
    openai.toolResponseMetadata = {
      [PDF_DOWNLOAD_PROBE_META_KEY]: handlePdfDownloadProbe(
        { paddingKb: 64 },
        { baseUrl: 'https://mcp.stg.re-port-flow.com', request: {} },
      )._meta[PDF_DOWNLOAD_PROBE_META_KEY],
    };
    button('比較用').click();
    await flush();
    expect(resultLog()).toContain(
      'ツールの呼び出しが断られた（padding_requires_single_variant）',
    );
  });

  it('埋め込み blob のボタンは、受け取った blob の長さと Base64 として読めるかを結果に付ける', async () => {
    const { root, button, resultLog } = setup({
      downloadResult: { isError: false },
    });
    await flush();
    await flush();
    const size = Buffer.from(
      (
        handlePdfDownloadProbe(
          {},
          { baseUrl: 'https://mcp.stg.re-port-flow.com', request: {} },
        )._meta[PDF_DOWNLOAD_PROBE_META_KEY] as { files: { blob: string }[] }
      ).files[0]!.blob,
      'base64',
    ).length;
    const expected = 4 * Math.ceil(size / 3);
    expect(root.textContent).toContain(
      `blob len=${expected}/期待${expected} atob=ok`,
    );
    button('ui/download-file（埋め込み blob・英数字名）').click();
    for (let i = 0; i < 5; i++) await flush();
    expect(resultLog()).toContain(
      `dl-embedded-ascii → resolved (blob len=${expected}/期待${expected} atob=ok mod4=0 ws=0 invalid=none / result keys=isError isError=false)`,
    );
  });

  it('ホストが途中で切った blob は、長さが足りず Base64 として読めないと記録する', async () => {
    const { openai, button, resultLog } = setup({ downloadResult: {} });
    const meta = openai.toolResponseMetadata[PDF_DOWNLOAD_PROBE_META_KEY] as {
      files: { blob: string; size: number }[];
    };
    const full = meta.files[0]!.blob;
    // 4 の倍数でない長さで切ると atob は例外を投げる
    meta.files[0]!.blob = full.slice(0, full.length - 3);
    await flush();
    await flush();
    button('ui/download-file（埋め込み blob・英数字名）').click();
    for (let i = 0; i < 5; i++) await flush();
    expect(resultLog()).toContain(
      `blob len=${full.length - 3}/期待${4 * Math.ceil(meta.files[0]!.size / 3)} atob=ng`,
    );
  });

  it('整形された複数行のエラー文は、空白をまとめてから記録する', async () => {
    const { openai, button, resultLog } = setup();
    openai.uploadFile.mockImplementation(() =>
      Promise.reject(
        new Error('[\n  {\n    "message": "Invalid Base64 string"\n  }\n]'),
      ),
    );
    button('window.openai.uploadFile').click();
    await flush();
    await flush();
    expect(resultLog()).toContain(
      'upload-file → rejected ([ { "message": "Invalid Base64 string" } ])',
    );
  });

  it('埋め込み blob のボタンで長いエラー文が返っても、検査結果と末尾の文言を両方残す', async () => {
    // ホストの zod 形式のエラー（整形後も長い）。末尾に一番見たい文言が来る
    const longError =
      '[ ' +
      Array.from(
        { length: 6 },
        (_, i) =>
          `{ "code": "custom", "path": [ "params", "contents", ${i}, "resource", "blob" ] }, `,
      ).join('') +
      '{ "message": "Invalid Base64 string" } ]';
    expect(longError.length).toBeGreaterThan(280);
    const { button, resultLog } = setup({ downloadError: longError });
    await flush();
    await flush();
    button('ui/download-file（埋め込み blob・英数字名）').click();
    for (let i = 0; i < 5; i++) await flush();
    const line = resultLog()
      .split('\n')
      .find((l) => l.startsWith('dl-embedded-ascii → rejected'))!;
    expect(line).toMatch(
      /\(blob len=\d+\/期待\d+ atob=ok mod4=0 ws=0 invalid=none \/ \[ \{ "code"/,
    );
    expect(line).toContain('…');
    expect(line).toContain('"message": "Invalid Base64 string" } ])');
  });

  it('各ボタンの結果を pdf_download_probe_report で記録する', async () => {
    const { toolCalls, button } = setup();
    button('比較用').click();
    await flush();
    expect(toolCalls).toContain('pdf_download_probe_report');
  });

  it('期待長より増えた不正 blob の最初の不正文字を、本文を漏らさず記録する', async () => {
    const { openai, button, resultLog } = setup({
      downloadError: 'Invalid Base64 string',
    });
    const meta = openai.toolResponseMetadata[PDF_DOWNLOAD_PROBE_META_KEY] as {
      files: { blob: string; size: number }[];
    };
    const f = meta.files[0]!;
    const original = f.blob;
    f.blob += '\n!PRIVATE_PAYLOAD';
    await flush();
    await flush();
    button('ui/download-file（埋め込み blob・英数字名）').click();
    for (let i = 0; i < 5; i++) await flush();
    expect(resultLog()).toContain(
      `blob len=${f.blob.length}/期待${original.length} atob=ng`,
    );
    expect(resultLog()).toContain(`ws=1 invalid=${original.length + 1}:U+21`);
    expect(resultLog()).not.toContain('PRIVATE_PAYLOAD');
    expect(resultLog()).toContain('Invalid Base64 string');
  });

  it('空白だけ増えた有効な Base64 と、同じ長さで不正文字に置き換わった Base64 を区別する', async () => {
    const { openai, button, resultLog } = setup({ downloadResult: {} });
    const meta = openai.toolResponseMetadata[PDF_DOWNLOAD_PROBE_META_KEY] as {
      files: { blob: string }[];
    };
    const original = meta.files[0]!.blob;
    meta.files[0]!.blob = '\n' + original;
    await flush();
    await flush();
    button('ui/download-file（埋め込み blob・英数字名）').click();
    for (let i = 0; i < 5; i++) await flush();
    expect(resultLog()).toContain('atob=ok mod4=1 ws=1 invalid=none');
    meta.files[0]!.blob = '!' + original.slice(1);
    button('ui/download-file（埋め込み blob・英数字名）').click();
    for (let i = 0; i < 5; i++) await flush();
    expect(resultLog()).toContain('atob=ng mod4=0 ws=0 invalid=0:U+21');
  });

  it.each([0, 512, 2048])(
    'localControlFile は受信 blob を使わず、同じサイズの正しい PDF を作る（paddingKb=%i）',
    async (paddingKb) => {
      const { openai, button, downloads, resultLog } = setup({
        variant: 'widget_only',
        paddingKb,
        downloadResult: {},
      });
      const meta = openai.toolResponseMetadata[PDF_DOWNLOAD_PROBE_META_KEY] as {
        files: { blob: string; size: number }[];
      };
      const size = meta.files[0]!.size;
      // 大きな _meta の中身が壊れた場合も、比較用 PDF は正しいまま。
      meta.files[0]!.blob = '!broken';
      await flush();
      await flush();
      button('ui/download-file（ウィジェット内生成・同サイズ）').click();
      for (let i = 0; i < 5; i++) await flush();
      expect(downloads).toHaveLength(1);
      const resource = downloads[0]!.contents[0]!.resource;
      const pdf = Buffer.from(globalThis.atob(resource.blob), 'latin1');
      expect(pdf.length).toBe(size);
      expect(resource.uri).toBe('file:///reportflow-local-control.pdf');
      const text = pdf.toString('latin1');
      expect(text.startsWith('%PDF-1.4\n')).toBe(true);
      expect(text.endsWith('%%EOF\n')).toBe(true);
      const xref = Number(text.match(/startxref\n(\d+)\n/)![1]);
      expect(text.slice(xref, xref + 4)).toBe('xref');
      // xref が指す全オブジェクトも検証する（詰め物で位置を壊さない）。
      const rows = text.slice(xref).split('\n');
      for (let i = 1; i <= 5; i++) {
        expect(text.slice(Number(rows[i + 2]!.slice(0, 10)))).toMatch(
          new RegExp(`^${i} 0 obj\\n`),
        );
      }
      expect(resultLog()).toContain(
        `dl-local-control → resolved (local size=${size} blob len=`,
      );
      expect(resultLog()).toContain('atob=ok mod4=0 ws=0 invalid=none');
    },
  );

  it.each([
    ...[0, 1, 2].map((n) => buildProbePdf('widget-local-control').length + n),
    ...[1183, 10184, 100185, 1000186, 10000187].flatMap((n) => [
      n - 1,
      n,
      n + 1,
    ]),
  ])(
    'localControlFile は最小サイズと旧桁境界の前後でもxref位置を保つ（size=%i）',
    async (size) => {
      const { openai, button, downloads } = setup({ downloadResult: {} });
      const meta = openai.toolResponseMetadata[PDF_DOWNLOAD_PROBE_META_KEY] as {
        files: { size: number }[];
      };
      meta.files[0]!.size = size;
      await flush();
      await flush();
      button('ui/download-file（ウィジェット内生成・同サイズ）').click();
      for (let i = 0; i < 5; i++) await flush();
      expect(downloads).toHaveLength(1);
      const text = globalThis.atob(downloads[0]!.contents[0]!.resource.blob);
      expect(text.length).toBe(size);
      const xref = Number(text.match(/startxref\n(\d+)\n/)![1]);
      const seed = buildProbePdf('widget-local-control').toString('latin1');
      expect(xref).toBe(Number(seed.match(/startxref\n(\d+)\n/)![1]));
      expect(text.slice(xref, xref + 4)).toBe('xref');
      const rows = text.slice(xref).split('\n');
      for (let i = 1; i <= 5; i++) {
        expect(text.slice(Number(rows[i + 2]!.slice(0, 10)))).toMatch(
          new RegExp(`^${i} 0 obj\\n`),
        );
      }
    },
    // VM 内で約 10 MB の文字列を作るケースを含む。
    30_000,
  );

  it.each([NaN, -1, 1, 0.5, 22 * 1024 * 1024, '525000'])(
    'localControlFile は範囲外や数字以外の size=%s でダウンロードしない',
    async (size) => {
      const { openai, button, downloads, resultLog } = setup({
        downloadResult: {},
      });
      const meta = openai.toolResponseMetadata[PDF_DOWNLOAD_PROBE_META_KEY] as {
        files: { size: unknown }[];
      };
      meta.files[0]!.size = size;
      await flush();
      await flush();
      button('ui/download-file（ウィジェット内生成・同サイズ）').click();
      for (let i = 0; i < 5; i++) await flush();
      expect(downloads).toHaveLength(0);
      expect(resultLog()).toContain(
        'dl-local-control → rejected (比較用 size が範囲外)',
      );
      expect(
        button('ui/download-file（ウィジェット内生成・同サイズ）').disabled,
      ).toBe(false);
    },
  );
});
