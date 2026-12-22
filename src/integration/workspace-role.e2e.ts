// ロール別のツールカタログと直接 call の拒否 (PRJ-3-1584 / ST-3)。
//
// `handshake.e2e.ts` が「ADMIN で全ツールが見える」ことを押さえているのに対し、
// ここは **role を変えると何が消え、消えたものを直接呼ぶと何が起きるか** を見る。
// 実プロトコル (InMemoryTransport 経由の tools/list / tools/call) で検証するので、
// 「純関数の表は正しいがサーバーへの配線が抜けている」という失敗を拾える。

import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServer } from '../server';
import {
  authorizationOptions,
  createTestClient,
  fixedAuthorization,
  unauthenticatedAuthorization,
} from './helpers/createTestClient';
import {
  capabilitiesForRole,
  TOOL_CAPABILITIES,
  type WorkspaceRole,
} from '../workspace-permission';
import type { WorkspaceAuthorization } from '../workspace-role';
import { DESIGN_EDITOR_TOOL_NAMES } from '../tools/design-editor-common';
import {
  PDF_DOWNLOAD_PROBE_REPORT_TOOL_NAME,
  PDF_DOWNLOAD_PROBE_TOOL_NAME,
} from '../tools/pdf-download-probe';
import { imageHandoffProbeTool } from '../tools/image-handoff-probe';
import { registerDesignImageTool } from '../tools/register-design-image';

// 仕様変更 (PRJ-3-3210): PDF ダウンロード形式の検証ツールも ChatGPT App 経路（staging）専用
const WIDGET_ONLY_TOOL_NAMES: readonly string[] = [
  ...DESIGN_EDITOR_TOOL_NAMES,
  PDF_DOWNLOAD_PROBE_TOOL_NAME,
  PDF_DOWNLOAD_PROBE_REPORT_TOOL_NAME,
  // 仕様変更 (PRJ-3-3371): 会話の画像の受け取りも ChatGPT App 経路専用
  registerDesignImageTool.name,
  imageHandoffProbeTool.name,
];

const upstream = jest.fn();
global.fetch = upstream as unknown as typeof fetch;

const toolNames = async (
  mode: 'stdio' | 'http',
  options: { role?: WorkspaceRole; authorization?: WorkspaceAuthorization },
): Promise<string[]> => {
  const handle = await createTestClient(mode, options);
  try {
    const { tools } = await handle.client.listTools();
    return tools.map((tool) => tool.name).sort();
  } finally {
    await handle.cleanup();
  }
};

const PUBLIC_STDIO_TOOLS = [
  'authenticate',
  'get_gallery_template',
  'search_gallery_templates',
].sort();

// 検証ツール（PRJ-3-3210）は NODE_ENV=staging か REPORTFLOW_PDF_DOWNLOAD_PROBE=1 で登録される。
// 実行環境の変数で widget 経路のツール集合が変わらないよう、このファイルでは常に止めておく。
// 会話の画像の受け取り（PRJ-3-3371）の 2 つも同じ。
const STAGING_TOOL_FLAGS = [
  'REPORTFLOW_PDF_DOWNLOAD_PROBE',
  'REPORTFLOW_DESIGN_IMAGE_IMPORT',
  'REPORTFLOW_IMAGE_HANDOFF_PROBE',
] as const;
const originalFlags = STAGING_TOOL_FLAGS.map((name) => process.env[name]);

beforeEach(() => {
  jest.clearAllMocks();
  for (const name of STAGING_TOOL_FLAGS) process.env[name] = '0';
});

afterEach(() => {
  STAGING_TOOL_FLAGS.forEach((name, index) => {
    const original = originalFlags[index];
    if (original === undefined) delete process.env[name];
    else process.env[name] = original;
  });
});

