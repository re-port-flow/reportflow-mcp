import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { createMcpServer, type CreateMcpServerOptions } from './server';
import { adminAuthorizationOptions } from './integration/helpers/createTestClient';
import { withTopLevelTitle } from './tool-title';
import { TOOL_CAPABILITIES } from './workspace-permission';

type ListedTool = {
  name: string;
  title?: string;
  annotations?: { title?: string };
};

const listTools = async (
  opts: CreateMcpServerOptions,
): Promise<ListedTool[]> => {
  const server = createMcpServer({ ...adminAuthorizationOptions(), ...opts });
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

/** 審査要件 (両方に title があり、同じ値) を満たさないツール名。 */
const toolsWithTitleProblem = (tools: ListedTool[]): string[] =>
  tools
    .filter((t) => !t.title?.trim() || t.title !== t.annotations?.title)
    .map((t) => t.name);

// 公開条件の違う接続を全部並べる。どの経路の一覧にも title の無いツールを出さない。
const CONNECTIONS: [string, CreateMcpServerOptions][] = [
  ['stdio', { mode: 'stdio' }],
  ['http', { mode: 'http' }],
  ['http + ChatGPT widget', { mode: 'http', enableWidgets: true }],
  ['http + Slack', { mode: 'http', enableSlackBlocks: true }],
  ['http + directory', { mode: 'http', omitUpgradePromotion: true }],
  [
    'http + Claude 編集',
    { mode: 'http', claudeEditor: { apply: 'diagnostic' } },
  ],
];

describe('ツールのトップレベル title (PRJ-3-3483)', () => {
  const originalEnv = process.env;

  beforeEach(() => {
    // staging では検証用のツールも登録される。全ツールを一覧に出して調べる。
    process.env = { ...originalEnv, NODE_ENV: 'staging' };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it.each(CONNECTIONS)(
    '%s: 全ツールの title が空でなく annotations.title と等しい',
    async (_label, opts) => {
      const tools = await listTools(opts);
      expect(tools.length).toBeGreaterThan(0);
      expect(toolsWithTitleProblem(tools)).toEqual([]);
    },
  );

  it('上の接続を合わせると、権限表にある全ツールを調べている', async () => {
    const seen = new Set<string>();
    for (const [, opts] of CONNECTIONS) {
      for (const tool of await listTools(opts)) seen.add(tool.name);
    }
    expect([...seen].sort()).toEqual(Object.keys(TOOL_CAPABILITIES).sort());
  });

  it('title を 1 件外すと、検査が落ちる（空振りしていない）', async () => {
    const tools = await listTools({ mode: 'http' });
    const [first, ...rest] = tools;
    const { title: _removed, ...withoutTitle } = first!;
    expect(toolsWithTitleProblem([withoutTitle, ...rest])).toEqual([
      first!.name,
    ]);
    expect(
      toolsWithTitleProblem([{ ...first!, title: 'other' }, ...rest]),
    ).toEqual([first!.name]);
  });
});

describe('withTopLevelTitle', () => {
  it('annotations.title を写し、ほかのキーを変えない', () => {
    const config = {
      description: 'd',
      annotations: { title: 'T', readOnlyHint: true },
    };
    expect(withTopLevelTitle('t', config)).toEqual({ ...config, title: 'T' });
  });

  it.each([
    ['annotations なし', {}],
    ['title なし', { annotations: {} }],
    ['空白だけ', { annotations: { title: ' ' } }],
  ])('%s は登録時に throw する', (_label, config) => {
    expect(() => withTopLevelTitle('t', config)).toThrow(
      'Tool t has no annotations.title',
    );
  });
});
