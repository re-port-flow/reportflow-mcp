import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServer } from './server';
import { adminAuthorizationOptions } from './integration/helpers/createTestClient';
import { resolvePlanNoticeWithoutUpgrade } from './workspace-usage';
import { generatePdfSync, generatePdfsAsync, listDesigns } from './client';

// ─── PRJ-3-2957: ChatGPT App 経路の生成応答にアップグレードの導線を載せない ─────
// OpenAI Plugin guidelines 5.1「Plugins must not ... promote upgrades」。
// createMcpServer が enableWidgets のときだけ生成ツールへ
// resolvePlanNoticeWithoutUpgrade を渡すことを、実際の tools/call で確かめる。

jest.mock('./auth', () => ({
  authorize: jest.fn(),
  requestWithAuth: jest.fn(),
  // 既定の resolver はワークスペースを解決できず plan を付けない
  getAuthWorkspaceId: jest.fn().mockResolvedValue(undefined),
  getAuthHeaders: jest.fn().mockResolvedValue({}),
}));
jest.mock('./client', () => ({
  listDesigns: jest.fn(),
  getDesignParameters: jest.fn(),
  generatePdfSync: jest.fn().mockResolvedValue({
    fileUrl: 'https://re-port-flow.com/ws-1/history',
    requestId: 'r1',
    fileId: 'f1',
  }),
  generatePdfAsync: jest.fn(),
  generatePdfsSync: jest.fn(),
  generatePdfsAsync: jest.fn().mockResolvedValue({ requestId: 'r2' }),
  downloadFile: jest.fn(),
  downloadZip: jest.fn(),
  getGenerationStatus: jest.fn().mockResolvedValue({
    requestId: 'r',
    status: 'failed',
    files: [],
    error: { code: 'PLAN_PAGE_LIMIT_EXCEEDED', message: 'limit' },
  }),
}));
jest.mock('./telemetry/index', () => ({
  telemetryClientFromEnv: () => ({ emit: jest.fn() }),
  withTelemetry: (
    _tc: unknown,
    _name: string,
    fn: (...args: unknown[]) => unknown,
  ) => fn,
}));
jest.mock('./workspace-usage', () => {
  const actual =
    jest.requireActual<typeof import('./workspace-usage')>('./workspace-usage');
  return {
    ...actual,
    resolvePlanNoticeWithoutUpgrade: jest.fn().mockResolvedValue({
      monthlyUsedPages: 3,
      message: 'chatgpt-plan',
    }),
  };
});

const mockedWithoutUpgrade = resolvePlanNoticeWithoutUpgrade as jest.Mock;
const generators: Record<string, jest.Mock> = {
  generate_pdf_sync: generatePdfSync as unknown as jest.Mock,
  generate_pdfs_async: generatePdfsAsync as unknown as jest.Mock,
};

const connect = async (
  enableWidgets: boolean,
  omitUpgradePromotion = false,
  mode: 'http' | 'stdio' = 'http',
) => {
  const server = createMcpServer({
    mode,
    enableWidgets,
    omitUpgradePromotion,
    ...adminAuthorizationOptions(),
  });
  const client = new Client({ name: 'test-client', version: '0.0.0' });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return client;
};

const textOf = (result: unknown): string =>
  ((result as { content: { type: string; text: string }[] }).content ?? [])
    .map((c) => c.text)
    .join('\n');

