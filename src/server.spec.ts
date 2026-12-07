import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { contentDtoSchema, createMcpServer } from './server';
import { getAuthWorkspaceId } from './auth';
import {
  adminAuthorizationOptions,
  authorizationOptions,
  fixedAuthorization,
} from './integration/helpers/createTestClient';
import { DESIGN_EDITOR_WIDGET_URI } from './widgets/design-editor';
import { DESIGN_EDITOR_TOOL_NAMES } from './tools/design-editor-common';
import {
  CHATGPT_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
} from './instructions';
import { SUPPORTED_SCOPES } from './config';
import { securitySchemesForTool } from './oauth-scopes';
import { SAMPLE_GENERATION_POLICY } from './tools/sample-policy';
import {
  TEMPLATE_LIST_WIDGET_URI,
  WIDGET_MIME_TYPE,
} from './widgets/template-list';

// ─── createMcpServer 用モック ──────────────────────────────────────────────
jest.mock('./auth', () => ({
  authorize: jest.fn(),
  requestWithAuth: jest.fn(),
  getAuthWorkspaceId: jest.fn(),
}));
jest.mock('./client', () => ({
  listDesigns: jest.fn(),
  getDesignParameters: jest.fn(),
  generatePdfSync: jest.fn(),
  generatePdfAsync: jest.fn(),
  generatePdfsSync: jest.fn(),
  generatePdfsAsync: jest.fn(),
  downloadFile: jest.fn(),
  downloadZip: jest.fn(),
  getGenerationStatus: jest.fn(),
}));
jest.mock('./roots/index', () => ({
  resolveDefaultOutputDir: jest.fn(),
  resolveAllowedRoots: jest.fn(),
}));
jest.mock('./sampling/request', () => ({
  requestSamplingText: jest.fn(),
}));
// withTelemetry でラップされたツール名を記録する (テレメトリ計上対象の検証用)
const mockTelemetryWrappedTools: string[] = [];
jest.mock('./telemetry/index', () => ({
  telemetryClientFromEnv: () => ({ emit: jest.fn() }),
  withTelemetry: (
    _tc: unknown,
    name: string,
    fn: (...args: unknown[]) => unknown,
  ) => {
    mockTelemetryWrappedTools.push(name);
    return (...args: unknown[]) => fn(...args);
  },
}));

