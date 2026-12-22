import {
  capabilitiesFor,
  clearWorkspaceRoleCache,
  isExpiredAt,
  isRejectedTokenResolution,
  parseWorkspaceRole,
  resolveWorkspaceAuthorization,
  resolveWorkspaceRole,
  WORKSPACE_ROLE_CACHE_TTL_MS,
  WORKSPACE_ROLE_FRESH_COOLDOWN_MS,
  WORKSPACE_ROLE_TIMEOUT_MS,
  type RoleResolution,
} from './workspace-role';
import { PUBLIC_CAPABILITIES } from './workspace-permission';
import { AuthRequiredError } from './auth';
import { runWithHttpAuth } from './auth-context';

// `getAuthHeaders` は HTTP モードの AsyncLocalStorage / stdio の keychain を触る。
// ここで検査したいのは「上流の応答をどう分類するか」なので、ヘッダー取得は差し替える。
jest.mock('./auth', () => {
  const actual = jest.requireActual<typeof import('./auth')>('./auth');
  return {
    ...actual,
    getAuthHeaders: jest.fn(),
  };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { getAuthHeaders } = require('./auth') as {
  getAuthHeaders: jest.Mock;
};

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

/**
 * `decodeJwtPayload` が読める最小の JWT（署名は検証されない）。
 * workspace_id クレームだけを載せる。
 */
const tokenFor = (workspaceId?: string): string => {
  const payload = Buffer.from(
    JSON.stringify(
      workspaceId === undefined ? {} : { workspace_id: workspaceId },
    ),
    'utf8',
  ).toString('base64url');
  return `header.${payload}.signature`;
};

const WS = 'ws-1';

const jsonResponse = (status: number, body: unknown): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    statusText: `status ${status}`,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
    headers: new Headers(),
    body: null,
  }) as unknown as Response;

/** JSON として読めない応答（CDN が API 応答を HTML に差し替える経路）。 */
const htmlResponse = (): Response =>
  ({
    ok: true,
    status: 200,
    statusText: 'OK',
    json: () => Promise.reject(new SyntaxError('Unexpected token <')),
    text: () => Promise.resolve('<!doctype html>'),
    headers: new Headers(),
    body: null,
  }) as unknown as Response;

const listBody = (
  items: Array<Record<string, unknown>>,
): { results: Array<Record<string, unknown>> } => ({ results: items });

const item = (
  workspaceId: string,
  authTypeCode: unknown = '003',
): Record<string, unknown> => ({
  workspaceId,
  name: 'Workspace',
  memberAuth: { authTypeCode, memberId: 'member-1' },
});

beforeEach(() => {
  jest.clearAllMocks();
  clearWorkspaceRoleCache();
  getAuthHeaders.mockResolvedValue({
    Authorization: `Bearer ${tokenFor(WS)}`,
  });
});

describe('parseWorkspaceRole のプラン（PRJ-3-2704）', () => {
  const withPlan = (planType: unknown): Record<string, unknown> => ({
    ...item(WS, '001'),
    planType,
  });

  it.each([
    [{ planType: '02' }, true],
    [{ planType: '05' }, true],
    [{ planType: '01' }, true], // PRJ-3-3298: FREE にも開放
    [{ planType: '99' }, false],
    [{}, false],
    [null, false],
    ['02', false],
  ])('planType %o → designEditPlan %p', (planType, designEditPlan) => {
    expect(parseWorkspaceRole(listBody([withPlan(planType)]), WS)).toEqual({
      status: 'resolved',
      role: 'ADMIN',
      workspaceId: WS,
      designEditPlan,
    });
  });

  it('planType が無い（有効なプラン行が無い）ワークスペースは編集を使えない', () => {
    expect(parseWorkspaceRole(listBody([item(WS, '001')]), WS)).toMatchObject({
      status: 'resolved',
      designEditPlan: false,
    });
  });

  it('有効なプランの ADMIN だけが編集の capability を持つ', () => {
    const paid = capabilitiesFor({
      status: 'resolved',
      role: 'ADMIN',
      workspaceId: WS,
      designEditPlan: true,
    });
    expect(paid.has('workspace.design_edit.read')).toBe(true);
    expect(paid.has('workspace.design_edit.write')).toBe(true);
    const free = capabilitiesFor({
      status: 'resolved',
      role: 'ADMIN',
      workspaceId: WS,
      designEditPlan: false,
    });
    expect(free.has('workspace.design_edit.read')).toBe(false);
    expect(free.has('workspace.design_edit.write')).toBe(false);
    // designEditPlan の省略は編集を使えない（fail-closed）
    const omitted = capabilitiesFor({
      status: 'resolved',
      role: 'ADMIN',
      workspaceId: WS,
    });
    expect(omitted.has('workspace.design_edit.read')).toBe(false);
  });
});