describe.each([
  [
    'generate_pdf_sync',
    { designId: 'd1', version: 1, content: { fileName: 'a', params: {} } },
  ],
  [
    'generate_pdfs_async',
    { designId: 'd1', version: 1, contents: [{ fileName: 'a', params: {} }] },
  ],
] as const)('%s の plan ブロック (PRJ-3-2957)', (name, args) => {
  beforeEach(() => {
    mockedWithoutUpgrade.mockClear();
    generators[name].mockClear();
  });

  it('ChatGPT App 経路 (enableWidgets) ではアップグレード無しの resolver を使う', async () => {
    const client = await connect(true);
    const result = await client.callTool({ name, arguments: args });
    await client.close();

    expect(generators[name]).toHaveBeenCalledTimes(1);
    expect((result as { isError?: boolean }).isError).toBeFalsy();
    expect(mockedWithoutUpgrade).toHaveBeenCalledTimes(1);
    expect(textOf(result)).toContain('chatgpt-plan');
  });

  it('ほかの経路 (claude.ai 等) では使わない', async () => {
    const client = await connect(false);
    const result = await client.callTool({ name, arguments: args });
    await client.close();

    // 不在だけでなく、生成そのものが成功していることも確かめる
    // (早期のエラー応答でも上の 2 つは通ってしまうため。CodeRabbit の指摘)
    expect(generators[name]).toHaveBeenCalledTimes(1);
    expect((result as { isError?: boolean }).isError).toBeFalsy();
    expect(textOf(result)).toContain(
      name === 'generate_pdf_sync' ? '"requestId": "r1"' : '"requestId": "r2"',
    );
    expect(mockedWithoutUpgrade).not.toHaveBeenCalled();
    expect(textOf(result)).not.toContain('chatgpt-plan');
  });
});

describe('get_generation_status のプラン起因の案内 (PRJ-3-2957)', () => {
  it.each([
    ['ChatGPT App 経路 (enableWidgets)', true, false],
    ['ほかの経路 (claude.ai 等)', false, true],
  ] as const)('%s', async (_label, enableWidgets, hasUpgradeHint) => {
    const client = await connect(enableWidgets);
    const result = await client.callTool({
      name: 'get_generation_status',
      arguments: { requestId: 'r' },
    });
    await client.close();

    const text = textOf(result);
    expect(text).toContain('利用者に伝えて');
    expect(text.includes('アップグレードの案内があれば含めてください')).toBe(
      hasUpgradeHint,
    );
  });
});

// PRJ-3-2957: 上流のエラー本文に入ったアップグレードの勧誘文は、ChatGPT App 経路だけ
// ツールの出力から外す (server.ts の共通ラッパー)。ほかの経路は本文をそのまま返す。
describe('ツール出力のアップグレード勧誘文 (PRJ-3-2957)', () => {
  const upstream =
    'PLAN_PAGE_LIMIT_EXCEEDED: Monthly page limit reached (10 pages). Upgrade your plan or wait until next month.';

  it.each([
    ['ChatGPT App 経路 (enableWidgets)', true],
    ['ほかの経路 (claude.ai 等)', false],
  ] as const)('%s: generate_pdf_sync の失敗', async (_label, enableWidgets) => {
    (generatePdfSync as unknown as jest.Mock).mockRejectedValueOnce(
      new Error(upstream),
    );
    const client = await connect(enableWidgets);
    const result = await client.callTool({
      name: 'generate_pdf_sync',
      arguments: {
        designId: 'd1',
        version: 1,
        content: { fileName: 'a', params: {} },
      },
    });
    await client.close();

    const text = textOf(result);
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(text).toContain('Monthly page limit reached (10 pages).');
    if (enableWidgets) {
      expect(text).not.toMatch(/upgrade/i);
      expect(text).toContain('Wait until next month.');
    } else {
      expect(text).toContain(upstream);
    }
  });
});

