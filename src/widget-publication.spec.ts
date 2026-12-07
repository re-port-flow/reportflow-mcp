import request from 'supertest';
import { buildHttpApp } from './http-server';
import {
  fixedAuthorization,
  unauthenticatedAuthorization,
} from './integration/helpers/createTestClient';
import { DESIGN_EDITOR_WIDGET_URI } from './widgets/design-editor';
import { TEMPLATE_LIST_WIDGET_URI } from './widgets/template-list';
import type { WorkspaceAuthorization } from './workspace-role';
import {
  CHATGPT_APP_OAUTH_CLIENT_ID,
  CHATGPT_CLIENT_PLATFORM,
  isChatgptAccessToken,
  oauthClientIdFromAccessToken,
  widgetsEnabledForHttpRequest,
} from './widget-publication';

const unsignedJwt = (payload: Record<string, unknown>): string => {
  const header = Buffer.from(
    JSON.stringify({ alg: 'none', typ: 'JWT' }),
  ).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${header}.${body}.x`;
};

describe('widgetsEnabledForHttpRequest', () => {
  const accepted = (
    accessToken: string | undefined,
    widgetsQuery: string | null = null,
  ) =>
    widgetsEnabledForHttpRequest({
      widgetsQuery,
      upstreamAccepted: true,
      accessToken,
    });

  it('?widgets=1 はトークンが無くても公開する', () => {
    expect(
      widgetsEnabledForHttpRequest({
        widgetsQuery: '1',
        upstreamAccepted: false,
        accessToken: undefined,
      }),
    ).toBe(true);
  });

  it('widgets が 1 以外なら従来クエリだけでは公開しない', () => {
    expect(accepted(undefined, '0')).toBe(false);
    expect(accepted(undefined, 'true')).toBe(false);
    expect(accepted(undefined, '')).toBe(false);
  });

  it('上流が受理した chatgpt-app だけ固定 URL で公開する', () => {
    const token = unsignedJwt({ client_id: CHATGPT_APP_OAUTH_CLIENT_ID });
    expect(accepted(token)).toBe(true);
    expect(oauthClientIdFromAccessToken(token)).toBe(
      CHATGPT_APP_OAUTH_CLIENT_ID,
    );
  });

  it('別 client_id・欠落・空文字・大文字違いは公開しない', () => {
    expect(accepted(unsignedJwt({ client_id: 'claude-ai-mcp' }))).toBe(false);
    expect(accepted(unsignedJwt({ workspace_id: 'ws' }))).toBe(false);
    expect(accepted(unsignedJwt({ client_id: '' }))).toBe(false);
    expect(accepted(unsignedJwt({ client_id: 'ChatGPT-app' }))).toBe(false);
    expect(accepted(unsignedJwt({ client_id: ' chatgpt-app' }))).toBe(false);
  });

  it('上流が受理していない Bearer は claim が chatgpt-app でも公開しない', () => {
    expect(
      widgetsEnabledForHttpRequest({
        widgetsQuery: null,
        upstreamAccepted: false,
        accessToken: unsignedJwt({ client_id: CHATGPT_APP_OAUTH_CLIENT_ID }),
      }),
    ).toBe(false);
  });

  // PRJ-3-2950: ChatGPT の既存プラグインは DCR 登録で client ID を変えられない。
  // reposts-api が登録済み redirect_uri から決めて署名した client_platform を見る。
  it('既存プラグインの DCR 接続（client_platform: chatgpt）も公開する', () => {
    const token = unsignedJwt({
      client_id: 'dcr-0123456789abcdef0123456789abcdef',
      client_platform: CHATGPT_CLIENT_PLATFORM,
    });
    expect(accepted(token)).toBe(true);
    expect(isChatgptAccessToken(token)).toBe(true);
  });

  it('DCR の client_id だけ（client_platform なし）は公開しない', () => {
    expect(
      accepted(
        unsignedJwt({ client_id: 'dcr-0123456789abcdef0123456789abcdef' }),
      ),
    ).toBe(false);
  });

  it('client_platform の別値・大文字違い・非文字列・client_id 欠落は公開しない', () => {
    const dcr = 'dcr-0123456789abcdef0123456789abcdef';
    expect(
      accepted(unsignedJwt({ client_id: dcr, client_platform: 'claude' })),
    ).toBe(false);
    expect(
      accepted(unsignedJwt({ client_id: dcr, client_platform: 'ChatGPT' })),
    ).toBe(false);
    expect(
      accepted(unsignedJwt({ client_id: dcr, client_platform: ' chatgpt' })),
    ).toBe(false);
    expect(
      accepted(unsignedJwt({ client_id: dcr, client_platform: ['chatgpt'] })),
    ).toBe(false);
    expect(
      accepted(unsignedJwt({ client_id: dcr, client_platform: true })),
    ).toBe(false);
    expect(accepted(unsignedJwt({ client_platform: 'chatgpt' }))).toBe(false);
    expect(
      accepted(unsignedJwt({ client_id: '', client_platform: 'chatgpt' })),
    ).toBe(false);
  });

  it('上流が受理していない Bearer は client_platform が chatgpt でも公開しない', () => {
    expect(
      widgetsEnabledForHttpRequest({
        widgetsQuery: null,
        upstreamAccepted: false,
        accessToken: unsignedJwt({
          client_id: 'dcr-0123456789abcdef0123456789abcdef',
          client_platform: CHATGPT_CLIENT_PLATFORM,
        }),
      }),
    ).toBe(false);
  });

  it('JSON が null・配列のトークンは ChatGPT 宛てとしない', () => {
    const raw = (json: string) =>
      `${Buffer.from('{}').toString('base64url')}.${Buffer.from(json).toString('base64url')}.x`;
    expect(isChatgptAccessToken(raw('null'))).toBe(false);
    expect(isChatgptAccessToken(raw('["chatgpt"]'))).toBe(false);
  });

  it('壊れたトークンは client_id を持たない', () => {
    expect(oauthClientIdFromAccessToken('not-a-jwt')).toBeNull();
    expect(accepted('not-a-jwt')).toBe(false);
  });
});

type ToolRow = { name: string; _meta?: Record<string, unknown> };

const parseRpc = (res: {
  text: string;
  body: unknown;
}): Record<string, unknown> => {
  const dataLine = res.text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .at(-1);
  if (dataLine !== undefined) {
    return JSON.parse(dataLine.slice('data: '.length)) as Record<
      string,
      unknown
    >;
  }
  return res.body as Record<string, unknown>;
};

const listTools = async (
  app: ReturnType<typeof buildHttpApp>,
  options: { query?: string; authorization?: string } = {},
): Promise<ToolRow[]> => {
  const req = request(app)
    .post(`/mcp${options.query ?? ''}`)
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  if (options.authorization !== undefined) {
    req.set('Authorization', options.authorization);
  }
  const res = await req.expect(200);
  const msg = parseRpc(res);
  if (msg.error !== undefined) {
    throw new Error(`tools/list failed: ${JSON.stringify(msg.error)}`);
  }
  const tools = (msg.result as { tools?: unknown } | undefined)?.tools;
  if (!Array.isArray(tools)) {
    throw new Error(`tools/list returned no tools array: ${res.text}`);
  }
  return tools as ToolRow[];
};

const listResourceUris = async (
  app: ReturnType<typeof buildHttpApp>,
  authorization?: string,
): Promise<string[]> => {
  const req = request(app)
    .post('/mcp')
    .set('Accept', 'application/json, text/event-stream')
    .send({ jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} });
  if (authorization !== undefined) req.set('Authorization', authorization);
  const res = await req.expect(200);
  const msg = parseRpc(res);
  if (msg.error !== undefined) {
    throw new Error(`resources/list failed: ${JSON.stringify(msg.error)}`);
  }
  const resources = (msg.result as { resources?: unknown } | undefined)
    ?.resources;
  if (!Array.isArray(resources)) {
    throw new Error(`resources/list returned no resources array: ${res.text}`);
  }
  return (resources as Array<{ uri: string }>).map((resource) => resource.uri);
};

const bearer = (claims: Record<string, unknown>): string =>
  `Bearer ${unsignedJwt(claims)}`;

const chatgptBearer = bearer({
  client_id: CHATGPT_APP_OAUTH_CLIENT_ID,
  workspace_id: 'ws-1',
});

// ChatGPT の既存プラグイン（DCR 登録）の受理済みトークン（PRJ-3-2950）
const chatgptDcrBearer = bearer({
  client_id: 'dcr-0123456789abcdef0123456789abcdef',
  client_platform: CHATGPT_CLIENT_PLATFORM,
  workspace_id: 'ws-1',
});

describe('HTTP widget catalog by OAuth client_id (PRJ-3-2947)', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    global.fetch = jest.fn().mockResolvedValue(
      new Response(JSON.stringify({ designs: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    ) as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  const appFor = (authorization: WorkspaceAuthorization) =>
    buildHttpApp({
      resolveAuthorization: () => Promise.resolve(authorization),
    });

  it('受理済み chatgpt-app の固定 URL で編集ツールと outputTemplate と widget resource を出す', async () => {
    const app = appFor(fixedAuthorization('ADMIN'));
    const tools = await listTools(app, { authorization: chatgptBearer });
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'open_design_editor',
        'preview_design_changes',
        'apply_design_changes',
        'search',
        'fetch',
      ]),
    );
    const search = tools.find((tool) => tool.name === 'search');
    expect(search?._meta?.['openai/outputTemplate']).toBe(
      TEMPLATE_LIST_WIDGET_URI,
    );
    const editor = tools.find((tool) => tool.name === 'open_design_editor');
    expect(editor?._meta?.['openai/outputTemplate']).toBe(
      DESIGN_EDITOR_WIDGET_URI,
    );
    const uris = await listResourceUris(app, chatgptBearer);
    expect(uris).toContain(DESIGN_EDITOR_WIDGET_URI);
    expect(uris).toContain(TEMPLATE_LIST_WIDGET_URI);
  });

  it('既存プラグインの DCR 接続（client_platform: chatgpt）でも編集ツールと widget resource を出す（PRJ-3-2950）', async () => {
    const app = appFor(fixedAuthorization('ADMIN'));
    const tools = await listTools(app, { authorization: chatgptDcrBearer });
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        'open_design_editor',
        'preview_design_changes',
        'apply_design_changes',
      ]),
    );
    expect(
      tools.find((tool) => tool.name === 'open_design_editor')?._meta?.[
        'openai/outputTemplate'
      ],
    ).toBe(DESIGN_EDITOR_WIDGET_URI);
    const uris = await listResourceUris(app, chatgptDcrBearer);
    expect(uris).toContain(DESIGN_EDITOR_WIDGET_URI);
    expect(uris).toContain(TEMPLATE_LIST_WIDGET_URI);
  });

  it('DCR 接続でも READ には適用を出さず、無料プランには編集ツールを出さない（権限は client_platform で変わらない）', async () => {
    const readNames = (
      await listTools(appFor(fixedAuthorization('READ')), {
        authorization: chatgptDcrBearer,
      })
    ).map((tool) => tool.name);
    expect(readNames).toContain('open_design_editor');
    expect(readNames).not.toContain('apply_design_changes');

    const freeNames = (
      await listTools(appFor(fixedAuthorization('ADMIN', false)), {
        authorization: chatgptDcrBearer,
      })
    ).map((tool) => tool.name);
    expect(freeNames).not.toContain('open_design_editor');
  });

  it('未認証・拒否されたトークンは client_platform: chatgpt があっても公開しない', async () => {
    const app = appFor(unauthenticatedAuthorization());
    const names = (
      await listTools(app, { authorization: chatgptDcrBearer })
    ).map((tool) => tool.name);
    expect(names).not.toContain('open_design_editor');
    const uris = await listResourceUris(app, chatgptDcrBearer);
    expect(uris).not.toContain(DESIGN_EDITOR_WIDGET_URI);
  });

  it('READ は編集の読み取りだけ、WRITE は適用も出す', async () => {
    const readTools = await listTools(appFor(fixedAuthorization('READ')), {
      authorization: chatgptBearer,
    });
    const readNames = readTools.map((tool) => tool.name);
    expect(readNames).toEqual(
      expect.arrayContaining(['open_design_editor', 'preview_design_changes']),
    );
    expect(readNames).not.toContain('apply_design_changes');
    expect(readNames).not.toContain('copy_gallery_template');

    const writeNames = (
      await listTools(appFor(fixedAuthorization('WRITE')), {
        authorization: chatgptBearer,
      })
    ).map((tool) => tool.name);
    expect(writeNames).toContain('apply_design_changes');
    expect(writeNames).toContain('copy_gallery_template');
  });

  it('無料プランは chatgpt-app でも編集ツールを出さない', async () => {
    const names = (
      await listTools(appFor(fixedAuthorization('ADMIN', false)), {
        authorization: chatgptBearer,
      })
    ).map((tool) => tool.name);
    expect(names).not.toContain('open_design_editor');
    expect(names).not.toContain('apply_design_changes');
  });

  it.each([
    ['別 client', bearer({ client_id: 'claude-ai-mcp' })],
    [
      'DCR client（client_platform なし）',
      bearer({ client_id: 'dcr-0123456789abcdef0123456789abcdef' }),
    ],
    ['claim 欠落', bearer({ workspace_id: 'ws-1' })],
    ['壊れたトークン', 'Bearer not-a-jwt'],
  ])('%s では widget を出さない', async (_label, authorization) => {
    const app = appFor(fixedAuthorization('ADMIN'));
    const tools = await listTools(app, { authorization });
    const names = tools.map((tool) => tool.name);
    expect(names).not.toContain('open_design_editor');
    expect(names).toContain('search');
    expect(
      tools.find((tool) => tool.name === 'search')?._meta?.[
        'openai/outputTemplate'
      ],
    ).toBeUndefined();
    const uris = await listResourceUris(app, authorization);
    expect(uris).not.toContain(DESIGN_EDITOR_WIDGET_URI);
  });

  it('未認証・拒否されたトークンは chatgpt-app claim があっても公開しない', async () => {
    const app = appFor(unauthenticatedAuthorization());
    const names = (await listTools(app, { authorization: chatgptBearer })).map(
      (tool) => tool.name,
    );
    expect(names).not.toContain('open_design_editor');
    expect(names).not.toContain('search');
    const uris = await listResourceUris(app, chatgptBearer);
    expect(uris).not.toContain(DESIGN_EDITOR_WIDGET_URI);
  });

  it('Bearer 無しの固定 URL は widget を出さず、?widgets=1 は READ で従来どおり出す', async () => {
    const app = appFor(fixedAuthorization('READ'));
    const plain = (await listTools(app)).map((tool) => tool.name);
    expect(plain).not.toContain('open_design_editor');
    expect(plain).toContain('search');

    const legacy = (await listTools(app, { query: '?widgets=1' })).map(
      (tool) => tool.name,
    );
    expect(legacy).toContain('open_design_editor');
    expect(legacy).not.toContain('apply_design_changes');
  });

  it('リクエスト間で client_id が漏れない', async () => {
    const app = appFor(fixedAuthorization('ADMIN'));
    const first = await listTools(app, { authorization: chatgptBearer });
    expect(first.map((tool) => tool.name)).toContain('open_design_editor');
    const second = await listTools(app, {
      authorization: bearer({ client_id: 'reportflow-mcp' }),
    });
    expect(second.map((tool) => tool.name)).not.toContain('open_design_editor');
  });
});