describe('tools/list をロールでフィルタする', () => {
  // 仕様変更 (PRJ-3-2679): ChatGPT 内編集のツールは HTTP の ChatGPT App 経路（`?widgets=1`、または上流が受理した ChatGPT 宛てトークン（`chatgpt-app` / `client_platform: chatgpt`）の固定 URL。PRJ-3-2947 / PRJ-3-2950）のときだけ登録する。
  // 表は経路によらず 1 つなので、stdio で見えるのは「表 − widget 経路専用ツール」。
  it('ADMIN (stdio) は表に載っている全ツール（widget 経路専用を除く）が見える', async () => {
    expect(await toolNames('stdio', { role: 'ADMIN' })).toEqual(
      Object.keys(TOOL_CAPABILITIES)
        .filter((name) => !WIDGET_ONLY_TOOL_NAMES.includes(name))
        .sort(),
    );
  });

  it('WRITE (stdio) は ADMIN と同じ集合', async () => {
    expect(await toolNames('stdio', { role: 'WRITE' })).toEqual(
      await toolNames('stdio', { role: 'ADMIN' }),
    );
  });

  it('READ (stdio) からは copy_gallery_template だけが消える', async () => {
    const admin = await toolNames('stdio', { role: 'ADMIN' });
    const read = await toolNames('stdio', { role: 'READ' });

    expect(admin.filter((name) => !read.includes(name))).toEqual([
      'copy_gallery_template',
    ]);
    // ST-1 判断1 (案A) / 判断2: 生成と生成物取得は READ でも残る。
    expect(read).toEqual(
      expect.arrayContaining(['generate_pdf_sync', 'download_file']),
    );
  });

  it('UNKNOWN は公開ツールだけ (ST-1 判断3)', async () => {
    expect(await toolNames('stdio', { role: 'UNKNOWN' })).toEqual(
      PUBLIC_STDIO_TOOLS,
    );
  });

  // 仕様変更 (PRJ-3-3505): ログイン済みの UNREAD は公開フォームを実行できる
  it('UNREAD は公開ツールと公開フォームの 3 ツールだけ', async () => {
    expect(await toolNames('stdio', { role: 'UNREAD' })).toEqual(
      [
        ...PUBLIC_STDIO_TOOLS,
        'generate_pdf_from_public_form',
        'get_public_form',
        'list_public_form_pdfs',
      ].sort(),
    );
  });

  it('未認証 (Bearer 無し) も公開ツールだけ', async () => {
    expect(
      await toolNames('stdio', {
        authorization: unauthenticatedAuthorization(),
      }),
    ).toEqual(PUBLIC_STDIO_TOOLS);
  });

  it('READ (http) は copy_gallery_template を含まない', async () => {
    const read = await toolNames('http', { role: 'READ' });
    expect(read).not.toContain('copy_gallery_template');
    expect(read).toContain('generate_pdf_sync');
    // http では authenticate / stdio 専用ツールは元から登録されない。
    expect(read).not.toContain('authenticate');
    expect(read).not.toContain('download_file');
  });

  it('未認証 (http) は公開ギャラリー 2 種だけ', async () => {
    expect(
      await toolNames('http', {
        authorization: unauthenticatedAuthorization(),
      }),
    ).toEqual(['get_gallery_template', 'search_gallery_templates']);
  });
});

