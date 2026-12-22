import { PNG } from 'pngjs';
import { AuthRequiredError, getAuthWorkspaceId } from '../auth';
import { handleImageHandoffProbe } from './image-handoff-probe';
import { handlePreviewDesignChanges } from './preview-design-changes';
import { handleRegisterDesignImage } from './register-design-image';

/**
 * 会話の画像の受け取り（PRJ-3-3371）。ChatGPT の配信と reposts-api はどちらも fetch をモックし、
 * 「どこから受け取り・どこへ何を送り・どう伝えるか」を固定する。
 */
jest.mock('../auth', () => {
  class AuthRequiredError extends Error {}
  return {
    AuthRequiredError,
    getAuthWorkspaceId: jest.fn(),
    getRequestAuthToken: jest.fn(),
    requestWithAuth: jest.fn(
      (fn: (h: Record<string, string>) => unknown): unknown =>
        fn({ Authorization: 'Bearer test-token' }),
    ),
  };
});
jest.mock('./design-proposal-token', () => ({
  signProposal: () => 'signed',
}));

const fileUrl = (name: string) =>
  `https://files.oaiusercontent.com/${name}?sig=SECRET-SIGNATURE`;
const pngOf = (gray: number): Buffer => {
  const png = new PNG({ width: 2, height: 2 });
  png.data.fill(gray);
  return PNG.sync.write(png);
};
const images: Record<string, Buffer> = {
  one: pngOf(10),
  two: pngOf(200),
  empty: Buffer.alloc(0),
  fake: Buffer.from('%PDF-1.7'),
};

type Call = { url: string; body: Record<string, unknown> };
let apiCalls: Call[];
let assetResponse: (body: Record<string, unknown>) => Response;

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });

const fetchMock = jest.fn(
  (input: string | URL, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    if (url.hostname.endsWith('oaiusercontent.com')) {
      const body = images[url.pathname.slice(1)];
      return Promise.resolve(
        body
          ? new Response(new Uint8Array(body))
          : new Response('gone', { status: 403 }),
      );
    }
    const body = init?.body
      ? (JSON.parse(init.body as string) as Record<string, unknown>)
      : {};
    if (init?.method === 'POST') apiCalls.push({ url: url.pathname, body });
    if (url.pathname.endsWith('/agent-ops/assets')) {
      return Promise.resolve(assetResponse(body));
    }
    if (url.pathname.endsWith('/preview')) {
      return Promise.resolve(
        json({
          outcome: 'success',
          proposed: true,
          version: 1,
          baseRevision: 'rev-1',
          pageCount: 2,
          pages: [],
        }),
      );
    }
    return Promise.resolve(
      json({
        designId: 'd1',
        version: 1,
        revision: 'rev-1',
        pages: [{ id: 'p1' }, { id: 'p2' }],
        examples: [],
      }),
    );
  },
);

const register = (name: string, pageId = 'p1') =>
  handleRegisterDesignImage({
    file: { download_url: fileUrl(name), file_id: `file-${name}` },
    pageId,
  });