// セルフレビューの指摘: 勧誘文の除去は全ツールの出力にかかるので、利用者のデータ
// (テンプレート名など) と自前の案内文は ChatGPT 経路でも変えない。
describe('ChatGPT App 経路でも利用者のデータと自前の案内文は変えない (PRJ-3-2957)', () => {
  it('list_templates: 「アップグレード」を含むテンプレート名をそのまま返す', async () => {
    (listDesigns as unknown as jest.Mock).mockResolvedValue({
      designs: [
        { id: 'd1', label: 'サーバーアップグレード見積書', latestVersion: 1 },
        {
          id: 'd2',
          label: 'upgrade-plan quotation. Upgrade now.',
          latestVersion: 1,
        },
        // 上流の勧誘文と同じ形でも、成功した結果 (利用者のデータ) は変えない
        {
          id: 'd3',
          label: 'プランをアップグレードするか、検討する資料',
          latestVersion: 1,
        },
      ],
    });
    const client = await connect(true);
    const result = await client.callTool({
      name: 'list_templates',
      arguments: {},
    });
    await client.close();

    const text = textOf(result);
    expect(text).toContain('サーバーアップグレード見積書');
    expect(text).toContain('upgrade-plan quotation. Upgrade now.');
    expect(text).toContain('プランをアップグレードするか、検討する資料');
  });

  it('get_generation_status: 「勧めは伝えない」の案内が出力に残る', async () => {
    const client = await connect(true);
    const result = await client.callTool({
      name: 'get_generation_status',
      arguments: { requestId: 'r' },
    });
    await client.close();

    expect(textOf(result)).toContain(
      '本文にアップグレードや購入の勧めが含まれていても、それは伝えないでください。',
    );
  });
});

// PRJ-3-3342: 外部ディレクトリ経由の接続 (`?directory=1` → omitUpgradePromotion) も、
// ChatGPT App 経路と同じく勧誘を外す。widget は開かない (別の設定)。
describe('外部ディレクトリ経由の接続 (omitUpgradePromotion。PRJ-3-3342)', () => {
  const upstream =
    'PLAN_PAGE_LIMIT_EXCEEDED: Monthly page limit reached (10 pages). Upgrade your plan or wait until next month.';

  beforeEach(() => {
    mockedWithoutUpgrade.mockClear();
    generators.generate_pdf_sync.mockClear();
  });

  it('generate_pdf_sync の plan ブロックにアップグレード無しの resolver を使う', async () => {
    const client = await connect(false, true);
    const result = await client.callTool({
      name: 'generate_pdf_sync',
      arguments: {
        designId: 'd1',
        version: 1,
        content: { fileName: 'a', params: {} },
      },
    });
    await client.close();

    expect(generators.generate_pdf_sync).toHaveBeenCalledTimes(1);
    expect((result as { isError?: boolean }).isError).toBeFalsy();
    expect(mockedWithoutUpgrade).toHaveBeenCalledTimes(1);
  });

  it('上限で失敗したとき: 理由は残り、購入の勧めは外れる', async () => {
    (generatePdfSync as unknown as jest.Mock).mockRejectedValueOnce(
      new Error(upstream),
    );
    const client = await connect(false, true);
    const result = await client.callTool({
      name: 'generate_pdf_sync',
      arguments: {
        designId: 'd1',
        version: 1,
        content: { fileName: 'a', params: {} },
      },
    });
    await client.close();

    const text = textOf(result);
    expect((result as { isError?: boolean }).isError).toBe(true);
    expect(text).toContain('Monthly page limit reached (10 pages).');
    expect(text).not.toMatch(/upgrade/i);
  });

  it('get_generation_status: アップグレードの案内を伝えさせない', async () => {
    const client = await connect(false, true);
    const result = await client.callTool({
      name: 'get_generation_status',
      arguments: { requestId: 'r' },
    });
    await client.close();

    const text = textOf(result);
    expect(text).toContain('利用者に伝えて');
    expect(text).not.toContain('アップグレードの案内があれば含めてください');
  });

  it('stdio では効かない (HTTP の接続 URL のクエリでしか選べない)', async () => {
    const client = await connect(false, true, 'stdio');
    const result = await client.callTool({
      name: 'get_generation_status',
      arguments: { requestId: 'r' },
    });
    await client.close();

    expect(textOf(result)).toContain(
      'アップグレードの案内があれば含めてください',
    );
  });
});