describe('parseWorkspaceRole（契約の実行時検証）', () => {
  it('バインド先 1 件 → resolved', () => {
    expect(parseWorkspaceRole(listBody([item(WS, '002')]), WS)).toEqual({
      status: 'resolved',
      role: 'WRITE',
      workspaceId: WS,
      // 一覧に planType が無い（有効なプラン行なし）ので編集を使えない（PRJ-3-2704）
      designEditPlan: false,
    });
  });

  it('空配列 → forbidden（非所属 / 未承認 / 削除済みを区別しない）', () => {
    expect(parseWorkspaceRole(listBody([]), WS)).toEqual({
      status: 'forbidden',
      reason: 'workspace-not-in-list',
    });
  });

  it('別ワークスペースだけが返る → forbidden（他ワークスペースのロールを拾わない）', () => {
    const result = parseWorkspaceRole(listBody([item('ws-other', '001')]), WS);
    expect(result.status).toBe('forbidden');
  });

  it('複数件あってもバインド先だけを見る', () => {
    const result = parseWorkspaceRole(
      listBody([item('ws-other', '001'), item(WS, '003')]),
      WS,
    );
    expect(result).toEqual({
      status: 'resolved',
      role: 'READ',
      workspaceId: WS,
      // 一覧に planType が無い（有効なプラン行なし）ので編集を使えない（PRJ-3-2704）
      designEditPlan: false,
    });
  });

  it('同じ workspaceId が重複 → unavailable（どちらを採るか根拠が無い）', () => {
    const result = parseWorkspaceRole(
      listBody([item(WS, '001'), item(WS, '003')]),
      WS,
    );
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'contract:duplicate-workspace',
    });
  });

  it.each([
    [null, 'contract:body-not-object'],
    ['<!doctype html>', 'contract:body-not-object'],
    [{ items: [] }, 'contract:results-not-array'],
    [{ results: {} }, 'contract:results-not-array'],
  ])('契約外の body (%s) は unavailable', (body, reason) => {
    expect(parseWorkspaceRole(body, WS)).toEqual({
      status: 'unavailable',
      reason,
    });
  });

  it('memberAuth 欠損 → unavailable（権限不足と混同しない）', () => {
    const result = parseWorkspaceRole(
      listBody([{ workspaceId: WS, name: 'Workspace' }]),
      WS,
    );
    expect(result).toEqual({
      status: 'unavailable',
      reason: 'contract:memberAuth-missing',
    });
  });

  it('authTypeCode が文字列でない → unavailable', () => {
    expect(parseWorkspaceRole(listBody([item(WS, 3)]), WS)).toEqual({
      status: 'unavailable',
      reason: 'contract:authTypeCode-not-string',
    });
  });

  it('未知のロールコードは resolved + UNKNOWN（上流は正常、値だけが未知）', () => {
    expect(parseWorkspaceRole(listBody([item(WS, '009')]), WS)).toEqual({
      status: 'resolved',
      role: 'UNKNOWN',
      workspaceId: WS,
      // 一覧に planType が無い（有効なプラン行なし）ので編集を使えない（PRJ-3-2704）
      designEditPlan: false,
    });
  });
});

describe('capabilitiesFor（解決できなければ public のみ）', () => {
  it.each([
    [{ status: 'unauthenticated', reason: 'no-token' }],
    [{ status: 'forbidden', reason: 'upstream-403' }],
    [{ status: 'unavailable', reason: 'upstream-503' }],
    [{ status: 'resolved', role: 'UNKNOWN', workspaceId: WS }],
  ] as Array<[RoleResolution]>)('%o → public のみ', (resolution) => {
    expect([...capabilitiesFor(resolution)]).toEqual([...PUBLIC_CAPABILITIES]);
  });

  // 仕様変更 (PRJ-3-3505): ログイン済みの UNREAD は公開フォームを実行できる
  it('resolved + UNREAD は public と authenticated だけ', () => {
    expect([
      ...capabilitiesFor({
        status: 'resolved',
        role: 'UNREAD',
        workspaceId: WS,
      }),
    ]).toEqual(['public', 'authenticated']);
  });

  it('resolved + READ は workspace.read / workspace.generate を含む', () => {
    const capabilities = capabilitiesFor({
      status: 'resolved',
      role: 'READ',
      workspaceId: WS,
    });
    expect(capabilities.has('workspace.read')).toBe(true);
    expect(capabilities.has('workspace.generate')).toBe(true);
    expect(capabilities.has('workspace.write')).toBe(false);
  });
});

