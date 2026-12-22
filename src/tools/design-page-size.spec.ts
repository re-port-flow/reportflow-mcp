import { z } from 'zod';
import {
  applyDesignChangesInputSchema,
  handleApplyDesignChanges,
} from './apply-design-changes';
import {
  DESIGN_PROPOSAL_META_KEY,
  designBatchInputSchema,
} from './design-editor-common';
import {
  DESIGN_OPERATION_QUICK_REFERENCE,
  PAGE_SIZE_HINT,
  designOperationRejectionHint,
} from './design-operation-guide';
import { proposalBasePageSize, signProposal } from './design-proposal-token';
import {
  handlePreviewDesignChanges,
  previewDesignChangesInputSchema,
} from './preview-design-changes';

/** 用紙の大きさの変更案（PRJ-3-3379）。API は fetch をモックする */
jest.mock('../auth', () => ({
  AuthRequiredError: class AuthRequiredError extends Error {},
  getAuthWorkspaceId: () => Promise.resolve('ws-1'),
  requestWithAuth: (fn: (h: Record<string, string>) => unknown): unknown =>
    fn({ Authorization: 'Bearer test-token' }),
}));
jest.mock('../auth-context', () => ({
  getHttpAuthContext: () => ({ accessToken: 'access-token-1' }),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

const A4_PORTRAIT = { widthPt: 595, heightPt: 842 };
const A4_LANDSCAPE = { widthPt: 842, heightPt: 595 };
const LANDSCAPE_MM = { widthMm: 297, heightMm: 210 };
const EMPTY = { schemaVersion: 2 as const, operations: [] };
const batch = {
  schemaVersion: 2 as const,
  operations: [
    { kind: 'update_page', pageId: 'p2', patch: { image: 'dummy-key' } },
  ],
};

const response = (data: unknown) => ({
  ok: true,
  status: 200,
  statusText: 'OK',
  json: () => Promise.resolve(data),
  text: () => Promise.resolve(JSON.stringify(data)),
  headers: new Headers({ 'content-type': 'application/json' }),
});

const route = (handlers: Partial<Record<'preview' | 'apply', unknown>>) =>
  mockFetch.mockImplementation((url: string) => {
    const leaf = url.split('/').pop() as string;
    if (leaf === 'state') {
      return Promise.resolve(
        response({
          designId: 'd1',
          version: 3,
          revision: 'rev-1',
          pages: [{ id: 'p1' }, { id: 'p2' }],
          examples: [],
        }),
      );
    }
    return Promise.resolve(
      response(handlers[leaf as 'preview' | 'apply'] ?? {}),
    );
  });

const bodiesTo = (leaf: string): unknown[] =>
  (mockFetch.mock.calls as Array<[string, RequestInit]>)
    .filter(([url]) => url.endsWith(leaf))
    .map(([, init]) => JSON.parse(init.body as string));

const previewOk = (extra: Record<string, unknown> = {}) => ({
  outcome: 'success',
  proposed: true,
  version: 3,
  baseRevision: 'rev-1',
  touchedPageIds: [],
  createdRefs: [],
  pageCount: 2,
  pages: [],
  basePageSize: A4_PORTRAIT,
  ...extra,
});

beforeEach(() => jest.clearAllMocks());

describe('preview_design_changes の pageSize', () => {
  it('用紙だけの変更は batch を送らず、変更前後の大きさを返す', async () => {
    route({ preview: previewOk({ pageSize: A4_LANDSCAPE }) });
    const result = await handlePreviewDesignChanges({
      designId: 'd1',
      pageSize: LANDSCAPE_MM,
    });
    expect(result.isError).toBeUndefined();
    expect(bodiesTo('/preview')).toEqual([
      { pageSize: LANDSCAPE_MM, maxPages: 3 },
    ]);
    expect(result.structuredContent).toMatchObject({
      view: 'proposal',
      operationCount: 0,
      basePageSize: A4_PORTRAIT,
      pageSize: A4_LANDSCAPE,
      requestedPageSize: LANDSCAPE_MM,
    });
    expect(result._meta?.[DESIGN_PROPOSAL_META_KEY]).toEqual({
      batch: EMPTY,
      pageSize: LANDSCAPE_MM,
    });
    expect(result.content[0].text).toContain(
      '用紙の大きさを 297×210mm に変更（全ページ）',
    );
    expect(bodiesTo('/apply')).toHaveLength(0);
  });

  it('背景の変更と用紙の変更を 1 つの変更案にできる', async () => {
    route({ preview: previewOk({ pageSize: A4_LANDSCAPE }) });
    const result = await handlePreviewDesignChanges({
      designId: 'd1',
      batch,
      pageSize: LANDSCAPE_MM,
    });
    expect(bodiesTo('/preview')).toEqual([
      { batch, pageSize: LANDSCAPE_MM, maxPages: 3 },
    ]);
    expect(result.content[0].text).toContain('1 件の操作・用紙の大きさを');
  });

  // reposts-api の ValidationPipe は未知の項目を捨てるので、古い API は 200 で今の大きさを描く
  it.each([
    ['pageSize を返さない（古い API）', { basePageSize: undefined }],
    ['変更前の大きさのまま返す', { pageSize: A4_PORTRAIT }],
    [
      '適用前の大きさを返さない',
      { pageSize: A4_LANDSCAPE, basePageSize: undefined },
    ],
    ['数でない値を返す', { pageSize: { widthPt: 'x', heightPt: 595 } }],
  ])('API が %s ときは変更案にしない', async (_label, extra) => {
    route({ preview: previewOk(extra) });
    const result = await handlePreviewDesignChanges({
      designId: 'd1',
      pageSize: LANDSCAPE_MM,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).not.toHaveProperty('proposalToken');
    expect(result.content[0].text).toContain('変更は反映されていません');
  });

  it('A4 以外の寸法（小数の mm）も、pt の丸めの差なら同じ大きさとみなす', async () => {
    const size = { widthMm: 100.5, heightMm: 148 };
    route({
      preview: previewOk({ pageSize: { widthPt: 285, heightPt: 420 } }),
    });
    const result = await handlePreviewDesignChanges({
      designId: 'd1',
      pageSize: size,
    });
    expect(result.isError).toBeUndefined();
  });

  it('batch も pageSize も無ければ API を呼ばずにエラーにする', async () => {
    const result = await handlePreviewDesignChanges({ designId: 'd1' });
    expect(result.isError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('入力スキーマ: batch は省略でき、片方だけの大きさ・0 以下は受け付けない', () => {
    const schema = z.object(previewDesignChangesInputSchema);
    const ok = (pageSize: unknown) =>
      schema.safeParse({ designId: 'd1', pageSize }).success;
    expect(ok(LANDSCAPE_MM)).toBe(true);
    expect(ok({ widthMm: 297 })).toBe(false);
    expect(ok({ widthMm: 0, heightMm: 210 })).toBe(false);
    expect(ok(null)).toBe(false);
  });
});

describe('apply_design_changes の pageSize', () => {
  const claims = {
    workspaceId: 'ws-1',
    designId: 'd1',
    version: 3,
    baseRevision: 'rev-1',
  };
  const input = (
    over: Partial<Parameters<typeof handleApplyDesignChanges>[0]> = {},
  ) => ({
    designId: 'd1',
    version: 3,
    expectedRevision: 'rev-1',
    executionId: '3b241101-e2bb-4255-8caf-4136c566a962',
    batch: EMPTY,
    pageSize: LANDSCAPE_MM,
    proposalToken: signProposal({
      ...claims,
      batch: EMPTY,
      pageSize: LANDSCAPE_MM,
      basePageSize: A4_PORTRAIT,
    }) as string,
    ...over,
  });
  const applied = (extra: Record<string, unknown> = {}) => ({
    outcome: 'success',
    replayed: false,
    revision: 'rev-1',
    refs: {},
    touchedPageIds: [],
    ...extra,
  });

  it('プレビューしたときの大きさを expectedPageSize として送る（空の batch は送らない）', async () => {
    route({ apply: applied({ pageSize: A4_LANDSCAPE }) });
    const result = await handleApplyDesignChanges(input());
    expect(result.structuredContent).toMatchObject({
      view: 'applied',
      pageSize: A4_LANDSCAPE,
    });
    expect(bodiesTo('/apply')).toEqual([
      {
        version: 3,
        executionId: input().executionId,
        expectedRevision: 'rev-1',
        pageSize: LANDSCAPE_MM,
        expectedPageSize: A4_PORTRAIT,
      },
    ]);
  });

  it('用紙を変えない変更案でも、プレビューしたときの大きさを送る（用紙だけの変更で古くなったことを検出する）', async () => {
    route({ apply: applied() });
    await handleApplyDesignChanges(
      input({
        batch,
        pageSize: undefined,
        proposalToken: signProposal({
          ...claims,
          batch,
          basePageSize: A4_PORTRAIT,
        }) as string,
      }),
    );
    expect(bodiesTo('/apply')).toEqual([
      expect.objectContaining({ batch, expectedPageSize: A4_PORTRAIT }),
    ]);
  });

  it.each([
    [
      'プレビューと違う大きさ',
      { pageSize: { widthMm: 420, heightMm: 297 } },
    ],
    ['大きさを外した引数', { pageSize: undefined }],
    [
      '適用前の大きさを書き換えた署名',
      {
        proposalToken: input().proposalToken.replace('595x842', '842x595'),
      },
    ],
    [
      '適用前の大きさを消した署名',
      { proposalToken: input().proposalToken.replace(/^v2\.[^.]+/, 'v1') },
    ],
  ])('%s は API を呼ばずに拒否する', async (_label, over) => {
    const result = await handleApplyDesignChanges(input(over));
    expect(result.structuredContent).toMatchObject({
      outcome: 'proposal_mismatch',
    });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('プレビューの後に用紙の大きさが変わっていれば、反映していないと伝える', async () => {
    route({
      apply: {
        outcome: 'conflict',
        error: { code: 'page_size_mismatch', message: '' },
      },
    });
    const result = await handleApplyDesignChanges(input());
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('変更は反映されていません');
    expect(result.content[0].text).toContain('用紙の大きさが変更されました');
  });

  it('成功でも頼んだ大きさが返らなければ「反映しました」と出さない', async () => {
    route({ apply: applied() });
    const result = await handleApplyDesignChanges(input());
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ outcomeUnknown: true });
  });

  it('入力スキーマ: 用紙だけの変更（操作 0 件の batch）を受け付ける', () => {
    const schema = z.object(applyDesignChangesInputSchema);
    expect(schema.safeParse(input()).success).toBe(true);
  });
});

describe('proposalToken の形', () => {
  const claims = {
    workspaceId: 'ws-1',
    designId: 'd1',
    version: 3,
    baseRevision: 'rev-1',
    batch,
  };
  it('API が大きさを返さなければ以前と同じ v1、返せば v2 で大きさを運ぶ', () => {
    const v1 = signProposal(claims) as string;
    const v2 = signProposal({
      ...claims,
      basePageSize: A4_PORTRAIT,
    }) as string;
    expect(v1).toMatch(/^v1\.[\w-]{43}$/);
    expect(proposalBasePageSize(v1)).toBeUndefined();
    expect(v2).toMatch(/^v2\.595x842\.[\w-]{43}$/);
    expect(proposalBasePageSize(v2)).toEqual(A4_PORTRAIT);
  });
});

describe('用紙の大きさと背景の案内', () => {
  it('説明に、用紙・ページの背景・画像オブジェクトの区別がある', () => {
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain(PAGE_SIZE_HINT);
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain(
      '"kind": "update_page"',
    );
    expect(DESIGN_OPERATION_QUICK_REFERENCE).toContain('重ねて置く画像');
    expect(designBatchInputSchema.description).toContain('patch.image');
  });

  it.each([
    ['invalid_page_size', undefined],
    ['unknown_kind', { kind: 'set_page_size', widthMm: 297 }],
    ['unknown_kind', { kind: 'updatePageSize' }],
    ['invalid_field', { kind: 'update_page', patch: { width: 842 } }],
  ])('%s（%j）には pageSize の渡し方を返す', (code, op) => {
    expect(designOperationRejectionHint({ code }, op)).toContain(
      PAGE_SIZE_HINT,
    );
  });

  it.each([
    ['unknown_kind', { kind: 'remove_object' }],
    ['invalid_field', { kind: 'update_page', patch: { label: 1 } }],
    ['invalid_field', { kind: 'update_object', patch: { width: 'x' } }],
  ])('用紙と関係ない %s（%j）には付けない', (code, op) => {
    expect(designOperationRejectionHint({ code }, op)).not.toContain(
      PAGE_SIZE_HINT,
    );
  });
});
