import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { contentDtoSchema, createMcpServer } from './server';
import { getAuthWorkspaceId } from './auth';
import {
  adminAuthorizationOptions,
  authorizationOptions,
  fixedAuthorization,
} from './integration/helpers/createTestClient';
import { DESIGN_EDITOR_WIDGET_URI } from './widgets/design-editor';
import { PDF_DOWNLOAD_PROBE_WIDGET_URI } from './widgets/pdf-download-probe';
import { PDF_SAVE_WIDGET_URI } from './widgets/pdf-save';
import { PUBLISHED_WIDGET_URIS } from './widgets/widget-versions';
import { DESIGN_EDITOR_TOOL_NAMES } from './tools/design-editor-common';
import {
  CHATGPT_SERVER_INSTRUCTIONS,
  DIRECTORY_SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS,
} from './instructions';
import { SUPPORTED_SCOPES } from './config';
import { securitySchemesForTool } from './oauth-scopes';
import { TOOL_ENGLISH_SUMMARIES } from './tool-english-summaries';
import { PARAMS_VALUE_NOTE } from './tools/sample-policy';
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

    // PRJ-3-2280: 説明文だけを変えた。公開される説明に値の扱いの文が載り、入力項目は変わらない。
    it('get_design_parameters / generate_pdf_sync: 説明に params の値の扱いが載り、入力項目は変わらない', () => {
      const params = findTool(tools, 'get_design_parameters');
      expect(params.description).toContain(PARAMS_VALUE_NOTE);
      expect(Object.keys(params.inputSchema.properties ?? {}).sort()).toEqual([
        'designId',
        'version',
      ]);
      expect(params.inputSchema.required ?? []).toEqual(['designId']);

      const sync = findTool(tools, 'generate_pdf_sync');
      expect(sync.description).toContain(PARAMS_VALUE_NOTE);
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
    omitUpgradePromotion = false,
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

  it('外部ディレクトリ経由 (omitUpgradePromotion) は勧誘を外した文案を返す (PRJ-3-3342)', async () => {
    expect(await getInstructions('http', false, true)).toBe(
      DIRECTORY_SERVER_INSTRUCTIONS,
    );
    // ChatGPT App 経路は従来どおり ChatGPT 用 (編集ツールの案内を含む)
    expect(await getInstructions('http', true, true)).toBe(
      CHATGPT_SERVER_INSTRUCTIONS,
    );
    // stdio はフラグを渡しても共通の文案のまま
    expect(await getInstructions('stdio', false, true)).toBe(
      SERVER_INSTRUCTIONS,
    );
  });

  it('外部ディレクトリ用の文案: 勧誘を含まず、この経路に無い編集ツールを案内しない (PRJ-3-3342)', () => {
    expect(DIRECTORY_SERVER_INSTRUCTIONS).not.toMatch(/proactively/i);
    expect(DIRECTORY_SERVER_INSTRUCTIONS).not.toContain('has just connected');
    expect(DIRECTORY_SERVER_INSTRUCTIONS).not.toContain('upgrade link');
    expect(DIRECTORY_SERVER_INSTRUCTIONS).not.toContain('upgrade guidance');
    expect(DIRECTORY_SERVER_INSTRUCTIONS).toContain(
      'Do not pass on suggestions to upgrade or buy',
    );
    expect(DIRECTORY_SERVER_INSTRUCTIONS).not.toContain('create_blank_design');
    expect(DIRECTORY_SERVER_INSTRUCTIONS).not.toContain(
      'preview_design_changes',
    );
    // 足りない値は聞く・事業データを作らない、は残す
    expect(DIRECTORY_SERVER_INSTRUCTIONS).toContain('ask for them');
    expect(DIRECTORY_SERVER_INSTRUCTIONS).toContain(
      'Never invent business data',
    );
    // ChatGPT 用との違いは編集ツールの 1 行だけ (写しを増やしていない)
    const chatgptLines = CHATGPT_SERVER_INSTRUCTIONS.split('\n');
    const directoryLines = DIRECTORY_SERVER_INSTRUCTIONS.split('\n');
    expect(chatgptLines.filter((l) => !directoryLines.includes(l))).toEqual([
      expect.stringContaining('create_blank_design'),
    ]);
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

  describe('generate_pdf_sync の PDF 保存 widget (PRJ-3-3210)', () => {
    it('ChatGPT App 経路だけ outputTemplate を付け、widget を読める', async () => {
      const { client, close } = await connect('http', true);
      const tool = (await client.listTools()).tools.find(
        (t) => t.name === 'generate_pdf_sync',
      ) as { _meta?: Record<string, unknown> };
      expect(tool._meta?.['openai/outputTemplate']).toBe(PDF_SAVE_WIDGET_URI);
      const read = await client.readResource({ uri: PDF_SAVE_WIDGET_URI });
      expect(read.contents[0]?.mimeType).toBe(WIDGET_MIME_TYPE);
      await close();
    });

    // widget の古い URI の照合は `ui://widget/<名前>{suffix}` なので、名前が別の widget の
    // 接頭辞だと、先に登録した側が相手の古い URI を「見つからない」にする（セルフレビューの指摘）
    it('PDF 保存 widget と検証用 widget が両方ある staging でも、公開済みの URI はすべて読める', async () => {
      const saved = { ...process.env };
      process.env.NODE_ENV = 'staging';
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      try {
        const { client, close } = await connect('http', true);
        for (const uri of Object.values(PUBLISHED_WIDGET_URIS).flat()) {
          const read = await client.readResource({ uri });
          expect(read.contents[0]?.mimeType).toBe(WIDGET_MIME_TYPE);
        }
        await close();
      } finally {
        process.env = saved;
      }
    });

    it.each([
      ['claude.ai 経路', 'http', false],
      ['stdio', 'stdio', false],
    ] as const)('%s では outputTemplate を付けない', async (_l, mode, w) => {
      const { client, close } = await connect(mode, w);
      const tool = (await client.listTools()).tools.find(
        (t) => t.name === 'generate_pdf_sync',
      ) as { _meta?: Record<string, unknown> };
      expect(tool._meta?.['openai/outputTemplate']).toBeUndefined();
      await close();
    });
  });

  // PRJ-3-3210: PDF ダウンロード形式の検証ツールは staging の ChatGPT App 経路だけに出す
  describe('pdf_download_probe の登録条件 (PRJ-3-3210)', () => {
    const PROBE_TOOLS = ['pdf_download_probe', 'pdf_download_probe_report'];
    const PROBE_WIDGET = PDF_DOWNLOAD_PROBE_WIDGET_URI;
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    it.each([
      ['staging + ChatGPT App 経路', 'staging', 'http', true, true],
      ['staging + claude.ai 経路', 'staging', 'http', false, false],
      ['staging + stdio', 'staging', 'stdio', false, false],
      ['production + ChatGPT App 経路', 'production', 'http', true, false],
    ] as const)(
      '%s → 登録=%s',
      async (_label, nodeEnv, mode, enableWidgets, expected) => {
        process.env.NODE_ENV = nodeEnv;
        delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
        const { client, close } = await connect(mode, enableWidgets);
        const names = (await client.listTools()).tools.map((t) => t.name);
        const uris = (await client.listResources()).resources.map((r) => r.uri);
        for (const name of PROBE_TOOLS) {
          expect(names.includes(name)).toBe(expected);
        }
        expect(uris.includes(PROBE_WIDGET)).toBe(expected);
        await close();
      },
    );

    it('報告ツールはモデルから隠し、ウィジェットから呼べる', async () => {
      process.env.NODE_ENV = 'staging';
      // 外から =0 が渡っていても、staging の既定で登録される前提で検証する
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const { client, close } = await connect('http', true);
      const report = (await client.listTools()).tools.find(
        (t) => t.name === 'pdf_download_probe_report',
      ) as { _meta?: Record<string, unknown> };
      expect(report._meta).toMatchObject({
        'openai/widgetAccessible': true,
        ui: { visibility: ['app'] },
        'openai/visibility': 'private',
      });
      const ok = (await client.callTool({
        name: 'pdf_download_probe_report',
        arguments: {
          results: [{ method: 'dl-embedded-ascii', outcome: 'resolved' }],
          hostCapabilities: ['downloadFile'],
        },
      })) as { isError?: boolean };
      expect(ok.isError).toBeFalsy();
      // 入力の上限（results は 20 件まで）を超えたら受け付けない
      const tooMany = (await client.callTool({
        name: 'pdf_download_probe_report',
        arguments: {
          results: Array.from({ length: 21 }, () => ({
            method: 'x',
            outcome: 'resolved',
          })),
        },
      })) as { isError?: boolean };
      expect(tooMany.isError).toBe(true);
      await close();
    });

    it('呼ぶと固定のダミー PDF を候補の形式で返し、widget を結びつける', async () => {
      process.env.NODE_ENV = 'staging';
      // 外から =0 が渡っていても、staging の既定で登録される前提で検証する
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const { client, close } = await connect('http', true);
      const tool = (await client.listTools()).tools.find(
        (t) => t.name === 'pdf_download_probe',
      ) as { _meta?: Record<string, unknown> };
      expect(tool._meta?.['openai/outputTemplate']).toBe(PROBE_WIDGET);
      const result = (await client.callTool({
        name: 'pdf_download_probe',
        arguments: {},
      })) as {
        content: { type: string }[];
        _meta?: Record<string, unknown>;
        isError?: boolean;
      };
      expect(result.isError).toBeUndefined();
      expect(result.content.map((c) => c.type)).toEqual([
        'text',
        'resource',
        'resource_link',
        'resource_link',
      ]);
      expect(result._meta?.['io.modelcontextprotocol/files']).toBeDefined();
      expect(result._meta?.['reportflow/pdfDownloadProbe']).toBeDefined();
      await close();
    });
  });

  // PRJ-3-3371: 会話の画像の受け取り。ChatGPT App 経路で、有効にした環境だけに出す
  describe('会話の画像の受け取りツールの登録条件 (PRJ-3-3371)', () => {
    const IMAGE_TOOLS = ['register_design_image', 'image_handoff_probe'];
    const saved = { ...process.env };
    beforeEach(() => {
      delete process.env.REPORTFLOW_DESIGN_IMAGE_IMPORT;
      delete process.env.REPORTFLOW_IMAGE_HANDOFF_PROBE;
    });
    afterEach(() => {
      process.env = { ...saved };
    });

    it.each([
      ['staging + ChatGPT App 経路', 'staging', 'http', true, IMAGE_TOOLS],
      ['staging + claude.ai 経路', 'staging', 'http', false, []],
      ['staging + stdio', 'staging', 'stdio', true, []],
      ['production（設定なし）', 'production', 'http', true, []],
    ] as const)('%s', async (_label, nodeEnv, mode, widgets, expected) => {
      process.env.NODE_ENV = nodeEnv;
      const { client, close } = await connect(mode, widgets);
      const names = (await client.listTools()).tools.map((t) => t.name);
      expect(IMAGE_TOOLS.filter((name) => names.includes(name))).toEqual(
        expected,
      );
      await close();
    });

    // 本番の wrangler.jsonc の vars と同じ設定
    it.each([
      ['ChatGPT App 経路', 'http', true, ['register_design_image']],
      ['claude.ai 経路', 'http', false, []],
      ['stdio', 'stdio', true, []],
    ] as const)(
      'production で有効にすると登録だけが出る: %s',
      async (_label, mode, widgets, expected) => {
        process.env.NODE_ENV = 'production';
        process.env.REPORTFLOW_DESIGN_IMAGE_IMPORT = '1';
        const { client, close } = await connect(mode, widgets);
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(IMAGE_TOOLS.filter((name) => names.includes(name))).toEqual(
          expected,
        );
        await close();
      },
    );

    it('file を fileParams に挙げ、公式資料どおり 4 項目を宣言して 2 項目だけ必須にする', async () => {
      process.env.NODE_ENV = 'staging';
      const { client, close } = await connect('http', true);
      const { tools } = await client.listTools();
      for (const name of IMAGE_TOOLS) {
        const tool = tools.find((t) => t.name === name) as unknown as {
          _meta?: Record<string, unknown>;
          inputSchema: {
            properties: Record<
              string,
              { properties: Record<string, unknown>; required: string[] }
            >;
            required: string[];
          };
        };
        expect(tool._meta?.['openai/fileParams']).toEqual(['file']);
        expect(tool.inputSchema.required).toContain('file');
        const file = tool.inputSchema.properties.file;
        expect(Object.keys(file.properties).sort()).toEqual([
          'download_url',
          'file_id',
          'file_name',
          'mime_type',
        ]);
        expect([...file.required].sort()).toEqual(['download_url', 'file_id']);
      }
      await close();
    });

    it('編集権限が無くなっていたら、ファイルを取りに行く前に拒否する', async () => {
      process.env.NODE_ENV = 'staging';
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new Error('must not be called'));
      jest.mocked(getAuthWorkspaceId).mockClear();
      const server = createMcpServer({
        mode: 'http',
        enableWidgets: true,
        capabilities: fixedAuthorization('ADMIN').capabilities,
        resolveAuthorization: () => Promise.resolve(fixedAuthorization('READ')),
        telemetry: { track: jest.fn(), flush: () => Promise.resolve() },
      });
      const client = new Client({ name: 'test-client', version: '0.0.0' });
      const [clientTransport, serverTransport] =
        InMemoryTransport.createLinkedPair();
      await Promise.all([
        server.connect(serverTransport),
        client.connect(clientTransport),
      ]);
      const result = (await client.callTool({
        name: 'register_design_image',
        arguments: {
          file: {
            download_url: 'https://files.oaiusercontent.com/a',
            file_id: 'f',
          },
          pageId: 'p1',
        },
      })) as { isError?: boolean; content: { text: string }[] };
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('編集者 (WRITE) 以上');
      // ハンドラーの最初の処理（ワークスペースの解決）にも届いていない = ガードが止めた
      expect(getAuthWorkspaceId).not.toHaveBeenCalled();
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
      await client.close();
    });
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

    // PRJ-3-3211: URI に中身のハッシュを入れた。デプロイ前に取ったツールの定義や前に表示した
    // 会話の widget が公開したことのある古い URI を読みに来ても、今の HTML を返す
    it('公開したことのある古い design-editor の URI（ハッシュの無い固定 URI）でも今の HTML を返す', async () => {
      const uri = PUBLISHED_WIDGET_URIS['design-editor'][0];
      const { client, close } = await connectAs('http', true);
      const [legacy, current] = await Promise.all([
        client.readResource({ uri }),
        client.readResource({ uri: DESIGN_EDITOR_WIDGET_URI }),
      ]);
      const textOf = (c: (typeof legacy.contents)[number]) =>
        'text' in c ? String(c.text) : '';
      expect(legacy.contents[0].uri).toBe(uri);
      expect(legacy.contents[0].mimeType).toBe(WIDGET_MIME_TYPE);
      expect(textOf(legacy.contents[0])).toBe(textOf(current.contents[0]));
      // 一覧には今の URI だけを出す
      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri)).not.toContain(uri);
      await close();
    });

    // 一覧に無い URI（新しい版のハッシュを含む）に今の HTML を返すと、ローリングデプロイ中に
    // 古い版のサーバーが新しい URI へ古い HTML を返し、それが ChatGPT にキャッシュされる
    it('公開したことの無い URI（新しい版のハッシュ）は見つからないにする', async () => {
      const { client, close } = await connectAs('http', true);
      await expect(
        client.readResource({
          uri: 'ui://widget/design-editor-000000000000.html',
        }),
      ).rejects.toThrow(/not found/i);
      await close();
    });

    it('別の widget の古い URI を design-editor の HTML で返さない', async () => {
      const { client, close } = await connectAs('http', true);
      const read = await client.readResource({
        uri: 'ui://widget/template-list.html',
      });
      const c = read.contents[0];
      expect('text' in c ? String(c.text) : '').toContain(
        'reportflow-templates',
      );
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

    // ─── Claude の検証プロファイル（PRJ-3-3452 / PRJ-3-3454） ──────────────────
    describe('Claude の検証プロファイル (PRJ-3-3452)', () => {
      const APPLY_ARGS = {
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
              patch: { text: '検証用請求書' },
            },
          ],
        },
        proposalToken: 'v1.invalid',
      };
      const connectClaude = async (
        options: {
          mode?: 'stdio' | 'http';
          enableWidgets?: boolean;
          apply?: 'diagnostic' | 'live';
          role?: 'ADMIN' | 'READ' | 'WRITE';
        } = {},
      ) => {
        const server = createMcpServer({
          mode: options.mode ?? 'http',
          enableWidgets: options.enableWidgets ?? false,
          claudeEditor: { apply: options.apply ?? 'diagnostic' },
          ...authorizationOptions(fixedAuthorization(options.role ?? 'ADMIN')),
          telemetry: { track: jest.fn(), flush: () => Promise.resolve() },
        });
        const client = new Client({ name: 'claude-ai', version: '0.0.0' });
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        await Promise.all([
          server.connect(serverTransport),
          client.connect(clientTransport),
        ]);
        return { client, close: () => client.close() };
      };

      let logSpy: jest.SpyInstance;
      let fetchSpy: jest.SpyInstance;
      beforeEach(() => {
        logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        fetchSpy = jest
          .spyOn(global, 'fetch')
          .mockRejectedValue(new Error('テストでは API を呼ばない'));
        jest.mocked(getAuthWorkspaceId).mockReset();
      });
      afterEach(() => {
        logSpy.mockRestore();
        fetchSpy.mockRestore();
      });
      const loggedEvents = (event: string): Array<Record<string, unknown>> =>
        logSpy.mock.calls
          .map(([line]) => {
            try {
              return JSON.parse(String(line)) as Record<string, unknown>;
            } catch {
              return null;
            }
          })
          .filter(
            (entry): entry is Record<string, unknown> =>
              entry !== null && entry['event'] === event,
          );

      it('開く・プレビュー・適用だけを出し、白紙作成は出さない', async () => {
        const { client, close } = await connectClaude();
        const { tools } = (await client.listTools()) as {
          tools: ListedTool[];
        };
        const names = tools.map((t) => t.name);
        expect(names).toEqual(
          expect.arrayContaining([
            'open_design_editor',
            'preview_design_changes',
            'apply_design_changes',
          ]),
        );
        expect(names).not.toContain('create_blank_design');
        // ChatGPT 専用の画像受け取り・検証ツールも混ぜない
        expect(names).not.toContain('register_design_image');
        expect(names).not.toContain('image_handoff_probe');
        expect(names).not.toContain('pdf_download_probe');
        await close();
      });

      it('開く・プレビューは標準の _meta.ui.resourceUri で編集 widget を参照し、ChatGPT のキーを付けない', async () => {
        const { client, close } = await connectClaude();
        const { tools } = (await client.listTools()) as {
          tools: ListedTool[];
        };
        for (const name of ['open_design_editor', 'preview_design_changes']) {
          const meta = tools.find((t) => t.name === name)?._meta ?? {};
          expect(meta['ui']).toEqual({ resourceUri: DESIGN_EDITOR_WIDGET_URI });
          expect(meta['ui/resourceUri']).toBe(DESIGN_EDITOR_WIDGET_URI);
          expect(
            Object.keys(meta).filter((k) => k.startsWith('openai/')),
          ).toEqual([]);
        }
        // search など編集以外のツールに ChatGPT の widget を付けない
        const search = tools.find((t) => t.name === 'search');
        expect(search?._meta?.['openai/outputTemplate']).toBeUndefined();
        await close();
      });

      it('適用はモデルから隠す（ui.visibility=app だけ）書き込みとして宣言する', async () => {
        const { client, close } = await connectClaude();
        const { tools } = (await client.listTools()) as {
          tools: ListedTool[];
        };
        const apply = tools.find((t) => t.name === 'apply_design_changes');
        expect(apply?._meta?.['ui']).toEqual({ visibility: ['app'] });
        expect(
          Object.keys(apply?._meta ?? {}).filter((k) =>
            k.startsWith('openai/'),
          ),
        ).toEqual([]);
        expect(apply?.annotations?.readOnlyHint).toBe(false);
        expect(apply?.annotations?.destructiveHint).toBe(true);
        await close();
      });

      it('編集 widget のリソースだけを出し、HTML を MCP Apps の MIME で返す', async () => {
        const { client, close } = await connectClaude();
        const { resources } = await client.listResources();
        const uris = resources.map((r) => r.uri);
        expect(uris).toContain(DESIGN_EDITOR_WIDGET_URI);
        expect(uris).not.toContain(TEMPLATE_LIST_WIDGET_URI);
        expect(uris).not.toContain(PDF_SAVE_WIDGET_URI);
        const read = await client.readResource({
          uri: DESIGN_EDITOR_WIDGET_URI,
        });
        expect(read.contents[0].mimeType).toBe(WIDGET_MIME_TYPE);
        expect(WIDGET_MIME_TYPE).toBe('text/html;profile=mcp-app');
        await close();
      });

      it('READ ロールには適用を出さない（認可は従来どおりロールで決まる）', async () => {
        const { client, close } = await connectClaude({ role: 'READ' });
        const names = (await client.listTools()).tools.map((t) => t.name);
        expect(names).toContain('open_design_editor');
        expect(names).toContain('preview_design_changes');
        expect(names).not.toContain('apply_design_changes');
        await close();
      });

      it('診断モード（既定）の適用は API を呼ばず、保存していないことを失敗として返す', async () => {
        const { client, close } = await connectClaude({ role: 'WRITE' });
        const result = (await client.callTool({
          name: 'apply_design_changes',
          arguments: APPLY_ARGS,
        })) as {
          isError?: boolean;
          structuredContent?: Record<string, unknown>;
          _meta?: Record<string, unknown>;
          content: Array<{ type: string; text: string }>;
        };
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toEqual({
          view: 'apply_diagnostic',
          applied: false,
          designId: 'd1',
        });
        // ウィジェットが「反映しました」と出さない（view が applied でない）
        expect(result.structuredContent?.['view']).not.toBe('applied');
        expect(result._meta?.['reportflow/view']).toEqual(
          result.structuredContent,
        );
        expect(result.content[0].text).toContain('保存していません');
        // 書き込みの経路（WS の解決・API）に一切入らない
        expect(getAuthWorkspaceId).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
        // サーバー側で「呼ばれた」ことを照合できる（中身・トークンは残さない）
        const logged = loggedEvents('claude_editor_apply_diagnostic');
        expect(logged).toEqual([
          {
            event: 'claude_editor_apply_diagnostic',
            executionId: APPLY_ARGS.executionId,
            hasProposalToken: true,
          },
        ]);
        expect(JSON.stringify(logged)).not.toContain('検証用請求書');
        expect(JSON.stringify(logged)).not.toContain('v1.invalid');
        await close();
      });

      it('診断モードの適用も READ には拒否する（権限は変えない）', async () => {
        const server = createMcpServer({
          mode: 'http',
          claudeEditor: { apply: 'diagnostic' },
          capabilities: fixedAuthorization('ADMIN').capabilities,
          resolveAuthorization: () =>
            Promise.resolve(fixedAuthorization('READ')),
          telemetry: { track: jest.fn(), flush: () => Promise.resolve() },
        });
        const client = new Client({ name: 'claude-ai', version: '0.0.0' });
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        await Promise.all([
          server.connect(serverTransport),
          client.connect(clientTransport),
        ]);
        const result = (await client.callTool({
          name: 'apply_design_changes',
          arguments: APPLY_ARGS,
        })) as { isError?: boolean };
        expect(result.isError).toBe(true);
        expect(loggedEvents('claude_editor_apply_diagnostic')).toEqual([]);
        await client.close();
      });

      it('live を明示したときだけ既存の適用処理（署名の検査）につなぐ', async () => {
        jest.mocked(getAuthWorkspaceId).mockResolvedValue('ws1');
        const { client, close } = await connectClaude({
          apply: 'live',
          role: 'WRITE',
        });
        const result = (await client.callTool({
          name: 'apply_design_changes',
          arguments: APPLY_ARGS,
        })) as { structuredContent?: Record<string, unknown> };
        // 署名が合わないので API は呼ばず proposal_mismatch（書き込みは起きない）
        expect(result.structuredContent).toMatchObject({
          view: 'apply_failed',
          outcome: 'proposal_mismatch',
        });
        expect(loggedEvents('claude_editor_apply_diagnostic')).toEqual([]);
        expect(fetchSpy).not.toHaveBeenCalled();
        await close();
      });

      it('開く・プレビューの結果の大きさをログに残す（中身は残さない）', async () => {
        // 一覧は ADMIN のまま、呼び出しはガードが拒否する（API に行かず error の結果を返す）
        const server = createMcpServer({
          mode: 'http',
          claudeEditor: { apply: 'diagnostic' },
          capabilities: fixedAuthorization('ADMIN').capabilities,
          resolveAuthorization: () =>
            Promise.resolve(fixedAuthorization('UNREAD')),
          telemetry: { track: jest.fn(), flush: () => Promise.resolve() },
        });
        const client = new Client({ name: 'claude-ai', version: '0.0.0' });
        const [clientTransport, serverTransport] =
          InMemoryTransport.createLinkedPair();
        await Promise.all([
          server.connect(serverTransport),
          client.connect(clientTransport),
        ]);
        await client.callTool({
          name: 'open_design_editor',
          arguments: { designId: 'd1' },
        });
        const [size] = loggedEvents('claude_editor_result_size');
        expect(size).toMatchObject({
          tool: 'open_design_editor',
          route: 'claude_profile',
          // テストのクライアントは claude-ai と名乗る
          mcpClient: 'claude',
          isError: true,
          contentImages: 0,
          contentImageChars: 0,
          metaPreviewPages: 0,
        });
        expect(typeof size['totalChars']).toBe('number');
        expect(Object.keys(size).sort()).toEqual(
          [
            'contentImageChars',
            'contentImages',
            'event',
            'isError',
            'mcpClient',
            'metaPreviewPages',
            'route',
            'tool',
            'totalChars',
          ].sort(),
        );
        await client.close();
      });

      // 2026-12-20 の実機: `?widgets=1` の URL につながった Claude には、ChatGPT 独自のキー
      // （openai/outputTemplate）しか届かず、編集画面も「適用」ボタンも描画されなかった
      describe('ChatGPT 経路の URL に ChatGPT 宛てでないトークンで来た接続 (PRJ-3-3452)', () => {
        const connectWidgets = async (chatgptClient?: boolean) => {
          const server = createMcpServer({
            mode: 'http',
            enableWidgets: true,
            ...(chatgptClient === undefined ? {} : { chatgptClient }),
            oauthClientKind: chatgptClient === false ? 'dcr' : 'chatgpt',
            capabilities: fixedAuthorization('ADMIN').capabilities,
            // 呼び出しはガードが拒否する（API に行かず error の結果を返す）
            resolveAuthorization: () =>
              Promise.resolve(fixedAuthorization('UNREAD')),
            telemetry: { track: jest.fn(), flush: () => Promise.resolve() },
          });
          const client = new Client({ name: 'claude-ai', version: '0.0.0' });
          const [clientTransport, serverTransport] =
            InMemoryTransport.createLinkedPair();
          await Promise.all([
            server.connect(serverTransport),
            client.connect(clientTransport),
          ]);
          return client;
        };

        it('編集ツールに MCP Apps 標準のキーも付け、ChatGPT 経路の定義（白紙作成・openai/*）は残す', async () => {
          const client = await connectWidgets(false);
          const { tools } = (await client.listTools()) as {
            tools: ListedTool[];
          };
          for (const name of [
            'open_design_editor',
            'create_blank_design',
            'preview_design_changes',
          ]) {
            const tool = tools.find((t) => t.name === name);
            expect(tool?._meta?.['ui']).toEqual({
              resourceUri: DESIGN_EDITOR_WIDGET_URI,
            });
            expect(tool?._meta?.['ui/resourceUri']).toBe(
              DESIGN_EDITOR_WIDGET_URI,
            );
            expect(tool?._meta?.['openai/outputTemplate']).toBe(
              DESIGN_EDITOR_WIDGET_URI,
            );
          }
          // 説明も Claude 向けに直す（「ChatGPT 内の編集画面」と案内させない）
          const previewDescription =
            (
              tools.find((t) => t.name === 'preview_design_changes') as
                | (ListedTool & { description?: string })
                | undefined
            )?.description ?? '';
          expect(previewDescription).toContain(
            'この接続では画像はモデルに渡りません',
          );
          for (const name of ['open_design_editor', 'create_blank_design']) {
            const description =
              (
                tools.find((t) => t.name === name) as
                  | (ListedTool & { description?: string })
                  | undefined
              )?.description ?? '';
            expect(description).toContain('Claude 内の');
            expect(description).not.toContain('ChatGPT 内の');
          }
          const apply = tools.find((t) => t.name === 'apply_design_changes');
          expect(apply?._meta?.['ui']).toEqual({ visibility: ['app'] });
          expect(apply?._meta?.['openai/visibility']).toBe('private');
          await client.close();
        });

        it('結果の大きさをログに残す（Claude の上限に抑える経路を通る）', async () => {
          const client = await connectWidgets(false);
          for (const name of ['open_design_editor', 'create_blank_design']) {
            await client.callTool({
              name,
              arguments:
                name === 'open_design_editor'
                  ? { designId: 'd1' }
                  : { label: '検証' },
            });
          }
          expect(
            loggedEvents('claude_editor_result_size').map((e) => [
              e['tool'],
              e['route'],
              e['clientKind'],
            ]),
          ).toEqual([
            ['open_design_editor', 'widgets_non_chatgpt', 'dcr'],
            ['create_blank_design', 'widgets_non_chatgpt', 'dcr'],
          ]);
          await client.close();
        });

        it.each([
          ['ChatGPT 宛てのトークン', true],
          ['指定なし（従来）', undefined],
        ])(
          '%s では従来の定義のままで、大きさのログも出さない',
          async (_label, chatgptClient) => {
            const client = await connectWidgets(chatgptClient);
            const { tools } = (await client.listTools()) as {
              tools: ListedTool[];
            };
            const open = tools.find((t) => t.name === 'open_design_editor') as
              | (ListedTool & { description?: string })
              | undefined;
            expect(open?._meta?.['ui']).toBeUndefined();
            expect(open?._meta?.['ui/resourceUri']).toBeUndefined();
            expect(open?.description).toContain('ChatGPT 内の');
            await client.callTool({
              name: 'open_design_editor',
              arguments: { designId: 'd1' },
            });
            expect(loggedEvents('claude_editor_result_size')).toEqual([]);
            await client.close();
          },
        );
      });

      it('ChatGPT 経路（enableWidgets）が有効なら Claude のプロファイルは効かず、従来の定義のまま', async () => {
        const { client, close } = await connectClaude({ enableWidgets: true });
        const { tools } = (await client.listTools()) as {
          tools: ListedTool[];
        };
        const open = tools.find((t) => t.name === 'open_design_editor');
        expect(open?._meta?.['openai/outputTemplate']).toBe(
          DESIGN_EDITOR_WIDGET_URI,
        );
        expect(open?._meta?.['ui']).toBeUndefined();
        expect(tools.map((t) => t.name)).toContain('create_blank_design');
        const apply = tools.find((t) => t.name === 'apply_design_changes');
        expect(apply?._meta?.['openai/visibility']).toBe('private');
        await close();
      });

      it('stdio では Claude のプロファイルを渡しても編集ツールを出さない', async () => {
        const { client, close } = await connectClaude({ mode: 'stdio' });
        const names = (await client.listTools()).tools.map((t) => t.name);
        EDITOR_TOOLS.forEach((name) => expect(names).not.toContain(name));
        const { resources } = await client.listResources();
        expect(resources.map((r) => r.uri)).not.toContain(
          DESIGN_EDITOR_WIDGET_URI,
        );
        await close();
      });
    });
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
    ).toEqual([{ type: 'oauth2', scopes: [...SUPPORTED_SCOPES] }]);
  });

  // PRJ-3-3341: HTTP は未認証の tools/call を 401 で断るので、公開ギャラリーの
  // ツールも「認証不要」と書かない。stdio は認証前でも呼べるので今の説明のまま。
  it.each(['search_gallery_templates', 'get_gallery_template'])(
    '%s の説明: http は連携が要ると書き、stdio は認証不要のまま',
    async (name) => {
      const http = (await listTools('http')).find((t) => t.name === name) as
        | (ListedTool & { description?: string })
        | undefined;
      const stdio = (await listTools('stdio')).find((t) => t.name === name) as
        | (ListedTool & { description?: string })
        | undefined;
      expect(http?.description).toContain('Re:port Flow との連携が必要');
      expect(http?.description).not.toContain('認証不要');
      expect(stdio?.description).toContain('（認証不要）');
      expect(stdio?.description).not.toContain('連携が必要');
    },
  );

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