describe('register_design_image / image_handoff_probe', () => {
  const realFetch = global.fetch;
  let log: jest.SpyInstance;
  beforeEach(() => {
    apiCalls = [];
    assetResponse = (body) =>
      json(
        {
          imageKey: `key-${Object.keys(images).find(
            (k) => images[k].toString('base64') === body.contentBase64,
          )}`,
          width: 2,
          height: 2,
          expiresAt: '2026-12-15T04:00:00.000Z',
        },
        201,
      );
    jest.mocked(getAuthWorkspaceId).mockResolvedValue('ws-1');
    fetchMock.mockClear();
    global.fetch = fetchMock as unknown as typeof fetch;
    log = jest.spyOn(console, 'log').mockImplementation();
  });
  afterEach(() => {
    global.fetch = realFetch;
    log.mockRestore();
  });

  /** 署名付き URL・画像の中身が、結果にもログにも出ていない */
  const expectNoLeak = (result: unknown) => {
    const text = JSON.stringify([result, log.mock.calls]);
    expect(text).not.toContain('SECRET-SIGNATURE');
    expect(text).not.toContain('https://files.');
    expect(text).not.toContain(images.one.toString('base64'));
  };

  it('受け取った PNG をそのまま登録し、プレビューに渡せる操作を返す。テンプレートは変えない', async () => {
    const result = await register('one');
    expect(result.isError).toBeUndefined();
    expect(apiCalls).toEqual([
      {
        url: expect.stringMatching(/\/ws-1\/design\/agent-ops\/assets$/),
        body: {
          mimeType: 'image/png',
          contentBase64: images.one.toString('base64'),
        },
      },
    ]);
    expect(result.structuredContent).toMatchObject({
      registered: true,
      applied: false,
      imageKey: 'key-one',
      operation: {
        kind: 'update_page',
        pageId: 'p1',
        patch: { image: 'key-one' },
      },
    });
    expectNoLeak(result);
  });

  it('2 枚 × 2 ページ: 登録の順番に関わらず、指定したページとの対応のままプレビューに渡る', async () => {
    const results = [await register('two', 'p1'), await register('one', 'p2')];
    const operations = results.map(
      (r) => r.structuredContent?.['operation'] as Record<string, unknown>,
    );
    await handlePreviewDesignChanges({
      designId: 'd1',
      batch: { schemaVersion: 2, operations },
    });
    const preview = apiCalls.find((c) => c.url.endsWith('/preview'));
    expect(
      (preview?.body.batch as { operations: unknown[] }).operations,
    ).toEqual([
      { kind: 'update_page', pageId: 'p1', patch: { image: 'key-two' } },
      { kind: 'update_page', pageId: 'p2', patch: { image: 'key-one' } },
    ]);
    // 登録とプレビューだけで、適用は呼ばない
    expect(apiCalls.some((c) => c.url.endsWith('/apply'))).toBe(false);
  });

  it.each([
    ['empty', 'empty'],
    ['fake', 'document_not_image'],
    ['expired', 'expired'],
  ])('%s のファイルは %s で、API に何も送らない', async (name, code) => {
    const result = await register(name);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      view: 'error',
      error: code,
    });
    expect(result.content[0].text).toContain('テンプレートは変わっていません');
    expect(apiCalls).toEqual([]);
    expectNoLeak(result);
  });

  it('許可していない取得先は、取得も登録もしない', async () => {
    const result = await handleRegisterDesignImage({
      file: { download_url: 'https://evil.test/a.png', file_id: 'f' },
      pageId: 'p1',
    });
    expect(result.structuredContent).toMatchObject({
      error: 'host_not_allowed',
    });
    expect(JSON.stringify(result)).not.toContain('evil.test');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('ワークスペースを決められなければ、ファイルを取りに行かない', async () => {
    jest
      .mocked(getAuthWorkspaceId)
      .mockRejectedValue(new AuthRequiredError('再認証が必要です。'));
    const result = await register('one');
    expect(result.isError).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      '画像の拒否',
      () => json({ code: 'DESIGN_ASSET_INVALID_IMAGE', message: '破損' }, 400),
      'DESIGN_ASSET_INVALID_IMAGE',
      '登録できませんでした',
    ],
    [
      '権限不足',
      () => json({ message: '権限なし' }, 403),
      'permission_denied',
      '編集者以上',
    ],
    [
      'プランなし',
      () => json({ code: 'DESIGN_AGENT_OPS_PLAN_REQUIRED', message: 'x' }, 403),
      'plan_required',
      'テンプレートは変わっていません',
    ],
    [
      'code の無い拒否',
      () => json({ message: 'too large' }, 413),
      'http_413',
      '登録できませんでした',
    ],
    ['上流の障害', () => json({ message: 'x' }, 502), 'unknown', '呼び直して'],
    ['契約外の応答', () => json({}, 201), 'unknown', '呼び直して'],
  ])(
    '%s: 理由を分けて返し、登録済みと言わない',
    async (_l, res, code, text) => {
      assetResponse = res;
      const result = await register('one');
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ error: code });
      expect(result.structuredContent?.['imageKey']).toBeUndefined();
      expect(result.content[0].text).toContain(text);
      expectNoLeak(result);
    },
  );

  it('再認証が要るときはその案内を返す', async () => {
    assetResponse = () => {
      throw new AuthRequiredError('再認証が必要です。');
    };
    const result = await register('one');
    expect(result.structuredContent).toMatchObject({ error: 'auth_required' });
    expect(result.content[0].text).toContain('再認証が必要です');
  });

  describe('image_handoff_probe（保存しない）', () => {
    const probe = (download_url: string) =>
      handleImageHandoffProbe({ file: { download_url, file_id: 'f' } });

    it('形式・バイト数・ハッシュ・相関 ID だけを返し、API を呼ばない', async () => {
      const result = await probe(fileUrl('one'));
      expect(Object.keys(result.structuredContent).sort()).toEqual([
        'byteLength',
        'correlationId',
        'mimeType',
        'received',
        'sha256',
      ]);
      expect(result.structuredContent).toMatchObject({
        received: true,
        mimeType: 'image/png',
        byteLength: images.one.length,
      });
      expect(apiCalls).toEqual([]);
      expectNoLeak(result);
    });

    it('期限切れは分類して返す', async () => {
      const result = await probe(fileUrl('expired'));
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        received: false,
        error: 'expired',
      });
      expectNoLeak(result);
    });

    it('許可外の取得先は、許可リストを直せるようホスト名だけを返す（ログには出さない）', async () => {
      const result = await probe(
        'https://cdn.other.test/path?sig=SECRET-SIGNATURE',
      );
      expect(result.structuredContent).toMatchObject({
        error: 'host_not_allowed',
        host: 'cdn.other.test',
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain('other.test');
      expectNoLeak(result);
    });
  });
});