describe('resources/list もロールでフィルタする', () => {
  const resourceUris = async (options: {
    role?: WorkspaceRole;
    authorization?: WorkspaceAuthorization;
  }): Promise<string[]> => {
    const handle = await createTestClient('stdio', options);
    try {
      const { resources } = await handle.client.listResources();
      return resources.map((resource) => resource.uri).sort();
    } finally {
      await handle.cleanup();
    }
  };

  it('READ ではワークスペースのデザイン一覧リソースが見える', async () => {
    // 認証済みなら listDesigns が呼ばれるので、空の一覧を返しておく。
    upstream.mockResolvedValue({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: () => Promise.resolve({ designs: [] }),
      headers: new Headers(),
      body: null,
    } as unknown as Response);

    expect(await resourceUris({ role: 'READ' })).toContain(
      'reportflow://designs',
    );
  });

  it('未認証では静的リソースだけが見える（designs は消える）', async () => {
    const uris = await resourceUris({
      authorization: unauthenticatedAuthorization(),
    });

    expect(uris).toContain('reportflow://errors');
    expect(uris).toContain('reportflow://server-info');
    expect(uris).not.toContain('reportflow://designs');
    // 静的リソースの読み出しに上流は要らない。
    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('非表示ツールを直接 tools/call しても副作用が起きない', () => {
  it('READ が copy_gallery_template を直接呼ぶと拒否され、上流 fetch は 0 回', async () => {
    const handle = await createTestClient('stdio', { role: 'READ' });
    try {
      // SDK は無効なツールへの tools/call を handler より前に弾く
      // (ProtocolError InvalidParams)。副作用が起きないことがここでの本題。
      await expect(
        handle.client.callTool({
          name: 'copy_gallery_template',
          arguments: { slug: 'invoice' },
        }),
      ).rejects.toThrow(/copy_gallery_template/);
    } finally {
      await handle.cleanup();
    }

    expect(upstream).not.toHaveBeenCalled();
  });

  it('未認証が list_templates を直接呼んでも上流 fetch は 0 回', async () => {
    const handle = await createTestClient('stdio', {
      authorization: unauthenticatedAuthorization(),
    });
    try {
      await expect(
        handle.client.callTool({ name: 'list_templates', arguments: {} }),
      ).rejects.toThrow(/list_templates/);
    } finally {
      await handle.cleanup();
    }

    expect(upstream).not.toHaveBeenCalled();
  });
});

describe('カタログより後に降格した場合（call ガードが最後の砦）', () => {
  /**
   * 接続時は ADMIN でカタログを組み、call ガードだけ READ を返す状態を作る。
   * これは実運用の「stdio で接続したあとに WRITE→READ へ落とされた」
   * および「HTTP でロール解決のキャッシュが切れた直後」に相当する。
   */
  const staleCatalogClient = async () => {
    const downgraded = fixedAuthorization('READ');
    const server = createMcpServer({
      mode: 'stdio',
      capabilities: capabilitiesForRole('ADMIN'),
      resolveAuthorization: () => Promise.resolve(downgraded),
    });
    const client = new Client(
      { name: 'e2e-stale-catalog', version: '0.0.0' },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return { client, cleanup: () => client.close() };
  };

  it('一覧に残っていても call は permission error になり、上流 fetch は 0 回', async () => {
    const handle = await staleCatalogClient();
    try {
      const before = await handle.client.listTools();
      expect(before.tools.map((tool) => tool.name)).toContain(
        'copy_gallery_template',
      );

      const result = (await handle.client.callTool({
        name: 'copy_gallery_template',
        arguments: { slug: 'invoice' },
      })) as { isError?: boolean; content: Array<{ text: string }> };

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('READ');
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      await handle.cleanup();
    }
  });

  it('除籍・失効ではリソース一覧からもワークスペース系が消える', async () => {
    // 接続時は ADMIN、その後トークンが失効した状態 (= 未認証相当) を作る。
    const server = createMcpServer({
      mode: 'stdio',
      capabilities: capabilitiesForRole('ADMIN'),
      resolveAuthorization: () =>
        Promise.resolve(unauthenticatedAuthorization()),
    });
    const client = new Client(
      { name: 'e2e-revoked', version: '0.0.0' },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    try {
      const before = await client.listResources();
      expect(before.resources.map((resource) => resource.uri)).toContain(
        'reportflow://designs',
      );

      await client
        .callTool({ name: 'list_templates', arguments: {} })
        .catch(() => undefined);

      const after = await client.listResources();
      expect(after.resources.map((resource) => resource.uri)).not.toContain(
        'reportflow://designs',
      );
      expect(after.resources.map((resource) => resource.uri)).toContain(
        'reportflow://errors',
      );
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      await client.close();
    }
  });

  it('降格は次の tools/list に反映される（call ガードがカタログを貼り替える）', async () => {
    const handle = await staleCatalogClient();
    try {
      await handle.client
        .callTool({ name: 'copy_gallery_template', arguments: { slug: 'x' } })
        .catch(() => undefined);

      const after = await handle.client.listTools();
      expect(after.tools.map((tool) => tool.name)).not.toContain(
        'copy_gallery_template',
      );
    } finally {
      await handle.cleanup();
    }
  });
});

describe('widget 有効時 (ChatGPT App 経路) でも権限集合がずれない', () => {
  // 仕様変更 (PRJ-3-2679): widget 有効時（`?widgets=1`、または受理済みの ChatGPT 宛てトークンの固定 URL。PRJ-3-2947 / PRJ-3-2950）は編集ツールが増える。増えるのはそれだけで、
  // READ には書き込み（apply_design_changes）を出さない＝既存ツールの権限集合はずれない。
  it('widget 有効時に READ に増えるのは編集の読み取り 2 ツールだけ（既存の権限集合はずれない）', async () => {
    const authorization = fixedAuthorization('READ');
    const withWidgets = createMcpServer({
      mode: 'http',
      enableWidgets: true,
      ...authorizationOptions(authorization),
    });
    const client = new Client(
      { name: 'e2e-widgets', version: '0.0.0' },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      withWidgets.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const { tools } = await client.listTools();
    await client.close();

    expect(tools.map((tool) => tool.name).sort()).toEqual(
      [
        ...(await toolNames('http', { role: 'READ' })),
        'open_design_editor',
        'preview_design_changes',
      ].sort(),
    );
  });
});

// PRJ-3-2704: ChatGPT 内のデザイン編集は有効なプランだけ。有効なプランが無い WS では一覧に出さず、
// 名前を直接指定した tools/call も SDK が handler（と上流）より前に断る（ツールを
// 無効にしているため。プランの案内が利用者に届くのは API の 403 の経路だけ）
describe('有効なプランが無い WS では ChatGPT 内のデザイン編集ツールを出さない (PRJ-3-2704)', () => {
  const connect = async (designEditPlan: boolean) => {
    const server = createMcpServer({
      mode: 'http',
      enableWidgets: true,
      ...authorizationOptions(fixedAuthorization('ADMIN', designEditPlan)),
    });
    const client = new Client(
      { name: 'e2e-plan', version: '0.0.0' },
      { capabilities: {} },
    );
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    return client;
  };

  // 仕様変更 (PRJ-3-3145): 白紙作成の create_blank_design を足して 4 ツール
  it('有効なプランが無い WS の ADMIN の一覧には編集の 4 ツールが無く、有効なプランにはある', async () => {
    const noPlan = await connect(false);
    const withPlan = await connect(true);
    try {
      const noPlanNames = (await noPlan.listTools()).tools.map((t) => t.name);
      const planNames = (await withPlan.listTools()).tools.map((t) => t.name);
      for (const name of DESIGN_EDITOR_TOOL_NAMES) {
        expect(noPlanNames).not.toContain(name);
        expect(planNames).toContain(name);
      }
      // 編集以外のツールは同じ
      expect(noPlanNames.sort()).toEqual(
        planNames.filter((n) => !DESIGN_EDITOR_TOOL_NAMES.includes(n)).sort(),
      );
    } finally {
      await noPlan.close();
      await withPlan.close();
    }
  });

  it('有効なプランが無い WS で編集ツールを直接呼ぶと拒否され、上流 fetch は 0 回', async () => {
    const noPlan = await connect(false);
    try {
      await expect(
        noPlan.callTool({
          name: 'open_design_editor',
          arguments: { designId: 'd1' },
        }),
      ).rejects.toThrow(/open_design_editor/);
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      await noPlan.close();
    }
  });
});
