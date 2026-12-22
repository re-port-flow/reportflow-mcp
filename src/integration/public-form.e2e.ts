// 公開フォームのツールを実プロトコル経由で呼ぶ (PRJ-3-3505)。
// 上流 (fetch) だけを差し替え、何を送り、応答とテレメトリに何が残るかを見る。
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import { runWithHttpAuth } from '../auth-context';
import { createMcpServer } from '../server';
import type { TelemetryEvent } from '../telemetry';
import {
  authorizationOptions,
  fixedAuthorization,
  unauthenticatedAuthorization,
} from './helpers/createTestClient';
import type { WorkspaceAuthorization } from '../workspace-role';

const upstream = jest.fn();
global.fetch = upstream as unknown as typeof fetch;

const TOKEN = 'b'.repeat(43);
const url = `http://localhost:3000/forms/#${TOKEN}`;
const SECRET_INPUT = 'secret-input-value';

const connect = async (authorization: WorkspaceAuthorization) => {
  const events: TelemetryEvent[] = [];
  const server = createMcpServer({
    mode: 'http',
    ...authorizationOptions(authorization),
    telemetry: {
      track: (event) => void events.push(event),
      flush: () => Promise.resolve(),
    },
  });
  const client = new Client({ name: 'e2e-public-form', version: '0.0.0' });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return { client, events };
};

type Result = { isError?: boolean; content: Array<{ text: string }> };

beforeEach(() => jest.clearAllMocks());

it('UNREAD のアカウントでも生成でき、余分な引数は送らず、token と入力値はテレメトリに残らない', async () => {
  upstream.mockImplementation(() =>
    Promise.resolve(
      new Response('%PDF-1.7', {
        headers: {
          'Content-Type': 'application/pdf',
          'X-Download-Url': 'https://example.com/dl',
          'X-Download-Expires-At': '2026-12-19T01:00:00.000Z',
        },
      }),
    ),
  );
  await runWithHttpAuth({ accessToken: 'test-bearer' }, async () => {
    const { client, events } = await connect(fixedAuthorization('UNREAD'));
    const result = (await client.callTool({
      name: 'generate_pdf_from_public_form',
      arguments: {
        url,
        params: { name: SECRET_INPUT },
        workspaceId: 'other-ws',
        designId: 'other-design',
        version: 9,
        webhook: 'https://evil.example',
      },
    })) as Result;
    await client.close();

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toContain('https://example.com/dl');

    const generated = upstream.mock.calls.filter(([target]) =>
      String(target).includes('/public/forms/account/generate'),
    );
    expect(generated).toHaveLength(1);
    expect(JSON.parse((generated[0][1] as RequestInit).body as string)).toEqual(
      { formToken: TOKEN, params: { name: SECRET_INPUT } },
    );

    const invoked = events.filter(
      (event) => event.event === 'integration.mcp.invoked',
    );
    expect(invoked).toHaveLength(1);
    expect(invoked[0].properties).toMatchObject({
      tool: 'generate_pdf_from_public_form',
      source: 'public_form',
      success: true,
    });
    const recorded = JSON.stringify(events);
    expect(recorded).not.toContain(TOKEN);
    expect(recorded).not.toContain(SECRET_INPUT);
  });
});

it('未認証では一覧に出ず、直接呼んでも上流へ送らない', async () => {
  const { client } = await connect(unauthenticatedAuthorization());
  const { tools } = await client.listTools();
  expect(tools.map((tool) => tool.name)).not.toContain(
    'generate_pdf_from_public_form',
  );
  await expect(
    client.callTool({
      name: 'generate_pdf_from_public_form',
      arguments: { url, params: {} },
    }),
  ).rejects.toThrow(/generate_pdf_from_public_form/);
  await client.close();
  expect(upstream).not.toHaveBeenCalled();
});

it('公式でない URL は外部へ何も送らない', async () => {
  const { client } = await connect(fixedAuthorization('ADMIN'));
  const result = (await client.callTool({
    name: 'get_public_form',
    arguments: { url: `https://evil.example/forms/#${TOKEN}` },
  })) as Result;
  await client.close();
  expect(result.isError).toBe(true);
  expect(upstream).not.toHaveBeenCalled();
});