describe('HTTP モードは stdio のトークンストアへ落ちない', () => {
  // `tools/list` は Bearer 必須ではない。ここが無いと、未認証のリモート要求が
  // コンテナに保存された stdio 用トークンのロールを引き継いでしまう。
  it('per-request の Bearer が無ければ、トークンストアも上流も触らずに unauthenticated', async () => {
    expect(await resolveWorkspaceRole('http')).toEqual({
      status: 'unauthenticated',
      reason: 'no-bearer',
    });
    expect(getAuthHeaders).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('Bearer があれば通常どおり解決する', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, listBody([item(WS, '003')])));

    const result = await runWithHttpAuth({ accessToken: tokenFor(WS) }, () =>
      resolveWorkspaceRole('http'),
    );

    expect(result).toEqual({
      status: 'resolved',
      role: 'READ',
      workspaceId: WS,
      // 一覧に planType が無い（有効なプラン行なし）ので編集を使えない（PRJ-3-2704）
      designEditPlan: false,
    });
  });

  it('stdio モードでは従来どおりトークンストア経路を使う', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, listBody([item(WS, '001')])));

    await resolveWorkspaceRole('stdio');

    expect(getAuthHeaders).toHaveBeenCalled();
  });
});

describe('resolveWorkspaceRole（上流エラーの分類）', () => {
  it('正常系: /workspace/list を app-key + Bearer 付きで 1 回だけ引く', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, listBody([item(WS, '001')])));

    const result = await resolveWorkspaceRole('stdio');

    expect(result).toEqual({
      status: 'resolved',
      role: 'ADMIN',
      workspaceId: WS,
      // 一覧に planType が無い（有効なプラン行なし）ので編集を使えない（PRJ-3-2704）
      designEditPlan: false,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/workspace/list');
    const headers = new Headers(init.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${tokenFor(WS)}`);
    // reposts-api の VerifyVersion ガードは app-key 欠落を 412 で門前払いする。
    expect(headers.get('app-key')).toBeTruthy();
  });

  it('トークンが無い（AuthRequiredError）→ unauthenticated、上流は叩かない', async () => {
    getAuthHeaders.mockRejectedValue(new AuthRequiredError('トークン未保存'));

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'unauthenticated',
      reason: 'auth-required',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('Authorization ヘッダーが Bearer でない → unauthenticated', async () => {
    getAuthHeaders.mockResolvedValue({ Authorization: 'Basic xyz' });

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'unauthenticated',
      reason: 'no-token',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('workspace_id クレームが無いトークン → unauthenticated', async () => {
    getAuthHeaders.mockResolvedValue({
      Authorization: `Bearer ${tokenFor(undefined)}`,
    });

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'unauthenticated',
      reason: 'no-workspace-claim',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, 'unauthenticated', 'upstream-401'],
    [403, 'forbidden', 'upstream-403'],
    [429, 'unavailable', 'upstream-429'],
    [500, 'unavailable', 'upstream-500'],
    [503, 'unavailable', 'upstream-503'],
    [404, 'unavailable', 'upstream-404'],
    [412, 'unavailable', 'upstream-412'],
  ])('上流 %s → %s', async (status, expectedStatus, reason) => {
    mockFetch.mockResolvedValue(jsonResponse(status, { message: 'nope' }));

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: expectedStatus,
      reason,
    });
  });

  it('JSON として読めない応答 → unavailable（権限不足に潰さない）', async () => {
    mockFetch.mockResolvedValue(htmlResponse());

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'unavailable',
      reason: 'upstream-unreachable',
    });
  });

  it('通信断 / タイムアウト → unavailable', async () => {
    mockFetch.mockRejectedValue(new Error('The operation was aborted'));

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'unavailable',
      reason: 'upstream-unreachable',
    });
  });

  it('タイムアウトは 5 秒（応答を待たせすぎない）', () => {
    expect(WORKSPACE_ROLE_TIMEOUT_MS).toBe(5_000);
  });
});

describe('キャッシュ（ST-1 判断4: 5 分 / token 単位 / 単一フライト）', () => {
  // PRJ-3-2449: ST-1 判断4 を 60 秒から 5 分へ変更 (一次仕様「MCPサーバー 要件・仕様」も同時に更新)。
  it('TTL は 5 分', () => {
    expect(WORKSPACE_ROLE_CACHE_TTL_MS).toBe(300_000);
  });

  it('成功はキャッシュされ 2 回目は上流を叩かない', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, listBody([item(WS, '002')])));

    await resolveWorkspaceRole('stdio');
    const second = await resolveWorkspaceRole('stdio');

    expect(second).toEqual({
      status: 'resolved',
      role: 'WRITE',
      workspaceId: WS,
      // 一覧に planType が無い（有効なプラン行なし）ので編集を使えない（PRJ-3-2704）
      designEditPlan: false,
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('fresh の同時呼び出しは、走っている引き直しに合流して新しいロールを返す（PRJ-3-2449）', async () => {
    jest.useFakeTimers();
    try {
      const startedAt = Date.now();
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([item(WS, '003')])),
      );
      await resolveWorkspaceRole('stdio');

      jest.setSystemTime(startedAt + WORKSPACE_ROLE_FRESH_COOLDOWN_MS + 1);
      let release: (value: Response) => void = () => undefined;
      mockFetch.mockReturnValueOnce(
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
      );
      const both = Promise.all([
        resolveWorkspaceRole('stdio', { fresh: true }),
        resolveWorkspaceRole('stdio', { fresh: true }),
      ]);
      release(jsonResponse(200, listBody([item(WS, '002')])));
      const results = await both;

      expect(mockFetch).toHaveBeenCalledTimes(2);
      for (const result of results) {
        expect(result).toMatchObject({ status: 'resolved', role: 'WRITE' });
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it('同時呼び出しは 1 本の fetch に束ねる（単一フライト）', async () => {
    let release: (value: Response) => void = () => undefined;
    mockFetch.mockReturnValue(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );

    const inflight = Promise.all([
      resolveWorkspaceRole('stdio'),
      resolveWorkspaceRole('stdio'),
      resolveWorkspaceRole('stdio'),
    ]);
    release(jsonResponse(200, listBody([item(WS, '001')])));
    const results = await inflight;

    expect(mockFetch).toHaveBeenCalledTimes(1);
    for (const result of results) {
      expect(result).toEqual({
        status: 'resolved',
        role: 'ADMIN',
        workspaceId: WS,
        // 一覧に planType が無い（有効なプラン行なし）ので編集を使えない（PRJ-3-2704）
        designEditPlan: false,
      });
    }
  });

  it.each([
    [500, 'unavailable'],
    [401, 'unauthenticated'],
    [403, 'forbidden'],
  ])('失敗 (%s) は負キャッシュしない（復旧後に権限が戻る）', async (status) => {
    mockFetch.mockResolvedValueOnce(jsonResponse(status, { message: 'nope' }));
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, listBody([item(WS, '001')])),
    );

    await resolveWorkspaceRole('stdio');
    const second = await resolveWorkspaceRole('stdio');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(second).toEqual({
      status: 'resolved',
      role: 'ADMIN',
      workspaceId: WS,
      designEditPlan: false,
    });
  });

  it('TTL 経過後は引き直し、降格が反映される', async () => {
    jest.useFakeTimers();
    try {
      const startedAt = Date.now();
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([item(WS, '002')])),
      );
      expect(await resolveWorkspaceRole('stdio')).toMatchObject({
        role: 'WRITE',
      });

      // 定数ではなく固定の経過時間で確かめる: 旧 TTL (60 秒) を過ぎてもキャッシュを使い、
      // 5 分を過ぎたら引き直す。
      jest.setSystemTime(startedAt + 60_001);
      expect(await resolveWorkspaceRole('stdio')).toMatchObject({
        role: 'WRITE',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);

      jest.setSystemTime(startedAt + 300_001);
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([item(WS, '003')])),
      );
      expect(await resolveWorkspaceRole('stdio')).toMatchObject({
        role: 'READ',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fresh: true はクールダウン後ならキャッシュを読まずに引き直し、結果でキャッシュを更新する（PRJ-3-2449）', async () => {
    jest.useFakeTimers();
    try {
      const startedAt = Date.now();
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([item(WS, '003')])),
      );
      expect(await resolveWorkspaceRole('stdio')).toMatchObject({
        role: 'READ',
      });

      jest.setSystemTime(startedAt + WORKSPACE_ROLE_FRESH_COOLDOWN_MS + 1);
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([item(WS, '002')])),
      );
      expect(
        await resolveWorkspaceRole('stdio', { fresh: true }),
      ).toMatchObject({ role: 'WRITE' });

      // 以降の通常解決は更新後のキャッシュ (WRITE) を返し、上流を叩かない。
      expect(await resolveWorkspaceRole('stdio')).toMatchObject({
        role: 'WRITE',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fresh: true でもクールダウン内は上流を叩かない（権限外の呼び出しを繰り返されても上限がある）', async () => {
    jest.useFakeTimers();
    try {
      const startedAt = Date.now();
      mockFetch.mockResolvedValue(
        jsonResponse(200, listBody([item(WS, '003')])),
      );
      await resolveWorkspaceRole('stdio');
      for (let i = 0; i < 10; i += 1) {
        await resolveWorkspaceRole('stdio', { fresh: true });
      }
      expect(mockFetch).toHaveBeenCalledTimes(1);

      // クールダウンを過ぎると 1 回だけ引き直し、また次のクールダウンが始まる。
      jest.setSystemTime(startedAt + WORKSPACE_ROLE_FRESH_COOLDOWN_MS + 1);
      for (let i = 0; i < 10; i += 1) {
        await resolveWorkspaceRole('stdio', { fresh: true });
      }
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fresh の引き直しが失敗し続けても、上流への問い合わせはクールダウンごとに 1 回まで', async () => {
    jest.useFakeTimers();
    try {
      const startedAt = Date.now();
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([item(WS, '003')])),
      );
      await resolveWorkspaceRole('stdio');

      // クールダウン後は上流が 403 を返し続ける (除籍など)。失敗はキャッシュに書かれない。
      jest.setSystemTime(startedAt + WORKSPACE_ROLE_FRESH_COOLDOWN_MS + 1);
      mockFetch.mockResolvedValue(jsonResponse(403, { message: 'nope' }));
      for (let i = 0; i < 10; i += 1) {
        await resolveWorkspaceRole('stdio', { fresh: true });
      }
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('fresh の引き直しが失敗しても、既存の成功キャッシュを残し失敗を保存しない', async () => {
    jest.useFakeTimers();
    try {
      const startedAt = Date.now();
      mockFetch.mockResolvedValueOnce(
        jsonResponse(200, listBody([item(WS, '003')])),
      );
      expect(await resolveWorkspaceRole('stdio')).toMatchObject({
        role: 'READ',
      });

      jest.setSystemTime(startedAt + WORKSPACE_ROLE_FRESH_COOLDOWN_MS + 1);
      mockFetch.mockResolvedValueOnce(jsonResponse(503, {}));
      expect(
        await resolveWorkspaceRole('stdio', { fresh: true }),
      ).toMatchObject({ status: 'unavailable' });

      expect(await resolveWorkspaceRole('stdio')).toMatchObject({
        role: 'READ',
      });
      expect(mockFetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('クールダウンは 30 秒', () => {
    expect(WORKSPACE_ROLE_FRESH_COOLDOWN_MS).toBe(30_000);
  });

  it('トークンが変われば別エントリとして引き直す（ワークスペース切り替え）', async () => {
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, listBody([item(WS, '001')])),
    );
    expect(await resolveWorkspaceRole('stdio')).toMatchObject({
      workspaceId: WS,
    });

    getAuthHeaders.mockResolvedValue({
      Authorization: `Bearer ${tokenFor('ws-2')}`,
    });
    mockFetch.mockResolvedValueOnce(
      jsonResponse(200, listBody([item('ws-2', '003')])),
    );
    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'resolved',
      role: 'READ',
      workspaceId: 'ws-2',
      designEditPlan: false,
    });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('clearWorkspaceRoleCache で次回は引き直す（authenticate force=true 相当）', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, listBody([item(WS, '001')])));

    await resolveWorkspaceRole('stdio');
    clearWorkspaceRoleCache();
    await resolveWorkspaceRole('stdio');

    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe('resolveWorkspaceAuthorization', () => {
  it('解決結果と capability を一緒に返す', async () => {
    mockFetch.mockResolvedValue(jsonResponse(200, listBody([item(WS, '003')])));

    const { capabilities, resolution } =
      await resolveWorkspaceAuthorization('stdio');

    expect(resolution).toEqual({
      status: 'resolved',
      role: 'READ',
      workspaceId: WS,
      designEditPlan: false,
    });
    expect(capabilities.has('workspace.generate')).toBe(true);
    expect(capabilities.has('workspace.write')).toBe(false);
  });

  it('上流障害では public のみへ fail-closed する', async () => {
    mockFetch.mockResolvedValue(jsonResponse(503, {}));

    const { capabilities, resolution } =
      await resolveWorkspaceAuthorization('stdio');

    expect(resolution.status).toBe('unavailable');
    expect([...capabilities]).toEqual([...PUBLIC_CAPABILITIES]);
  });
});

/** `exp` クレームつきの JWT（署名は検証されない）。 */
const tokenWithExp = (workspaceId: string, exp: unknown): string => {
  const payload = Buffer.from(
    JSON.stringify({ workspace_id: workspaceId, exp }),
    'utf8',
  ).toString('base64url');
  return `header.${payload}.signature`;
};

describe('期限切れトークンでは上流へ問い合わせない（PRJ-3-3360）', () => {
  const nowSeconds = (): number => Math.floor(Date.now() / 1000);

  it('exp が過去 → unauthenticated (token-expired)、上流は叩かない', async () => {
    getAuthHeaders.mockResolvedValue({
      Authorization: `Bearer ${tokenWithExp(WS, nowSeconds() - 60)}`,
    });

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'unauthenticated',
      reason: 'token-expired',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('exp が未来 → 従来どおり上流に聞く', async () => {
    getAuthHeaders.mockResolvedValue({
      Authorization: `Bearer ${tokenWithExp(WS, nowSeconds() + 3600)}`,
    });
    mockFetch.mockResolvedValue(jsonResponse(200, listBody([item(WS, '001')])));

    expect((await resolveWorkspaceRole('stdio')).status).toBe('resolved');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('exp が数値でない → 期限が分からないので上流に判断させる', async () => {
    getAuthHeaders.mockResolvedValue({
      Authorization: `Bearer ${tokenWithExp(WS, 'soon')}`,
    });
    mockFetch.mockResolvedValue(jsonResponse(401, { message: 'jwt expired' }));

    expect(await resolveWorkspaceRole('stdio')).toEqual({
      status: 'unauthenticated',
      reason: 'upstream-401',
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('キャッシュ済みのトークンも、TTL 内に期限が来たらキャッシュを返さない', async () => {
    jest.useFakeTimers();
    try {
      const exp = nowSeconds() + 60;
      getAuthHeaders.mockResolvedValue({
        Authorization: `Bearer ${tokenWithExp(WS, exp)}`,
      });
      mockFetch.mockResolvedValue(
        jsonResponse(200, listBody([item(WS, '001')])),
      );

      expect((await resolveWorkspaceRole('stdio')).status).toBe('resolved');
      // TTL (5 分) より前、exp (60 秒後) + 余裕 (30 秒) より後。
      jest.setSystemTime(exp * 1000 + 31_000);

      expect(await resolveWorkspaceRole('stdio')).toEqual({
        status: 'unauthenticated',
        reason: 'token-expired',
      });
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('isExpiredAt', () => {
  // 余裕 (TOKEN_EXPIRY_LEEWAY_MS = 30 秒) を過ぎてから期限切れにする。
  it.each([
    [969, 1_000_000, true],
    [970, 1_000_000, true], // exp + 余裕 ちょうど
    [971, 1_000_000, false], // exp は過ぎたが余裕の内 → 上流に判断させる
    [1_000, 1_000_000, false],
    [undefined, 1_000_000, false],
    ['999', 1_000_000, false],
    [Number.NaN, 1_000_000, false],
    [Number.NEGATIVE_INFINITY, 1_000_000, false],
  ])('exp=%p now=%p → %p', (exp, now, expected) => {
    expect(isExpiredAt(exp, now)).toBe(expected);
  });
});

describe('isRejectedTokenResolution', () => {
  it.each<[RoleResolution, boolean]>([
    [{ status: 'unauthenticated', reason: 'token-expired' }, true],
    [{ status: 'unauthenticated', reason: 'upstream-401' }, true],
    // 上流が拒否したとは限らないものは、従来どおり公開ツールで応答する。
    [{ status: 'unauthenticated', reason: 'no-workspace-claim' }, false],
    [{ status: 'unauthenticated', reason: 'no-bearer' }, false],
    [{ status: 'unauthenticated', reason: 'auth-required' }, false],
    [{ status: 'forbidden', reason: 'upstream-403' }, false],
    [{ status: 'unavailable', reason: 'upstream-401' }, false],
    [{ status: 'resolved', role: 'READ', workspaceId: WS }, false],
  ])('%j → %p', (resolution, expected) => {
    expect(isRejectedTokenResolution(resolution)).toBe(expected);
  });
});