// ─── ToolAnnotations テスト (WS2c / Anthropic Directory 提出要件) ──────────
describe('Tool annotations (WS2c)', () => {
  /**
   * createMcpServer を InMemoryTransport 経由で Client に接続し、
   * tools/list レスポンスのアノテーションを検証する。
   */
  const getTools = async (
    mode: 'stdio' | 'http' = 'stdio',
    enableWidgets = false,
  ) => {
    const server = createMcpServer({
      mode,
      enableWidgets,
      ...adminAuthorizationOptions(),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const { tools } = await client.listTools();
    await client.close();
    return tools;
  };

  const findTool = (
    tools: Awaited<ReturnType<typeof getTools>>,
    name: string,
  ) => {
    const tool = tools.find((t) => t.name === name);
    expect(tool).toBeDefined();
    return tool!;
  };

  describe('stdio モード', () => {
    let tools: Awaited<ReturnType<typeof getTools>>;

    beforeAll(async () => {
      tools = await getTools('stdio');
    });

    it('authenticate: title と openWorldHint=true, destructiveHint=false', () => {
      const tool = findTool(tools, 'authenticate');
      expect(tool.annotations?.title).toBe('Authenticate with Re:port Flow');
      expect(tool.annotations?.openWorldHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
    });

    it('get_design_parameters: readOnlyHint=true, idempotentHint=true', () => {
      const tool = findTool(tools, 'get_design_parameters');
      expect(tool.annotations?.title).toBe('Get Template Parameters');
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.idempotentHint).toBe(true);
    });

    it('list_templates: readOnlyHint=true, idempotentHint=true', () => {
      const tool = findTool(tools, 'list_templates');
      expect(tool.annotations?.title).toBe('List Re:port Flow Templates');
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.idempotentHint).toBe(true);
    });

    it('generate_pdf_sync: readOnlyHint=false, destructiveHint=false, idempotentHint=false', () => {
      const tool = findTool(tools, 'generate_pdf_sync');
      expect(tool.annotations?.title).toBe('Generate PDF (sync)');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(false);
      // url 型パラメータの任意の URL を生成時に取りに行く (PRJ-3-2957)
      expect(tool.annotations?.openWorldHint).toBe(true);
    });

    it('generate_pdf_async: readOnlyHint=false, destructiveHint=false, idempotentHint=false', () => {
      const tool = findTool(tools, 'generate_pdf_async');
      expect(tool.annotations?.title).toBe('Generate PDF (async)');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(false);
    });

    it('generate_pdfs_sync: readOnlyHint=false, destructiveHint=false, idempotentHint=false', () => {
      const tool = findTool(tools, 'generate_pdfs_sync');
      expect(tool.annotations?.title).toBe('Generate Multiple PDFs (sync)');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(false);
    });

    it('generate_pdfs_async: readOnlyHint=false, destructiveHint=false, idempotentHint=false', () => {
      const tool = findTool(tools, 'generate_pdfs_async');
      expect(tool.annotations?.title).toBe('Generate Multiple PDFs (async)');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(false);
      // url 型パラメータの任意の URL を生成時に取りに行く (PRJ-3-2957)
      expect(tool.annotations?.openWorldHint).toBe(true);
    });

    it('download_file: readOnlyHint=false (writes to disk), idempotentHint=true', () => {
      const tool = findTool(tools, 'download_file');
      // 仕様変更（情報設計 用語統一 2026-09）
      expect(tool.annotations?.title).toBe('Download Generated PDF');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
    });

    it('download_zip: readOnlyHint=false (writes to disk), idempotentHint=true', () => {
      const tool = findTool(tools, 'download_zip');
      expect(tool.annotations?.title).toBe('Download Batch ZIP');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
    });

    it('get_generation_status: readOnlyHint=true, idempotentHint=true (PRJ-3-2018)', () => {
      const tool = findTool(tools, 'get_generation_status');
      expect(tool.annotations?.title).toBe('Get PDF Generation Status');
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    });

    it('suggest_params: readOnlyHint=true', () => {
      const tool = findTool(tools, 'suggest_params');
      expect(tool.annotations?.title).toBe('Suggest Parameters via Sampling');
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it('search: readOnlyHint=true, idempotentHint=true, openWorldHint=false (ChatGPT Apps 規約)', () => {
      const tool = findTool(tools, 'search');
      expect(tool.annotations?.title).toBe('Search Re:port Flow Templates');
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    });

    it('fetch: readOnlyHint=true, idempotentHint=true, openWorldHint=false (ChatGPT Apps 規約)', () => {
      const tool = findTool(tools, 'fetch');
      expect(tool.annotations?.title).toBe(
        'Fetch Re:port Flow Template Details',
      );
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    });

    it('search_gallery_templates: readOnlyHint=true, idempotentHint=true, openWorldHint=false (PRJ-3-1237)', () => {
      const tool = findTool(tools, 'search_gallery_templates');
      expect(tool.annotations?.title).toBe('Search Public Template Gallery');
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    });

    it('get_gallery_template: readOnlyHint=true, idempotentHint=true, openWorldHint=false (PRJ-3-1237)', () => {
      const tool = findTool(tools, 'get_gallery_template');
      expect(tool.annotations?.title).toBe(
        'Get Public Gallery Template Details',
      );
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.idempotentHint).toBe(true);
      expect(tool.annotations?.openWorldHint).toBe(false);
    });

    it('copy_gallery_template: readOnlyHint=false, destructiveHint=false, idempotentHint=false (PRJ-3-1238)', () => {
      const tool = findTool(tools, 'copy_gallery_template');
      expect(tool.annotations?.title).toBe(
        'Copy Gallery Template to Workspace',
      );
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(false);
      expect(tool.annotations?.openWorldHint).toBe(false);
    });

    it('copy_gallery_template のスキーマにワークスペース指定の引数がない (PRJ-3-1238)', () => {
      // 複製先は JWT の workspace_id 固定。AI にワークスペース ID を
      // 推測・指定させる引数を公開しないことをスキーマで固定する
      const tool = findTool(tools, 'copy_gallery_template');
      const properties = Object.keys(
        (tool.inputSchema as { properties?: Record<string, unknown> })
          .properties ?? {},
      );
      expect(properties).toEqual(['slug']);
    });

    it('ギャラリーツール 3 種は withTelemetry でラップされる (integration.mcp.invoked 計上対象)', () => {
      expect(mockTelemetryWrappedTools).toEqual(
        expect.arrayContaining([
          'search_gallery_templates',
          'get_gallery_template',
          'copy_gallery_template',
        ]),
      );
    });
  });

  describe('http モード', () => {
    let tools: Awaited<ReturnType<typeof getTools>>;

    beforeAll(async () => {
      tools = await getTools('http');
    });

    it('authenticate は http モードでは登録されない', () => {
      expect(tools.find((t) => t.name === 'authenticate')).toBeUndefined();
    });

    it('get_design_parameters: readOnlyHint=true, idempotentHint=true', () => {
      const tool = findTool(tools, 'get_design_parameters');
      expect(tool.annotations?.readOnlyHint).toBe(true);
      expect(tool.annotations?.idempotentHint).toBe(true);
    });

    it('generate_pdf_sync: readOnlyHint=false, destructiveHint=false, idempotentHint=false', () => {
      const tool = findTool(tools, 'generate_pdf_sync');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(false);
      // ChatGPT アプリ審査の指摘 (PRJ-3-2957): 任意の URL を取りに行くので true
      expect(tool.annotations?.openWorldHint).toBe(true);
    });

    it('generate_pdfs_async: openWorldHint=true (PRJ-3-2957)', () => {
      const tool = findTool(tools, 'generate_pdfs_async');
      expect(tool.annotations?.openWorldHint).toBe(true);
    });

    // PRJ-3-2280: 説明文だけを変えた。公開される説明に方針の文が載り、入力項目は変わらない。
    it('get_design_parameters / generate_pdf_sync: 説明にサンプル方針が載り、入力項目は変わらない', () => {
      const params = findTool(tools, 'get_design_parameters');
      expect(params.description).toContain(SAMPLE_GENERATION_POLICY);
      expect(Object.keys(params.inputSchema.properties ?? {}).sort()).toEqual([
        'designId',
        'version',
      ]);
      expect(params.inputSchema.required ?? []).toEqual(['designId']);

      const sync = findTool(tools, 'generate_pdf_sync');
      expect(sync.description).toContain(SAMPLE_GENERATION_POLICY);
      expect(Object.keys(sync.inputSchema.properties ?? {}).sort()).toEqual([
        'content',
        'designId',
        'version',
      ]);
    });

    it('generate_pdfs_async: readOnlyHint=false, destructiveHint=false, idempotentHint=false', () => {
      const tool = findTool(tools, 'generate_pdfs_async');
      expect(tool.annotations?.readOnlyHint).toBe(false);
      expect(tool.annotations?.destructiveHint).toBe(false);
      expect(tool.annotations?.idempotentHint).toBe(false);
    });

    it('suggest_params: readOnlyHint=true', () => {
      const tool = findTool(tools, 'suggest_params');
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    // generate_pdfs_async が http でも登録されるので、その状態確認も両モードに置く。
    it('get_generation_status は http モードでも登録される (PRJ-3-2018)', () => {
      const tool = findTool(tools, 'get_generation_status');
      expect(tool.annotations?.readOnlyHint).toBe(true);
    });

    it('search / fetch は http モードでも登録される (ChatGPT Apps 経路)', () => {
      expect(tools.find((t) => t.name === 'search')).toBeDefined();
      expect(tools.find((t) => t.name === 'fetch')).toBeDefined();
    });

    it('widget 無効の http (claude.ai 経路) では search に _meta を付けない', () => {
      // enableWidgets を渡していない getTools('http') の結果。claude.ai 等の
      // 汎用クライアントには widget の outputTemplate を見せない。
      const tool = findTool(tools, 'search') as {
        _meta?: Record<string, unknown>;
      };
      expect(tool._meta?.['openai/outputTemplate']).toBeUndefined();
    });

    it('ギャラリーツール 3 種は http モードでも登録される (PRJ-3-1237 / PRJ-3-1238)', () => {
      const searchGallery = findTool(tools, 'search_gallery_templates');
      expect(searchGallery.annotations?.readOnlyHint).toBe(true);
      const getGallery = findTool(tools, 'get_gallery_template');
      expect(getGallery.annotations?.readOnlyHint).toBe(true);
      const copyGallery = findTool(tools, 'copy_gallery_template');
      expect(copyGallery.annotations?.readOnlyHint).toBe(false);
      expect(copyGallery.annotations?.destructiveHint).toBe(false);
    });
  });
});

// ─── initialize instructions (PRJ-3-1373) ──────────────────────────────────
// 接続直後にクライアント AI 側から初回生成を提案させるための指示文。
// ここで通るのは旧仕様 (initialize) 経路: InMemoryTransport への直 connect は
// 2025-11-25 でネゴシエートされる (実測)。2026-07-28 の server/discover 応答に
// 載ることは http-server-modern.spec.ts が実 HTTP 経路で別に固定する。
describe('McpServer instructions (PRJ-3-1373)', () => {
  const getInstructions = async (
    mode: 'stdio' | 'http',
    enableWidgets = false,
  ) => {
    const server = createMcpServer({
      mode,
      enableWidgets,
      ...adminAuthorizationOptions(),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const instructions = client.getInstructions();
    await client.close();
    return instructions;
  };

  it.each(['stdio', 'http'] as const)(
    '%s モード: 確定文案がそのまま instructions として返る',
    async (mode) => {
      expect(await getInstructions(mode)).toBe(SERVER_INSTRUCTIONS);
    },
  );

  it('HTTP の ChatGPT App 経路 (enableWidgets) だけ ChatGPT 用の文案を返す (PRJ-3-2957)', async () => {
    expect(await getInstructions('http', true)).toBe(
      CHATGPT_SERVER_INSTRUCTIONS,
    );
    // stdio は enableWidgets を渡しても widget を開かないので共通の文案のまま
    expect(await getInstructions('stdio', true)).toBe(SERVER_INSTRUCTIONS);
  });

  it('ChatGPT 用の文案: 依頼前の勧誘とアップグレードの導線を含まない (PRJ-3-2957)', () => {
    // OpenAI Plugin guidelines 3.3a（redirect the interaction）と 5.1（promote upgrades）
    expect(CHATGPT_SERVER_INSTRUCTIONS).not.toContain('upgrade link');
    expect(CHATGPT_SERVER_INSTRUCTIONS).not.toContain('upgrade guidance');
    expect(CHATGPT_SERVER_INSTRUCTIONS).not.toContain('relay that error text');
    // 上流のエラー本文には「Upgrade your plan ...」が入るので、理由だけを伝えさせる
    // (PR #232 のレビュー指摘)
    expect(CHATGPT_SERVER_INSTRUCTIONS).toContain(
      'Do not pass on suggestions to upgrade or buy',
    );
    expect(CHATGPT_SERVER_INSTRUCTIONS).not.toMatch(/proactively/i);
    expect(CHATGPT_SERVER_INSTRUCTIONS).not.toContain('has just connected');
    expect(CHATGPT_SERVER_INSTRUCTIONS).not.toContain(
      'Never end the conversation',
    );
    // 利用者の依頼を正しくこなすための指示は共通のまま残す
    expect(CHATGPT_SERVER_INSTRUCTIONS).toContain('Never invent business data');
    expect(CHATGPT_SERVER_INSTRUCTIONS).toContain(
      'Never invent plan or usage figures',
    );
    expect(CHATGPT_SERVER_INSTRUCTIONS).toContain('output pages, not PDFs');
    expect(CHATGPT_SERVER_INSTRUCTIONS).toContain(
      'Reply in the language the user writes in',
    );
    const flow = [
      'list_templates',
      'search_gallery_templates',
      'copy_gallery_template',
      'get_design_parameters',
      'generate_pdf_sync',
    ];
    const positions = flow.map((name) =>
      CHATGPT_SERVER_INSTRUCTIONS.indexOf(name),
    );
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('文案に初回導線の 5 ツールが導線順で含まれる', () => {
    // 文面を書き換えても導線そのものが壊れていないことを見る
    // (ツール名のタイポ・順序入れ替えはクライアント AI の初回行動を直接壊す)。
    // 先頭が list_templates であることが特に重要: ギャラリー複製から始めると、
    // 既にテンプレを持つワークスペースで重複デザインを作る (PR #120 の指摘)。
    const flow = [
      'list_templates',
      'search_gallery_templates',
      'copy_gallery_template',
      'get_design_parameters',
      'generate_pdf_sync',
    ];
    for (const name of flow) {
      expect(SERVER_INSTRUCTIONS).toContain(name);
    }
    const positions = flow.map((name) => SERVER_INSTRUCTIONS.indexOf(name));
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('plan ブロックの伝達を求めつつ、失敗時のエラー本文まで黙らせない', () => {
    // 上限到達の生成は失敗して catch 節から返るため `plan` が付かない
    // = 導線が最も要る瞬間に必ず不在になる (PR #123 のレビュー指摘)。
    // 「無ければ黙れ」と書くと、サーバーが返したアップグレード案内まで
    // 握りつぶさせることになる。禁じるのは自前の推測だけ。
    expect(SERVER_INSTRUCTIONS).toContain('"plan" block');
    expect(SERVER_INSTRUCTIONS).toContain('Never invent plan or usage figures');
    expect(SERVER_INSTRUCTIONS).toContain('relay that error text');
    // 単位の取り違え (ページ数を「件数」と読む) を防ぐ 1 文
    // 仕様変更（情報設計 用語統一 2026-09）
    expect(SERVER_INSTRUCTIONS).toContain('output pages, not PDFs');
  });

  it('テンプレ 0 件 (list_templates が空) の扱いに触れている', () => {
    // 新規ワークスペースはデザイン 0 件で始まる (reposts-api WorkspaceUsecase.create が
    // 採番するのは ApplicationToken のみ)。ここで会話が止まると初回生成に到達しない。
    // 仕様変更（情報設計 用語統一 2026-09）
    expect(SERVER_INSTRUCTIONS).toContain('no templates');
    expect(SERVER_INSTRUCTIONS).toContain(
      'Never end the conversation at an empty template list',
    );
  });
});

// ─── Apps SDK widget (Phase 2 / PR-2) ──────────────────────────────────────
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { listDesigns } = require('./client') as {
  listDesigns: jest.Mock;
};

describe('Apps SDK widget wiring (PR-2)', () => {
  // resources/list は design-parameters の ResourceTemplate 列挙で listDesigns を
  // 呼ぶため、空一覧を返すモックを与える (未設定だと undefined.designs で失敗する)。
  beforeEach(() => {
    listDesigns.mockResolvedValue({ designs: [] });
  });

  const connect = async (mode: 'stdio' | 'http', enableWidgets = false) => {
    const server = createMcpServer({
      mode,
      enableWidgets,
      ...adminAuthorizationOptions(),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return { client, close: () => client.close() };
  };

  it('http + widget 有効 (ChatGPT App 経路): ui:// widget リソースが読め search に _meta が付く', async () => {
    const { client, close } = await connect('http', true);
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toContain(TEMPLATE_LIST_WIDGET_URI);

    const read = await client.readResource({ uri: TEMPLATE_LIST_WIDGET_URI });
    const content = read.contents[0];
    expect(content.mimeType).toBe(WIDGET_MIME_TYPE);
    // SDK v2 では contents が text / blob variant の判別 union のため絞り込む。
    const html = 'text' in content ? String(content.text) : '';
    expect(html).toContain('reportflow-templates');
    // 防御的実装: 配列ガードと http(s) スキーム限定 (DOM-based XSS 対策) を含む
    expect(html).toContain('Array.isArray');
    expect(html).toContain('safeUrl');

    const { tools } = await client.listTools();
    const search = tools.find((t) => t.name === 'search') as {
      _meta?: Record<string, unknown>;
    };
    expect(search?._meta?.['openai/outputTemplate']).toBe(
      TEMPLATE_LIST_WIDGET_URI,
    );
    await close();
  });

  // PRJ-3-2707: ChatGPT ではウィジェットに structuredContent が届かず _meta だけが届くことが
  // あった。ChatGPT App 経路では同じ内容を _meta にも載せ、それ以外の経路の結果は変えない
  it.each([
    ['http + widget 有効 (ChatGPT App 経路)', true],
    ['http + widget 無効 (claude.ai 経路)', false],
  ] as const)(
    '%s: search の結果の _meta に表示内容を重ねるか',
    async (_label, enableWidgets) => {
      listDesigns.mockResolvedValue({
        designs: [{ id: 'd1', label: '請求書', latestVersion: 2 }],
      });
      const { client, close } = await connect('http', enableWidgets);
      const result = (await client.callTool({
        name: 'search',
        arguments: { query: '' },
      })) as {
        structuredContent?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      };
      expect(result.structuredContent).toMatchObject({
        results: [expect.objectContaining({ id: 'd1@2', title: '請求書' })],
      });
      if (enableWidgets) {
        expect(result._meta?.['reportflow/view']).toEqual(
          result.structuredContent,
        );
      } else {
        expect(result._meta?.['reportflow/view']).toBeUndefined();
      }
      await close();
    },
  );

  it('http + widget 無効 (claude.ai 経路): widget リソースも search の _meta も出さない', async () => {
    const { client, close } = await connect('http', false);
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).not.toContain(TEMPLATE_LIST_WIDGET_URI);

    const { tools } = await client.listTools();
    const search = tools.find((t) => t.name === 'search') as {
      _meta?: Record<string, unknown>;
    };
    expect(search?._meta?.['openai/outputTemplate']).toBeUndefined();
    await close();
  });

  describe('Slack 状態カードの opt-in (PRJ-3-2563)', () => {
    const SLACK_TOOLS = ['generate_pdfs_async', 'get_generation_status'];
    const connectSlack = async (
      mode: 'stdio' | 'http',
      enableSlackBlocks: boolean,
    ) => {
      const server = createMcpServer({
        mode,
        enableSlackBlocks,
        ...adminAuthorizationOptions(),
      });
      const client = new Client({ name: 'test-client', version: '0.0.0' });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      return { client, close: () => client.close() };
    };
    const slackMetaOf = (tool: unknown): unknown =>
      (tool as { _meta?: Record<string, unknown> })._meta?.['slack'];

    it('http + slack 有効: 対象 2 ツールだけ supportsBlockKit を宣言する', async () => {
      const { client, close } = await connectSlack('http', true);
      const { tools } = await client.listTools();
      for (const tool of tools) {
        if (SLACK_TOOLS.includes(tool.name)) {
          expect(slackMetaOf(tool)).toEqual({ supportsBlockKit: true });
        } else {
          expect(slackMetaOf(tool)).toBeUndefined();
        }
      }
      await close();
    });

    it('tools/call: 有効時は結果の _meta.slack.blocks がクライアントまで届き、無効時は届かない', async () => {
      const mocked = jest.requireMock('./client') as {
        getGenerationStatus: jest.Mock;
      };
      mocked.getGenerationStatus.mockResolvedValue({
        requestId: 'AbCd1234EfGh5678',
        status: 'processing',
        files: [],
      });
      for (const enabled of [true, false]) {
        const { client, close } = await connectSlack('http', enabled);
        const result = (await client.callTool({
          name: 'get_generation_status',
          arguments: { requestId: 'AbCd1234EfGh5678' },
        })) as { _meta?: Record<string, unknown>; isError?: boolean };
        expect(result.isError).toBeFalsy();
        const slack = result._meta?.['slack'] as
          | { blocks?: unknown[] }
          | undefined;
        if (enabled) {
          expect(slack?.blocks?.length).toBeGreaterThan(0);
        } else {
          expect(slack).toBeUndefined();
        }
        await close();
      }
    });

    it.each([
      ['http (slack 無効)', 'http'],
      ['stdio (slack 有効を渡しても無視)', 'stdio'],
    ] as const)(
      '%s: どのツールにも Slack の _meta を付けない',
      async (_l, mode) => {
        const { client, close } = await connectSlack(mode, mode === 'stdio');
        const { tools } = await client.listTools();
        for (const tool of tools) expect(slackMetaOf(tool)).toBeUndefined();
        await close();
      },
    );
  });

  // ─── ChatGPT 内のデザイン編集 (PRJ-3-2679) ────────────────────────────────
  describe('デザイン編集ツール (PRJ-3-2679)', () => {
    // 仕様変更 (PRJ-3-3145): 白紙作成の create_blank_design を widget 経路専用に追加して 3 → 4
    const EDITOR_TOOLS = [
      'open_design_editor',
      'create_blank_design',
      'preview_design_changes',
      'apply_design_changes',
    ];
    it('widget 経路専用ツールの一覧（e2e が使う）とここで見る 4 ツールが一致する', () => {
      expect([...DESIGN_EDITOR_TOOL_NAMES]).toEqual(EDITOR_TOOLS);
    });
    type ListedTool = {
      name: string;
      annotations?: Record<string, unknown>;
      _meta?: Record<string, unknown>;
    };
    const connectAs = async (
      mode: 'stdio' | 'http',
      enableWidgets: boolean,
      role: 'ADMIN' | 'READ' = 'ADMIN',
    ) => {
      const server = createMcpServer({
        mode,
        enableWidgets,
        ...authorizationOptions(fixedAuthorization(role)),
      });
      const client = new Client({ name: 'test-client', version: '0.0.0' });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      return { client, close: () => client.close() };
    };

    it('http + widget 有効: 4 ツールと編集 widget を出し、開く・プレビューは widget を描画する', async () => {
      const { client, close } = await connectAs('http', true);
      const { tools } = (await client.listTools()) as { tools: ListedTool[] };
      const byName = new Map(tools.map((t) => [t.name, t]));
      EDITOR_TOOLS.forEach((name) => expect(byName.has(name)).toBe(true));

      for (const name of ['open_design_editor', 'preview_design_changes']) {
        const tool = byName.get(name);
        expect(tool?._meta?.['openai/outputTemplate']).toBe(
          DESIGN_EDITOR_WIDGET_URI,
        );
        // 書き込まない
        expect(tool?.annotations?.readOnlyHint).toBe(true);
      }

      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri)).toContain(DESIGN_EDITOR_WIDGET_URI);
      const read = await client.readResource({ uri: DESIGN_EDITOR_WIDGET_URI });
      expect(read.contents[0].mimeType).toBe(WIDGET_MIME_TYPE);
      await close();
    });

    // PRJ-3-2707: ウィジェットの適用は callTool の結果の表示内容で成功・失敗を決めるので、
    // structuredContent が届かないホストでも読めるよう _meta にも同じ内容を載せる
    it('apply_design_changes の結果は _meta にも structuredContent と同じ表示内容を載せる', async () => {
      jest.mocked(getAuthWorkspaceId).mockResolvedValue('ws1');
      const { client, close } = await connectAs('http', true);
      const result = (await client.callTool({
        name: 'apply_design_changes',
        arguments: {
          designId: 'd1',
          version: 3,
          expectedRevision: 'rev-1',
          executionId: '123e4567-e89b-42d3-a456-426614174000',
          batch: {
            schemaVersion: 2,
            operations: [
              {
                kind: 'update_object',
                pageId: 'p1',
                objectId: 'o1',
                patch: { text: 'x' },
              },
            ],
          },
          // 署名が合わないので API は呼ばず proposal_mismatch で返る（書き込みは起きない）
          proposalToken: 'v1.invalid',
        },
      })) as {
        structuredContent?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
      };
      expect(result.structuredContent).toMatchObject({
        view: 'apply_failed',
        outcome: 'proposal_mismatch',
      });
      expect(result._meta?.['reportflow/view']).toEqual(
        result.structuredContent,
      );
      await close();
    });

    it('apply_design_changes はモデルに見せず（ui.visibility=app）、既存内容を書き換える書き込みとして宣言する', async () => {
      const { client, close } = await connectAs('http', true);
      const { tools } = (await client.listTools()) as { tools: ListedTool[] };
      const apply = tools.find((t) => t.name === 'apply_design_changes');
      expect(apply?._meta?.['ui']).toEqual({ visibility: ['app'] });
      expect(apply?._meta?.['openai/visibility']).toBe('private');
      // モデルが呼ぶ開く・プレビューは隠さない
      for (const name of ['open_design_editor', 'preview_design_changes']) {
        const tool = tools.find((t) => t.name === name);
        expect(tool?._meta?.['openai/visibility']).toBeUndefined();
        expect(tool?._meta?.['ui']).toBeUndefined();
      }
      expect(apply?._meta?.['openai/widgetAccessible']).toBe(true);
      expect(apply?._meta?.['openai/outputTemplate']).toBeUndefined();
      expect(apply?.annotations?.readOnlyHint).toBe(false);
      expect(apply?.annotations?.destructiveHint).toBe(true);
      await close();
    });

    // PRJ-3-3145: 白紙作成はモデルが呼ぶ書き込み。結果は編集 widget で描く（開くと同じ表示）
    it('create_blank_design はモデルに見せ、既存を書き換えない書き込みとして宣言し、編集 widget を描く', async () => {
      const { client, close } = await connectAs('http', true);
      const { tools } = (await client.listTools()) as { tools: ListedTool[] };
      const create = tools.find((t) => t.name === 'create_blank_design');
      expect(create).toBeDefined();
      expect(create?.annotations?.readOnlyHint).toBe(false);
      expect(create?.annotations?.destructiveHint).toBe(false);
      expect(create?.annotations?.idempotentHint).toBe(false);
      expect(create?._meta?.['openai/outputTemplate']).toBe(
        DESIGN_EDITOR_WIDGET_URI,
      );
      expect(create?._meta?.['openai/visibility']).toBeUndefined();
      await close();
    });

    it.each([
      ['stdio', 'stdio', false],
      ['http（widget 無効）', 'http', false],
    ] as const)(
      '%s では create_blank_design を出さない（非 ChatGPT 経路のツール集合は変えない）',
      async (_l, mode, widgets) => {
        const { client, close } = await connectAs(mode, widgets);
        const { tools } = await client.listTools();
        expect(tools.map((t) => t.name)).not.toContain('create_blank_design');
        await close();
      },
    );

    it('READ ロール: 開く・プレビューは見えるが、適用・白紙作成は一覧に出ない', async () => {
      const { client, close } = await connectAs('http', true, 'READ');
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name);
      expect(names).toContain('open_design_editor');
      expect(names).toContain('preview_design_changes');
      expect(names).not.toContain('apply_design_changes');
      expect(names).not.toContain('create_blank_design');
      await close();
    });

    // 一覧が古いまま（ADMIN）で call ガードが拒否した（UNREAD）とき、拒否の結果にも
    // widget が表示できる理由（view=error）を載せる。ガードの denialResult は content だけを持つ
    it('call ガードの拒否でも、widget を描くツールの結果は view=error と理由を持つ', async () => {
      const server = createMcpServer({
        mode: 'http',
        enableWidgets: true,
        capabilities: fixedAuthorization('ADMIN').capabilities,
        resolveAuthorization: () =>
          Promise.resolve(fixedAuthorization('UNREAD')),
        // ガードは拒否を telemetry に記録する（このファイルの telemetry モックは track を持たない）
        telemetry: { track: jest.fn(), flush: () => Promise.resolve() },
      });
      const client = new Client({ name: 'test-client', version: '0.0.0' });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      jest.mocked(getAuthWorkspaceId).mockClear();
      const result = (await client.callTool({
        name: 'open_design_editor',
        arguments: { designId: 'd1' },
      })) as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        content: Array<{ type: string; text: string }>;
      };
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ view: 'error' });
      // structuredContent が届かないホストでも理由を出せるよう _meta にも載せる（PRJ-3-2707）
      expect(
        (result as { _meta?: Record<string, unknown> })._meta?.[
          'reportflow/view'
        ],
      ).toEqual(result.structuredContent);
      // ガードの拒否文（ハンドラ内の失敗と区別する）
      expect(String(result.structuredContent?.['message'])).toContain(
        '現在のロール: UNREAD',
      );
      // 本体（ワークスペースの解決）には到達していない（reportflow-mcp#208 の指摘）
      expect(getAuthWorkspaceId).not.toHaveBeenCalled();
      await client.close();
    });

    // PRJ-3-3145: create_blank_design のガード拒否は作成 API に送る前なので、widget が
    // 「変更は反映されていません」ではなく「作成できませんでした」を出せるよう not_created を付ける。
    // ラッパーの並び（withErrorView の内側）を入れ替えると消えるので、server 経路で確かめる
    it('call ガードの拒否では、create_blank_design の結果に createOutcome=not_created が付く', async () => {
      const server = createMcpServer({
        mode: 'http',
        enableWidgets: true,
        capabilities: fixedAuthorization('ADMIN').capabilities,
        resolveAuthorization: () =>
          Promise.resolve(fixedAuthorization('UNREAD')),
        telemetry: { track: jest.fn(), flush: () => Promise.resolve() },
      });
      const client = new Client({ name: 'test-client', version: '0.0.0' });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      jest.mocked(getAuthWorkspaceId).mockClear();
      const result = (await client.callTool({
        name: 'create_blank_design',
        arguments: { label: '請求書' },
      })) as {
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
      };
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        view: 'error',
        createOutcome: 'not_created',
      });
      expect(String(result.structuredContent?.['message'])).toContain(
        '現在のロール: UNREAD',
      );
      expect(getAuthWorkspaceId).not.toHaveBeenCalled();
      await client.close();
    });

    it.each([
      ['http + widget 無効 (claude.ai 経路)', 'http', false],
      ['stdio', 'stdio', false],
      ['stdio (widget 有効を渡しても無視)', 'stdio', true],
    ] as const)(
      '%s: 編集ツールも編集 widget も出さない（既存のツール集合を変えない）',
      async (_label, mode, enableWidgets) => {
        const { client, close } = await connectAs(mode, enableWidgets);
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name);
        EDITOR_TOOLS.forEach((name) => expect(names).not.toContain(name));
        const { resources } = await client.listResources();
        expect(resources.map((r) => r.uri)).not.toContain(
          DESIGN_EDITOR_WIDGET_URI,
        );
        await close();
      },
    );
  });

  it('stdio モード: widget リソースも search の _meta も登録されない', async () => {
    const { client, close } = await connect('stdio');
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).not.toContain(TEMPLATE_LIST_WIDGET_URI);

    const { tools } = await client.listTools();
    const search = tools.find((t) => t.name === 'search') as {
      _meta?: Record<string, unknown>;
    };
    expect(search?._meta?.['openai/outputTemplate']).toBeUndefined();
    await close();
  });
});

describe('contentDtoSchema (PRJ-3-358)', () => {
  const baseValid = {
    fileName: 'invoice.pdf',
    params: { customerName: '山田太郎' },
  };

  describe('shareType (request)', () => {
    it.each(['01', '02', '03'] as const)(
      'accepts valid code value %s (developer-docs / content-service openapi)',
      (code) => {
        const result = contentDtoSchema.safeParse({
          ...baseValid,
          shareType: code,
        });
        expect(result.success).toBe(true);
      },
    );

    it("defaults to '01' when shareType is omitted", () => {
      const data = contentDtoSchema.parse(baseValid);
      expect(data.shareType).toBe('01');
    });

    it.each([
      'private',
      'public',
      'workspace',
      'invited',
      '04',
      '00',
      '',
    ] as const)('rejects out-of-spec value %s', (value) => {
      const result = contentDtoSchema.safeParse({
        ...baseValid,
        shareType: value,
      });
      expect(result.success).toBe(false);
    });
  });

  describe('passthrough (PRJ-3-1008)', () => {
    it('accepts a record and preserves it verbatim after parse', () => {
      const passthrough = {
        orderId: 'ORD-001',
        retryCount: 3,
        nested: { source: 'crm' },
      };
      const data = contentDtoSchema.parse({ ...baseValid, passthrough });
      expect(data.passthrough).toEqual(passthrough);
    });

    it('is optional: parse without passthrough yields undefined', () => {
      const data = contentDtoSchema.parse(baseValid);
      expect(data.passthrough).toBeUndefined();
    });

    it.each([['string-value'], [42], [true], [['a', 'b']]])(
      'rejects non-record value %p',
      (value) => {
        const result = contentDtoSchema.safeParse({
          ...baseValid,
          passthrough: value,
        });
        expect(result.success).toBe(false);
      },
    );
  });
});

// ─── ツールの securitySchemes (PRJ-3-2694) ──────────────────────────────────
// ChatGPT はツール定義の `_meta.securitySchemes` を見て authorize の scope を
// 決める。付いていないと `openid profile` だけの token になり、全ツールが
// content-service に 401 で拒否される (2026-11-08 stg 実測)。
describe('ツールの securitySchemes (PRJ-3-2694)', () => {
  type ListedTool = { name: string; _meta?: Record<string, unknown> };
  const listTools = async (
    mode: 'stdio' | 'http',
    flags: { enableWidgets?: boolean; enableSlackBlocks?: boolean } = {},
  ): Promise<ListedTool[]> => {
    const server = createMcpServer({
      mode,
      ...flags,
      ...adminAuthorizationOptions(),
    });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const { tools } = (await client.listTools()) as { tools: ListedTool[] };
    await client.close();
    return tools;
  };

  it.each([
    ['通常 URL', {}],
    ['?widgets=1', { enableWidgets: true }],
    ['?slack=1', { enableSlackBlocks: true }],
  ] as const)(
    'http (%s): 一覧の全ツールが SUPPORTED_SCOPES 全部の oauth2 を宣言する',
    async (_label, flags) => {
      const tools = await listTools('http', flags);
      expect(tools.length).toBeGreaterThan(0);
      for (const tool of tools) {
        expect(tool._meta?.['securitySchemes']).toEqual(
          securitySchemesForTool(tool.name),
        );
        const schemes = tool._meta?.['securitySchemes'] as Array<{
          type: string;
          scopes?: string[];
        }>;
        expect(schemes.find((s) => s.type === 'oauth2')?.scopes).toEqual([
          ...SUPPORTED_SCOPES,
        ]);
      }
    },
  );

  it('http + widgets: 既存の _meta（outputTemplate / ui.visibility）は残る', async () => {
    const tools = await listTools('http', { enableWidgets: true });
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect(
      byName.get('open_design_editor')?._meta?.['openai/outputTemplate'],
    ).toBe(DESIGN_EDITOR_WIDGET_URI);
    expect(byName.get('apply_design_changes')?._meta?.['ui']).toEqual({
      visibility: ['app'],
    });
    expect(
      byName.get('search_gallery_templates')?._meta?.['securitySchemes'],
    ).toEqual([
      { type: 'noauth' },
      { type: 'oauth2', scopes: [...SUPPORTED_SCOPES] },
    ]);
  });

  it('http + slack: 既存の _meta.slack は残る', async () => {
    const tools = await listTools('http', { enableSlackBlocks: true });
    const status = tools.find((t) => t.name === 'get_generation_status');
    expect(status?._meta?.['slack']).toEqual({ supportsBlockKit: true });
    expect(status?._meta?.['securitySchemes']).toBeDefined();
  });

  it('stdio: securitySchemes を付けない（OAuth はクライアントではなく authenticate ツールが担う）', async () => {
    const tools = await listTools('stdio');
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      expect(tool._meta?.['securitySchemes']).toBeUndefined();
    }
  });
});