// PRJ-3-3342: 外部ディレクトリ経由の接続のツール一覧と、汎用 14 ツールの英語の要約。
// 仕様変更 (PRJ-3-3505): 公開フォームの 3 ツールを追加して 11 → 14
describe('外部ディレクトリ経由の接続と英語の要約 (PRJ-3-3342)', () => {
  type Listed = {
    name: string;
    description?: string;
    annotations?: { readOnlyHint?: boolean };
  };
  const list = async (
    mode: 'stdio' | 'http',
    flags: { enableWidgets?: boolean; omitUpgradePromotion?: boolean } = {},
  ): Promise<Listed[]> => {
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
    const { tools } = (await client.listTools()) as { tools: Listed[] };
    await client.close();
    return tools;
  };
  const GENERAL_TOOLS = Object.keys(TOOL_ENGLISH_SUMMARIES).sort();

  it('外部ディレクトリ経由: 汎用の 14 ツールだけで、ChatGPT 専用ツールは出ない', async () => {
    const names = (await list('http', { omitUpgradePromotion: true }))
      .map((t) => t.name)
      .sort();
    expect(names).toEqual(GENERAL_TOOLS);
    expect(names).toHaveLength(14);
  });

  it('通常の HTTP 接続のツール一覧も同じ 14 個', async () => {
    expect((await list('http')).map((t) => t.name).sort()).toEqual(
      GENERAL_TOOLS,
    );
  });

  it.each([
    ['通常', {}],
    ['外部ディレクトリ', { omitUpgradePromotion: true }],
    ['ChatGPT App', { enableWidgets: true }],
  ] as const)(
    'http (%s): 14 ツールの説明は英語の要約で始まり、日本語の本文も残る',
    async (_label, flags) => {
      const tools = await list('http', flags);
      const stdio = new Map(
        (await list('stdio')).map((t) => [t.name, t.description]),
      );
      for (const name of GENERAL_TOOLS) {
        const tool = tools.find((t) => t.name === name);
        const summary = TOOL_ENGLISH_SUMMARIES[name]!;
        expect(tool?.description?.startsWith(`${summary}\n\n`)).toBe(true);
        // 日本語の本文 (注意書きを含む) は消さない
        expect(tool?.description).toMatch(/[\u3040-\u30ff]/);
        // 書き込みのツールは副作用を書く。readOnlyHint と揃える
        const readOnly = tool?.annotations?.readOnlyHint === true;
        expect(summary.includes('Writes:')).toBe(!readOnly);
        expect(summary.includes('Read-only')).toBe(readOnly);
        // stdio の説明は変えない
        expect(stdio.get(name)?.startsWith(summary)).not.toBe(true);
      }
    },
  );

  // PRJ-3-3463: Claude コネクタディレクトリの審査基準「Describe what the tool does, and
  // don't tell Claude how to behave」。掲載の申請でも、説明に AI の動作や他ツールへの
  // 指示を含まないことに同意している。指示は instructions に書く。
  it.each([
    ['http', 'http', {}],
    ['http 外部ディレクトリ', 'http', { omitUpgradePromotion: true }],
    ['stdio', 'stdio', {}],
  ] as const)(
    '%s: 説明と入出力の説明に、AI への指示の言い回しが無い',
    async (_label, mode, flags) => {
      const DIRECTIVE =
        /ください|こと。|使うこと|必ず|【重要】|重要:|しないで|さない(?:。|$)|を確認）|も含める|で記述（|\b(?:always|never|must|do not|don't|make sure)\b/i;
      const collect = (value: unknown): string[] => {
        if (Array.isArray(value)) return value.flatMap(collect);
        if (value === null || typeof value !== 'object') return [];
        return Object.entries(value).flatMap(([key, child]) =>
          key === 'description' && typeof child === 'string'
            ? [child]
            : collect(child),
        );
      };
      const tools = await list(mode, flags);
      expect(tools.length).toBeGreaterThanOrEqual(14);
      const found = tools.flatMap((tool) =>
        collect(tool)
          .filter((text) => DIRECTIVE.test(text))
          .map((text) => `${tool.name}: ${text}`),
      );
      expect(found).toEqual([]);
    },
  );

  it('書き込みのツールは 4 つ (generate_pdf_sync / generate_pdfs_async / generate_pdf_from_public_form / copy_gallery_template)', () => {
    expect(
      GENERAL_TOOLS.filter((n) =>
        TOOL_ENGLISH_SUMMARIES[n]!.includes('Writes:'),
      ),
    ).toEqual([
      'copy_gallery_template',
      'generate_pdf_from_public_form',
      'generate_pdf_sync',
      'generate_pdfs_async',
    ]);
  });
});
