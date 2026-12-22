import {
  STATE_CACHE_MAX_ENTRIES,
  STATE_CACHE_TTL_MS,
  clearDesignOpsStateCache,
  designOpsStateCacheStats,
  getDesignOpsState,
  setDesignOpsStateCacheMaxCharsForTest,
} from './design-ops-client';

/**
 * state の ETag / If-None-Match（PRJ-3-3235）。reposts-api は本文の sha256 を ETag にして、
 * 一致すれば 304 で本文を返さない。MCP は覚えた本文を使い、変わっていれば読み直す。
 */
let mockBearer = 'Bearer user-1';
jest.mock('./auth', () => ({
  requestWithAuth: jest.fn(
    (fn: (h: Record<string, string>) => unknown): unknown =>
      fn({ Authorization: mockBearer }),
  ),
}));
jest.mock('./gallery-client', () => ({
  getAppKey: () => 'app-key-1',
  getMainApiBaseUrl: () => 'https://api.example.test',
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const state = (revision: string) => ({
  designId: 'd1',
  version: 1,
  revision,
  pages: [{ id: 'p1', objectSchemes: [{ id: 'o1', text: 'a' }] }],
  examples: [],
});

const ok = (body: unknown, etag: string | null) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: () => Promise.resolve(body),
  headers: new Headers(etag ? { ETag: etag } : {}),
  body: null,
});

const notModified = (etag: string) => ({
  ok: false,
  status: 304,
  statusText: 'Not Modified',
  json: () => Promise.reject(new Error('304 has no body')),
  headers: new Headers({ ETag: etag }),
  body: null,
});

const sentIfNoneMatch = (call: number): string | undefined =>
  (mockFetch.mock.calls[call][1].headers as Record<string, string>)[
    'If-None-Match'
  ];

beforeEach(() => {
  mockFetch.mockReset();
  clearDesignOpsStateCache();
  setDesignOpsStateCacheMaxCharsForTest();
  mockBearer = 'Bearer user-1';
});

afterEach(() => {
  jest.restoreAllMocks();
});

const charsOf = (revision: string): number =>
  JSON.stringify(state(revision)).length;

describe('getDesignOpsState の ETag（PRJ-3-3235）', () => {
  it('2 回目は If-None-Match を送り、304 なら覚えた本文を返す', async () => {
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockResolvedValueOnce(notModified('"e1"'));

    const first = await getDesignOpsState('ws', 'd1');
    const second = await getDesignOpsState('ws', 'd1');

    expect(sentIfNoneMatch(0)).toBeUndefined();
    expect(sentIfNoneMatch(1)).toBe('"e1"');
    expect(second).toEqual(first);
    expect(second.revision).toBe('r1');
  });

  it('変わっていれば（200）新しい本文を返し、次からは新しい ETag を送る', async () => {
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockResolvedValueOnce(ok(state('r2'), '"e2"'))
      .mockResolvedValueOnce(notModified('"e2"'));

    await getDesignOpsState('ws', 'd1');
    const changed = await getDesignOpsState('ws', 'd1');
    const again = await getDesignOpsState('ws', 'd1');

    expect(changed.revision).toBe('r2');
    expect(sentIfNoneMatch(2)).toBe('"e2"');
    expect(again.revision).toBe('r2');
  });

  it('返した本文を書き換えても、覚えた本文は変わらない', async () => {
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockResolvedValueOnce(notModified('"e1"'))
      .mockResolvedValueOnce(notModified('"e1"'));

    const first = await getDesignOpsState('ws', 'd1');
    first.pages[0].label = 'mutated';
    const second = await getDesignOpsState('ws', 'd1');
    second.revision = 'mutated';
    const third = await getDesignOpsState('ws', 'd1');

    expect(third.pages[0].label).toBeUndefined();
    expect(third.revision).toBe('r1');
  });

  it('304 を待つ間に別の読み取りが新しい本文を覚えたら、古い本文で上書きしない', async () => {
    let finishFirst!: (v: unknown) => void;
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockReturnValueOnce(new Promise((r) => (finishFirst = r)))
      .mockResolvedValueOnce(ok(state('r2'), '"e2"'))
      .mockResolvedValueOnce(notModified('"e2"'));

    await getDesignOpsState('ws', 'd1');
    const slow = getDesignOpsState('ws', 'd1');
    // 別の利用者の鍵にならないよう同じ Authorization のまま、相乗りの期限を外して読む
    const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
    try {
      await getDesignOpsState('ws', 'd1');
    } finally {
      now.mockRestore();
    }
    finishFirst(notModified('"e1"'));
    await slow;
    const latest = await getDesignOpsState('ws', 'd1');

    expect(sentIfNoneMatch(3)).toBe('"e2"');
    expect(latest.revision).toBe('r2');
  });

  it('ETag の無い応答は覚えない（古い API）', async () => {
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), null))
      .mockResolvedValueOnce(ok(state('r1'), null));

    await getDesignOpsState('ws', 'd1');
    await getDesignOpsState('ws', 'd1');

    expect(sentIfNoneMatch(1)).toBeUndefined();
  });

  it('別の利用者（Authorization が違う）には覚えた本文の ETag を送らない', async () => {
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'));

    await getDesignOpsState('ws', 'd1');
    mockBearer = 'Bearer user-2';
    await getDesignOpsState('ws', 'd1');

    expect(sentIfNoneMatch(1)).toBeUndefined();
  });

  it('If-None-Match を送っていないのに 304 が来たら失敗にする（本文が無い）', async () => {
    mockFetch.mockResolvedValueOnce(notModified('"e1"'));

    await expect(getDesignOpsState('ws', 'd1')).rejects.toThrow(
      'state returned 304 without a cached body',
    );
  });

  it(`覚えるのは ${STATE_CACHE_MAX_ENTRIES} 件まで（古く使ったものから捨てる）`, async () => {
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve(ok(state('r1'), `"${url}"`)),
    );
    for (let i = 0; i <= STATE_CACHE_MAX_ENTRIES; i += 1) {
      await getDesignOpsState('ws', `d${i}`);
    }
    mockFetch.mockClear();

    // d0 は最も古いので捨てられ、d1 は残っている（d1 を先に読む。d0 を読み直すと次に古い d1 が捨てられる）
    await getDesignOpsState('ws', 'd1');
    await getDesignOpsState('ws', 'd0');

    expect(sentIfNoneMatch(0)).toContain('/design/d1/agent-ops/state');
    expect(sentIfNoneMatch(1)).toBeUndefined();
  });

  it('合計の文字数が上限を超えたら、古く使ったものから捨てる', async () => {
    setDesignOpsStateCacheMaxCharsForTest(charsOf('r1') * 2);
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve(ok(state('r1'), `"${url}"`)),
    );
    await getDesignOpsState('ws', 'a');
    await getDesignOpsState('ws', 'b');
    await getDesignOpsState('ws', 'c');

    expect(designOpsStateCacheStats()).toEqual({
      entries: 2,
      chars: charsOf('r1') * 2,
    });
    mockFetch.mockClear();
    await getDesignOpsState('ws', 'b');
    await getDesignOpsState('ws', 'a');
    expect(sentIfNoneMatch(0)).toContain('/design/b/agent-ops/state');
    expect(sentIfNoneMatch(1)).toBeUndefined();
  });

  it('1 件で上限を超える本文は覚えない', async () => {
    setDesignOpsStateCacheMaxCharsForTest(charsOf('r1') - 1);
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'));

    await getDesignOpsState('ws', 'd1');
    expect(designOpsStateCacheStats()).toEqual({ entries: 0, chars: 0 });
    await getDesignOpsState('ws', 'd1');
    expect(sentIfNoneMatch(1)).toBeUndefined();
  });

  it(`${STATE_CACHE_TTL_MS} ms 使われなかった項目は捨て、If-None-Match を送らない`, async () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockResolvedValueOnce(notModified('"e1"'))
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'));

    await getDesignOpsState('ws', 'd1');
    // 期限の直前に使うと、使った時刻から数え直す
    now.mockReturnValue(start + STATE_CACHE_TTL_MS - 1);
    await getDesignOpsState('ws', 'd1');
    now.mockReturnValue(start + STATE_CACHE_TTL_MS * 2 - 1);
    await getDesignOpsState('ws', 'd1');

    expect(sentIfNoneMatch(1)).toBe('"e1"');
    expect(sentIfNoneMatch(2)).toBeUndefined();
    expect(designOpsStateCacheStats().entries).toBe(1);
  });

  it('入れ替えと期限切れで合計の文字数が正しく減る', async () => {
    const start = Date.now();
    const now = jest.spyOn(Date, 'now').mockReturnValue(start);
    mockFetch
      .mockResolvedValueOnce(ok(state('r1'), '"e1"'))
      .mockResolvedValueOnce(ok(state('r22'), '"e2"'))
      .mockResolvedValueOnce(ok(state('r1'), '"x"'));

    await getDesignOpsState('ws', 'd1');
    await getDesignOpsState('ws', 'd1');
    expect(designOpsStateCacheStats()).toEqual({
      entries: 1,
      chars: charsOf('r22'),
    });
    now.mockReturnValue(start + STATE_CACHE_TTL_MS);
    await getDesignOpsState('ws', 'other');
    expect(designOpsStateCacheStats()).toEqual({
      entries: 1,
      chars: charsOf('r1'),
    });
  });
});
