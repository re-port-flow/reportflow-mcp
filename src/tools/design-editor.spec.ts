import zlib from 'node:zlib';
import jpeg from 'jpeg-js';
import { z } from 'zod';
import {
  handleOpenDesignEditor,
  OPEN_PREVIEW_TIMEOUT_MS,
} from './open-design-editor';
import {
  handlePreviewDesignChanges,
  previewDesignChangesInputSchema,
} from './preview-design-changes';
import {
  applyDesignChangesInputSchema,
  handleApplyDesignChanges,
} from './apply-design-changes';
import {
  DESIGN_PREVIEW_META_KEY,
  MODEL_PREVIEW_MAX_BASE64_CHARS,
  MODEL_PREVIEW_MAX_PAGES,
  previewImageBlocks,
  previewImageNote,
  DESIGN_PROPOSAL_META_KEY,
  MAX_OBJECT_DEPTH,
  MAX_OBJECTS_PER_PAGE,
  MAX_PAGES,
  MAX_PARAMETERS,
  MAX_PARAMETER_CHILDREN,
  MAX_PARAMETER_DEPTH,
  MAX_PARAMETER_REFS_PER_OBJECT,
  MAX_SCAN_DEPTH,
  MAX_ID_CHARS,
  MAX_TEXT_CHARS,
  MAX_TOTAL_OBJECTS,
  designBatchInputSchema,
  summarizeDesignState,
  withErrorView,
  CLAUDE_EDITOR_RESULT_OPTIONS,
} from './design-editor-common';
import { canonicalJson, signProposal } from './design-proposal-token';
import { SHARE_WINDOW_MS, applyDesignOps } from '../design-ops-client';
import {
  createInvocationUpstream,
  runWithInvocationUpstream,
} from '../telemetry/upstream';
import {
  CLAUDE_RESULT_MAX_BYTES,
  RESULT_MAX_BYTES,
  WIDGET_PREVIEW_MAX_BASE64_CHARS,
  previewImageBudget,
  previewImageBudgetWithin,
  previewImageBudgets,
} from './preview-image';

/**
 * ChatGPT 内のデザイン編集 3 ツール（PRJ-3-2679）。API（reposts-api の agent-ops）は fetch を
 * モックする。認可の境界（ロール・scope）は API と server.ts の capability 表が持つので、
 * ここではツールが「どこへ・何を送り・どう伝えるか」を固定する。
 */
/** 上流へ送る Authorization（利用者ごとに違う）。同時呼び出しのまとめ方の確認で差し替える */
let mockBearer = 'Bearer test-token';
jest.mock('../auth', () => {
  class AuthRequiredError extends Error {
    readonly mode: 'stdio' | 'http';
    readonly retryAttempted: boolean;
    constructor(
      message = '再認証が必要です。',
      mode: 'stdio' | 'http' = 'http',
      retryAttempted = false,
    ) {
      super(message);
      this.name = 'AuthRequiredError';
      this.mode = mode;
      this.retryAttempted = retryAttempted;
    }
  }
  return {
    AuthRequiredError,
    getAuthWorkspaceId: jest.fn(),
    requestWithAuth: jest.fn(
      (fn: (h: Record<string, string>) => unknown): unknown =>
        fn({ Authorization: mockBearer }),
    ),
  };
});

/**
 * HTTP リクエストの Bearer（AsyncLocalStorage）。proposalToken の鍵はここから導くので、
 * テストごとに差し替えられるようにする。undefined は stdio などトークンの無い経路
 */
let mockAccessToken: string | undefined = 'access-token-1';
jest.mock('../auth-context', () => ({
  getHttpAuthContext: () =>
    mockAccessToken === undefined
      ? undefined
      : { accessToken: mockAccessToken },
}));

// eslint-disable-next-line @typescript-eslint/no-require-imports
const authMock = require('../auth') as {
  AuthRequiredError: new (
    message?: string,
    mode?: 'stdio' | 'http',
    retryAttempted?: boolean,
  ) => Error;
  getAuthWorkspaceId: jest.Mock;
  requestWithAuth: jest.Mock;
};

const mockFetch = jest.fn();
global.fetch = mockFetch;

const WS = 'ws-jwt-1';
const DESIGN = 'design-1';
const EXECUTION = '3b241101-e2bb-4255-8caf-4136c566a962';
const PNG = 'iVBORw0KGgo=';
const SECRET_PARAMETER_VALUE = '株式会社サンプル';

const stateFixture = {
  designId: DESIGN,
  version: 3,
  revision: 'rev-1',
  pageSize: { widthPt: 595, heightPt: 842 },
  pages: [
    {
      id: 'p1',
      label: '1ページ',
      objectSchemes: [
        { id: 'o1', objectType: 'text', label: '件名', text: '請求書', x: 10 },
        { id: 'o2', objectType: 'image', imgId: 'ws/img.png' },
      ],
    },
  ],
  examples: [
    {
      id: 'e1',
      key: 'customer',
      type: 'string',
      label: '宛名',
      value: SECRET_PARAMETER_VALUE,
    },
  ],
};

const batch = {
  schemaVersion: 2 as const,
  operations: [
    {
      kind: 'update_object',
      pageId: 'p1',
      objectId: 'o1',
      patch: { text: '御請求書' },
    },
  ],
};

const response = (data: unknown, status = 200) => ({
  ok: status < 400,
  status,
  statusText: status < 400 ? 'OK' : 'Error',
  json: () => Promise.resolve(data),
  text: () => Promise.resolve(JSON.stringify(data)),
  headers: new Headers({ 'content-type': 'application/json' }),
});

/** URL の末尾（state / preview / apply）で応答を振り分ける */
const route = (
  handlers: Partial<Record<'state' | 'preview' | 'apply', () => unknown>>,
) =>
  mockFetch.mockImplementation((url: string) => {
    const leaf = url.split('/').pop() as 'state' | 'preview' | 'apply';
    const handler = handlers[leaf];
    if (!handler) return Promise.reject(new Error(`unexpected ${url}`));
    return Promise.resolve(handler());
  });

const callsTo = (leaf: string) =>
  mockFetch.mock.calls.filter(([url]) => (url as string).endsWith(leaf)) as [
    string,
    RequestInit,
  ][];

beforeEach(() => {
  jest.clearAllMocks();
  mockAccessToken = 'access-token-1';
  mockBearer = 'Bearer test-token';
  authMock.getAuthWorkspaceId.mockResolvedValue(WS);
});

describe('open_design_editor', () => {
  it('state を要約してモデルへ、プレビュー画像はウィジェット用の _meta へ返す', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: PNG }],
        }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      view: 'current',
      designId: DESIGN,
      version: 3,
      revision: 'rev-1',
      previewAvailable: true,
      pages: [
        {
          id: 'p1',
          objects: [
            { id: 'o1', objectType: 'text', label: '件名', text: '請求書' },
            { id: 'o2', objectType: 'image' },
          ],
        },
      ],
      parameters: [
        { id: 'e1', key: 'customer', type: 'string', label: '宛名' },
      ],
    });
    expect(String(result.structuredContent?.['editorUrl'])).toContain(
      `/${WS}/templates/${DESIGN}/3`,
    );
    expect(result._meta).toEqual({
      // 仕様変更 (PRJ-3-3211): 画像の形式を mimeType で渡す（読めない PNG は作り直さず image/png）
      [DESIGN_PREVIEW_META_KEY]: {
        pages: [{ page: 1, pngBase64: PNG, mimeType: 'image/png' }],
      },
    });
    // 画像（大きい）はモデル向けの structuredContent / text に入れない
    expect(JSON.stringify(result.structuredContent)).not.toContain(PNG);
    expect(result.content[0].text).not.toContain(PNG);
    // パラメータの値（サンプルデータ）はモデルへ渡さない
    expect(JSON.stringify(result)).not.toContain(SECRET_PARAMETER_VALUE);

    const [[stateUrl, stateInit]] = callsTo('/state');
    expect(stateUrl).toContain(`/${WS}/design/${DESIGN}/agent-ops/state`);
    const headers = stateInit.headers as Record<string, string>;
    expect(headers['Authorization']).toBe('Bearer test-token');
    expect(headers['app-key']).toBeTruthy();
    const [[, previewInit]] = callsTo('/preview');
    expect(JSON.parse(previewInit.body as string)).toEqual({ maxPages: 1 });
  });

  it('プレビュー（描画）が失敗しても state があれば開く（画像なしと伝える）', async () => {
    route({
      state: () => response(stateFixture),
      preview: () => response({ message: 'render failed' }, 502),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ previewAvailable: false });
    expect(result._meta).toBeUndefined();
    expect(result.content[0].text).toContain(
      'プレビュー画像は取得できませんでした',
    );
  });

  it.each([
    [403, '権限がありません'],
    [404, '見つかりませんでした'],
  ])('state が %i ならエラーで返す', async (status, expected) => {
    route({
      state: () => response({ message: 'x' }, status),
      preview: () => response({ message: 'x' }, status),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(expected);
  });

  it('契約外の state（version / revision 欠落）はエラーにする', async () => {
    route({
      state: () => response({ pages: [] }),
      preview: () => response({ outcome: 'success', pages: [] }),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('契約外');
  });

  it('トークンにワークスペースが無ければ API を呼ばない', async () => {
    authMock.getAuthWorkspaceId.mockResolvedValueOnce(undefined);
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.isError).toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  // ウィジェットはホストから structuredContent しか受け取れない。失敗の理由を
  // そこにも載せないと「読み込めませんでした」だけになる（reportflow-mcp#208 の指摘の横展開）
  it('失敗は structuredContent にも view=error と理由を載せる', async () => {
    route({
      state: () => response({ message: 'x' }, 404),
      preview: () => response({ message: 'x' }, 404),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ view: 'error' });
    expect(String(result.structuredContent?.['message'])).toContain(
      '見つかりませんでした',
    );
  });

  it('未認証（AuthRequiredError）は再認証の案内を返し API を呼ばない', async () => {
    authMock.getAuthWorkspaceId.mockRejectedValueOnce(
      new authMock.AuthRequiredError('接続をやり直してください。'),
    );
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('接続をやり直してください。');
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

describe('preview_design_changes', () => {
  it('batch を送り、適用前の baseRevision と、ウィジェット用の画像・batch を返す（反映はしない）', async () => {
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          touchedPageIds: ['p1'],
          createdRefs: ['$p2'],
          pageCount: 1,
          pages: [{ page: 1, pngBase64: PNG }],
        }),
    });

    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      view: 'proposal',
      version: 3,
      baseRevision: 'rev-1',
      touchedPageIds: ['p1'],
      createdRefs: ['$p2'],
      operationCount: 1,
      applied: false,
    });
    expect(result.content[0].text).toContain('まだ反映されていません');
    // 適用に要る署名。プレビューした designId・version・baseRevision・batch に対するもの
    expect(result.structuredContent?.['proposalToken']).toBe(
      signProposal({
        workspaceId: WS,
        designId: DESIGN,
        version: 3,
        baseRevision: 'rev-1',
        batch,
      }),
    );
    expect(result._meta).toEqual({
      // 仕様変更 (PRJ-3-3211): 画像の形式を mimeType で渡す（読めない PNG は作り直さず image/png）
      [DESIGN_PREVIEW_META_KEY]: {
        pages: [{ page: 1, pngBase64: PNG, mimeType: 'image/png' }],
      },
      [DESIGN_PROPOSAL_META_KEY]: { batch },
    });
    expect(callsTo('/apply')).toHaveLength(0);
    const [[url, init]] = callsTo('/preview');
    expect(url).toContain(`/${WS}/design/${DESIGN}/agent-ops/preview`);
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ batch, maxPages: 3 });
  });

  // 以前は先頭 3 ページを描き、予算に収まる 1 ページ目しか載らず、2 ページ目以降の変更が
  // 画面にもモデルにも見えなかった（PRJ-3-3211。2026-12-08 本番で確認）
  describe('変更するページの画像を先に載せる', () => {
    const fivePages = {
      ...stateFixture,
      pages: ['p1', 'p2', 'p3', 'p4', 'p5'].map((id) => ({
        id,
        label: id,
        objectSchemes: [],
      })),
    };
    const page3Batch = {
      schemaVersion: 2 as const,
      operations: [
        { kind: 'update_object', pageId: 'p3', objectId: 'o', patch: { x: 1 } },
      ],
    };
    const rendered = (pageCount: number, numbers: number[]) =>
      response({
        outcome: 'success',
        proposed: true,
        version: 3,
        baseRevision: 'rev-1',
        touchedPageIds: ['p3'],
        pageCount,
        pages: numbers.map((page) => ({ page, pngBase64: PNG })),
      });
    const metaPages = (result: { _meta?: Record<string, unknown> }) =>
      (
        result._meta?.[DESIGN_PREVIEW_META_KEY] as {
          pages: Array<{ page: number }>;
        }
      ).pages.map((p) => p.page);

    it('3 ページ目の変更は 3 ページ目まで描画し、3 ページ目を先に載せる', async () => {
      route({
        state: () => response(fivePages),
        preview: () => rendered(5, [1, 2, 3]),
      });

      const result = await handlePreviewDesignChanges({
        designId: DESIGN,
        batch: page3Batch,
      });

      expect(result.isError).toBeUndefined();
      const [[, init]] = callsTo('/preview');
      expect(JSON.parse(init.body as string)).toEqual({
        batch: page3Batch,
        maxPages: 3,
      });
      expect(metaPages(result)).toEqual([3, 1, 2]);
      expect(result.content[0].text).not.toContain('載せられませんでした');
      // 全部画面に載ったときはウィジェット向けの案内も付けない
      expect(result.structuredContent).not.toHaveProperty('pagesNote');
    });

    it('5 ページ目の変更は 5 ページ目まで描画する（以前は描画されなかった）', async () => {
      route({
        state: () => response(fivePages),
        preview: () => rendered(5, [1, 2, 3, 4, 5]),
      });
      const batch5 = {
        schemaVersion: 2 as const,
        operations: [{ ...page3Batch.operations[0], pageId: 'p5' }],
      };

      const result = await handlePreviewDesignChanges({
        designId: DESIGN,
        batch: batch5,
      });

      const [[, init]] = callsTo('/preview');
      expect(JSON.parse(init.body as string).maxPages).toBe(5);
      expect(metaPages(result)).toEqual([5, 1, 2, 3, 4]);
    });

    it('1 ページ目だけの変更でも既定の 3 ページまで描画する（あふれた先も確かめる）', async () => {
      route({
        state: () => response(stateFixture),
        preview: () => rendered(1, [1]),
      });
      await handlePreviewDesignChanges({ designId: DESIGN, batch });
      const [[, init]] = callsTo('/preview');
      expect(JSON.parse(init.body as string).maxPages).toBe(3);
    });

    it('描画結果のページ数が適用前と違えば、番号が対応しないので先頭から載せる', async () => {
      route({
        state: () => response(fivePages),
        preview: () => rendered(6, [1, 2, 3]),
      });
      const result = await handlePreviewDesignChanges({
        designId: DESIGN,
        batch: page3Batch,
      });
      expect(metaPages(result)).toEqual([1, 2, 3]);
      // ウィジェットの「変更をプレビュー」は本文を使わないので、画面向けの案内も渡す
      expect(String(result.structuredContent?.['pagesNote'])).toContain(
        '変更前の 3 ページ目',
      );
    });

    it('変更ページが添付の上限（3 件）を超えたら、画面にだけ出たページを画面で確かめるよう伝える', async () => {
      route({
        state: () => response(fivePages),
        preview: () => rendered(5, [1, 2, 3, 4, 5]),
      });
      const batch4 = {
        schemaVersion: 2 as const,
        operations: ['p1', 'p2', 'p3', 'p4'].map((pageId) => ({
          ...page3Batch.operations[0],
          pageId,
        })),
      };
      const result = await handlePreviewDesignChanges({
        designId: DESIGN,
        batch: batch4,
      });
      expect(result.content.slice(1)).toHaveLength(3);
      expect(metaPages(result).slice(0, 4)).toEqual([1, 2, 3, 4]);
      expect(result.content[0].text).toContain(
        '4 ページ目の画像は画面には表示していますが、あなたには添付していません',
      );
    });

    it('state を読んだ後に別の編集が入った（revision が違う）なら、番号が対応しないので先頭から載せる', async () => {
      route({
        state: () => response({ ...fivePages, revision: 'rev-0' }),
        preview: () => rendered(5, [1, 2, 3]),
      });
      const result = await handlePreviewDesignChanges({
        designId: DESIGN,
        batch: page3Batch,
      });
      expect(metaPages(result)).toEqual([1, 2, 3]);
      expect(result.content[0].text).not.toContain('載せられませんでした');
      expect(result.content[0].text).toContain('適用前の 3 ページ目');
      // ページ数は変わっていないので、理由を「ページ数が変わった」と言い切らない
      expect(result.content[0].text).not.toContain('ページ数が変わった');
      expect(String(result.structuredContent?.['pagesNote'])).not.toContain(
        'ページ数が変わった',
      );
    });

    it('state を読めなくても、先頭 3 ページで変更案は作る', async () => {
      route({
        state: () => response({ message: 'x' }, 500),
        preview: () => rendered(5, [1, 2, 3]),
      });
      const result = await handlePreviewDesignChanges({
        designId: DESIGN,
        batch: page3Batch,
      });
      expect(result.isError).toBeUndefined();
      const [[, init]] = callsTo('/preview');
      expect(JSON.parse(init.body as string).maxPages).toBe(3);
      expect(metaPages(result)).toEqual([1, 2, 3]);
    });
  });

  it('HTTP の Bearer が無い経路では、適用できる変更案を作れないのでエラーにする', async () => {
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [],
        }),
    });
    mockAccessToken = undefined;
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ view: 'error' });
    expect(result.structuredContent).not.toHaveProperty('proposalToken');
  });

  it('API が検証で落とした変更案は、どの操作かを添えてエラーで返す', async () => {
    route({
      preview: () =>
        response({
          outcome: 'validation_failed',
          error: {
            code: 'not_found',
            message: 'o9 がありません',
            operationIndex: 0,
          },
        }),
    });
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('operations[0]');
    expect(result.content[0].text).toContain('not_found');
    expect(result.content[0].text).toContain('反映されていません');
    // ウィジェットが理由を表示できるよう structuredContent にも載せる
    expect(result.structuredContent).toMatchObject({
      view: 'rejected',
      designId: DESIGN,
      error: { code: 'not_found', operationIndex: 0 },
    });
    // 直し方が無い拒否には howToFix を付けない
    expect(result.structuredContent).not.toHaveProperty('howToFix');
  });

  // PRJ-3-3211: ChatGPT は structuredContent をモデルへ渡す。kind を推測で外し続けたので、
  // 拒否した操作に合わせた直し方を structuredContent と本文の両方に載せる
  it('未知の kind で拒否されたら、正しい kind と操作の形を直し方として返す', async () => {
    route({
      preview: () =>
        response({
          outcome: 'validation_failed',
          error: {
            code: 'unknown_kind',
            message: '未知の操作 kind です: remove_object',
            operationIndex: 0,
          },
        }),
    });
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch: {
        schemaVersion: 2,
        operations: [{ kind: 'remove_object', pageId: 'p1', objectId: 'o1' }],
      },
    });
    const howToFix = (result.structuredContent as { howToFix?: string })
      .howToFix;
    expect(howToFix).toContain('"kind": "delete_object"');
    expect(howToFix).toContain('update_object');
    expect(result.content[0].text).toContain(`直し方: ${howToFix}`);
  });

  it('壊れた base64 の画像はウィジェットへ渡さない', async () => {
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: '"><script>' }],
        }),
    });
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result._meta?.[DESIGN_PREVIEW_META_KEY]).toBeUndefined();
  });

  it.each([
    ['operations が空', { schemaVersion: 2, operations: [] }],
    // 旧版 1 は受け付けない（core の AGENT_OPERATION_SCHEMA_VERSION を 2 に上げた。PRJ-3-2772）
    [
      'schemaVersion 違い（旧版 1）',
      { schemaVersion: 1, operations: [{ kind: 'x' }] },
    ],
    [
      'operations が 51 件',
      { schemaVersion: 2, operations: Array(51).fill({ kind: 'x' }) },
    ],
  ])('入力スキーマ: %s は受け付けない', (_label, invalid) => {
    const schema = z.object(previewDesignChangesInputSchema);
    expect(schema.safeParse({ designId: DESIGN, batch: invalid }).success).toBe(
      false,
    );
  });
});

/**
 * テスト用の PNG（RGBA・フィルタなし）を zlib で直接組み立てる。pngjs の sync.write は
 * jest の中だと A4 1 枚に 70 秒以上かかった（2026-12-07 の手元の計測）ため使わない。
 */
const encodeTestPng = (width: number, height: number, rgba: Buffer): Buffer => {
  const chunk = (type: string, data: Buffer): Buffer => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'ascii');
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(
      zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0,
      0,
    );
    return Buffer.concat([head, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // ビット深度
  ihdr[9] = 6; // RGBA
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

// PRJ-3-3211: 200DPI の PNG（帳票の背景画像があると base64 で約 1MB）を content と _meta の
// 両方に載せた結果は ChatGPT の上限（約 1MiB）を超え、結果ごと {truncated:true} に置き換えられた。
// ウィジェットに view も画像も変更案も届かず、「適用」が出なかった（2026-12-06 本番）
describe('結果を ChatGPT の上限より小さくする（PRJ-3-3211）', () => {
  /** 白地に弱いノイズを乗せた A4 200DPI の PNG（圧縮が効かず base64 で 1MB を超える） */
  const bigPng = (): string => {
    const width = 1654;
    const height = 2339;
    const rgba = Buffer.alloc(width * height * 4);
    let seed = 1;
    for (let i = 0; i < rgba.length; i += 4) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      const v = 247 + (seed % 9);
      rgba[i] = v;
      rgba[i + 1] = v;
      rgba[i + 2] = v;
      rgba[i + 3] = 255;
    }
    return encodeTestPng(width, height, rgba).toString('base64');
  };
  const big = bigPng();
  /** ChatGPT が捨てた結果の original_bytes は 1,048,532。十分下に置く */
  const RESULT_LIMIT = 700_000;
  // A4 200DPI の PNG を純 JS で読み直すので 1 ページ 1 秒ほどかかる（3 ページで既定の 5 秒を超える）
  jest.setTimeout(30_000);

  it('前提: 元の PNG は base64 で 1MB を超える', () => {
    expect(big.length).toBeGreaterThan(1_000_000);
  });

  it('open_design_editor: 画像を JPEG にして、結果全体を上限より小さくする', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: big }],
        }),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(JSON.stringify(result).length).toBeLessThan(RESULT_LIMIT);
    expect(result.structuredContent?.['previewAvailable']).toBe(true);
    const pages = (
      result._meta?.[DESIGN_PREVIEW_META_KEY] as { pages: unknown[] }
    ).pages;
    expect(pages).toEqual([
      { page: 1, pngBase64: expect.any(String), mimeType: 'image/jpeg' },
    ]);
    // content[1] はモデル向けの ID 要約（PRJ-3-3538）。画像はその後ろ
    expect(result.content[2]).toEqual({
      type: 'image',
      data: expect.any(String),
      mimeType: 'image/jpeg',
    });
  });

  it('preview_design_changes: 3 ページでも結果全体を上限より小さくし、変更案（適用に要る batch）は必ず届ける', async () => {
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          touchedPageIds: ['p1'],
          createdRefs: [],
          pageCount: 3,
          pages: [1, 2, 3].map((page) => ({ page, pngBase64: big })),
        }),
    });
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(JSON.stringify(result).length).toBeLessThan(RESULT_LIMIT);
    expect(result.structuredContent).toMatchObject({ view: 'proposal' });
    expect(result.structuredContent?.['proposalToken']).toEqual(
      expect.any(String),
    );
    expect(result._meta?.[DESIGN_PROPOSAL_META_KEY]).toEqual({ batch });
    const pages = (
      result._meta?.[DESIGN_PREVIEW_META_KEY] as { pages: unknown[] }
    ).pages;
    expect(pages.length).toBeGreaterThanOrEqual(1);
  });

  // セルフレビューの指摘: structuredContent（オブジェクトの要約）は _meta['reportflow/view'] にも
  // 重ねて載るので、オブジェクトの多いテンプレートでは画像の予算を減らさないと上限を超えうる
  it('オブジェクトの多いテンプレートでも、ラッパーを通した最終の結果を RESULT_MAX_BYTES 未満にする', async () => {
    const perPage = Math.ceil(MAX_TOTAL_OBJECTS / 3);
    const manyObjects = {
      ...stateFixture,
      pages: [1, 2, 3].map((n) => ({
        id: `p${n}`,
        label: `${n}ページ`,
        objectSchemes: Array.from({ length: perPage }, (_, i) => ({
          id: `o${n}-${i}`,
          objectType: 'text',
          label: `項目${i}`,
          text: '帳'.repeat(MAX_TEXT_CHARS),
          x: i,
        })),
      })),
    };
    // PNG として読めない画像は作り直されず、そのままの大きさで予算に当たる
    const unreadable = 'A'.repeat(300_000);
    route({
      state: () => response(manyObjects),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: unreadable }],
        }),
    });
    const result = await withErrorView(handleOpenDesignEditor)({
      designId: DESIGN,
    });
    const bytes = Buffer.byteLength(JSON.stringify(result));
    expect(bytes).toBeLessThan(RESULT_MAX_BYTES);
    // 前提: 要約だけで画像を載せる余地が減っている（画像は載らない）
    expect(result._meta?.[DESIGN_PREVIEW_META_KEY]).toBeUndefined();
    // 本文と ID 要約（PRJ-3-3538）の 2 つだけで、画像は付かない
    expect(result.content.map((part) => part.type)).toEqual(['text', 'text']);
    expect(result.content[0].text).toContain('大きすぎるため');
  });

  it('preview_design_changes: 大きな batch でも、ラッパーを通した最終の結果を RESULT_MAX_BYTES 未満にし、batch は届ける', async () => {
    const bigBatch = {
      schemaVersion: 2,
      operations: Array.from({ length: 600 }, (_, i) => ({
        kind: 'update_object',
        pageId: 'p1',
        objectId: `o${i}`,
        patch: { text: '帳'.repeat(MAX_TEXT_CHARS) },
      })),
    } as unknown as typeof batch;
    const unreadable = 'A'.repeat(300_000);
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          touchedPageIds: ['p1'],
          createdRefs: [],
          pageCount: 1,
          pages: [{ page: 1, pngBase64: unreadable }],
        }),
    });
    const result = await withErrorView(handlePreviewDesignChanges)({
      designId: DESIGN,
      batch: bigBatch,
    });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
      RESULT_MAX_BYTES,
    );
    expect(result._meta?.[DESIGN_PROPOSAL_META_KEY]).toEqual({
      batch: bigBatch,
    });
    // 前提: batch の分だけ画像の予算が減り、画像は載らない
    expect(result._meta?.[DESIGN_PREVIEW_META_KEY]).toBeUndefined();
  });
});

// PRJ-3-3452: Claude（claude.ai / Desktop）は結果がおよそ 15 万字を超えると UI（編集画面と
// 「適用」ボタン）を描画しない。Claude からの接続では結果全体を CLAUDE_RESULT_MAX_BYTES に抑える
describe('Claude が UI を描画できる大きさに抑える（PRJ-3-3452）', () => {
  /** Claude が UI を描画しなくなる結果の文字数（Claude の MCP Apps troubleshooting） */
  const CLAUDE_UI_MAX_CHARS = 150_000;
  // PNG として読めない画像は作り直されず、そのままの大きさで予算に当たる
  const unreadable = 'A'.repeat(300_000);
  const claude = CLAUDE_EDITOR_RESULT_OPTIONS;
  /** 罫線と文字の多い A4 200DPI の帳票（既定の作り直し方では base64 で約 24 万字の JPEG になる） */
  const formPng = (): string => {
    const width = 1654;
    const height = 2339;
    const rgba = Buffer.alloc(width * height * 4, 255);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        let v = 255;
        if (y % 60 < 2 && x > 100 && x < 1550) v = 0;
        if (y % 60 > 20 && y % 60 < 40 && x % 30 < 18 && x > 120 && x < 900)
          v = 40;
        rgba[i] = v;
        rgba[i + 1] = v;
        rgba[i + 2] = v;
      }
    }
    return encodeTestPng(width, height, rgba).toString('base64');
  };
  // A4 200DPI の PNG を純 JS で読み直すので 1 ページ数秒かかる
  jest.setTimeout(60_000);

  it('前提: バイトで抑えれば文字数でも 15 万を下回る（上限そのものが 15 万字未満）', () => {
    expect(CLAUDE_RESULT_MAX_BYTES).toBeLessThan(CLAUDE_UI_MAX_CHARS);
  });

  it('上限を渡さない予算は従来（ChatGPT に合わせた RESULT_MAX_BYTES）と同じ', () => {
    const part = { a: 'x'.repeat(10_000) };
    expect(previewImageBudgetWithin(RESULT_MAX_BYTES, part)).toBe(
      previewImageBudget(part),
    );
    expect(
      previewImageBudgetWithin(CLAUDE_RESULT_MAX_BYTES, part),
    ).toBeLessThan(previewImageBudget(part));
  });

  it('モデルに画像を付けないときは、2 つ分の予算を画面に回す（上限は WIDGET_PREVIEW_MAX_BASE64_CHARS）', () => {
    const part = { a: 'x'.repeat(10_000) };
    const perSide = previewImageBudgetWithin(CLAUDE_RESULT_MAX_BYTES, part);
    expect(previewImageBudgets(claude, part)).toEqual({
      widget: perSide * 2,
      model: 0,
    });
    expect(previewImageBudgets({}, part)).toEqual({
      widget: previewImageBudget(part),
      model: previewImageBudget(part),
    });
    expect(
      previewImageBudgets({ modelPreviewImages: false }, part).widget,
    ).toBe(WIDGET_PREVIEW_MAX_BASE64_CHARS);
  });

  it('open_design_editor: 大きな画像でも結果全体を 15 万字未満にし、ID 要約は残す', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: unreadable }],
        }),
    });
    const result = await withErrorView((input: { designId: string }) =>
      handleOpenDesignEditor(input, claude),
    )({ designId: DESIGN });
    expect(JSON.stringify(result).length).toBeLessThan(CLAUDE_UI_MAX_CHARS);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
      CLAUDE_RESULT_MAX_BYTES,
    );
    expect(result.isError).not.toBe(true);
    // ID 要約（PRJ-3-3538）は残る。画像は上限に収まらないので付かない
    expect(result.content.map((part) => part.type)).toEqual(['text', 'text']);
    const summary = result.content[1];
    expect(summary.type).toBe('text');
    expect(
      JSON.parse(summary.type === 'text' ? summary.text : '{}'),
    ).toMatchObject({
      designId: DESIGN,
    });
    expect(result._meta?.[DESIGN_PREVIEW_META_KEY]).toBeUndefined();
  });

  it('open_design_editor: 画像は画面にだけ載せ、モデルには付けない（同じ画像を 2 回載せない）', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: PNG }],
        }),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN }, claude);
    expect(result.content.map((part) => part.type)).toEqual(['text', 'text']);
    expect(
      (result._meta?.[DESIGN_PREVIEW_META_KEY] as { pages: unknown[] }).pages,
    ).toHaveLength(1);
    // モデルには「画面には表示しているが、モデルには渡していない」と伝える
    const text =
      result.content[0].type === 'text' ? result.content[0].text : '';
    expect(text).toContain('画面に表示しています');
    // わざと付けていないので、大きさを理由にしない（誤った理由をユーザーへ伝えさせない）
    expect(text).toContain('画像はモデルには渡していません');
    expect(text).not.toContain('大きすぎるため画像を添付していません');
  });

  it('open_design_editor: 罫線と文字の多い A4 の帳票 1 ページを画面に載せ、結果全体は 15 万字未満', async () => {
    const page = formPng();
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: page }],
        }),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN }, claude);
    expect(JSON.stringify(result).length).toBeLessThan(CLAUDE_UI_MAX_CHARS);
    const pages = (
      result._meta?.[DESIGN_PREVIEW_META_KEY] as {
        pages: Array<{ mimeType: string; pngBase64: string }>;
      }
    ).pages;
    expect(pages).toHaveLength(1);
    expect(pages[0].mimeType).toBe('image/jpeg');
    // 長辺 800px に作り直している
    const decoded = jpeg.decode(Buffer.from(pages[0].pngBase64, 'base64'));
    expect(Math.max(decoded.width, decoded.height)).toBe(800);
  });

  it('preview_design_changes: 罫線と文字の多い A4 の帳票 1 ページを画面に載せ、「適用」に要る変更案も届ける', async () => {
    const page = formPng();
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          touchedPageIds: ['p1'],
          createdRefs: [],
          pageCount: 1,
          pages: [{ page: 1, pngBase64: page }],
        }),
    });
    const result = await handlePreviewDesignChanges(
      { designId: DESIGN, batch },
      claude,
    );
    expect(JSON.stringify(result).length).toBeLessThan(CLAUDE_UI_MAX_CHARS);
    expect(
      (result._meta?.[DESIGN_PREVIEW_META_KEY] as { pages: unknown[] }).pages,
    ).toHaveLength(1);
    expect(result.content.map((part) => part.type)).toEqual(['text']);
    expect(result._meta?.[DESIGN_PROPOSAL_META_KEY]).toEqual({ batch });
  });

  it('同じ画像でも上限を渡さなければ（ChatGPT）従来どおり画像を付ける', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: 'A'.repeat(100_000) }],
        }),
    });
    const chatgpt = await handleOpenDesignEditor({ designId: DESIGN });
    expect(chatgpt.content.map((part) => part.type)).toContain('image');
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: 'A'.repeat(100_000) }],
        }),
    });
    const forClaude = await handleOpenDesignEditor(
      { designId: DESIGN },
      claude,
    );
    expect(forClaude.content.map((part) => part.type)).not.toContain('image');
    expect(JSON.stringify(forClaude).length).toBeLessThan(CLAUDE_UI_MAX_CHARS);
  });

  it('preview_design_changes: 大きな画像でも結果全体を 15 万字未満にし、「適用」に要る変更案と署名は届ける', async () => {
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          touchedPageIds: ['p1'],
          createdRefs: [],
          pageCount: 3,
          pages: [1, 2, 3].map((page) => ({ page, pngBase64: unreadable })),
        }),
    });
    const result = await withErrorView(
      (input: Parameters<typeof handlePreviewDesignChanges>[0]) =>
        handlePreviewDesignChanges(input, claude),
    )({ designId: DESIGN, batch });
    expect(JSON.stringify(result).length).toBeLessThan(CLAUDE_UI_MAX_CHARS);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(
      CLAUDE_RESULT_MAX_BYTES,
    );
    // ウィジェットは batch と proposalToken がそろえば「適用」を出す（design-editor.ts）
    expect(result.structuredContent).toMatchObject({ view: 'proposal' });
    expect(result.structuredContent?.['proposalToken']).toEqual(
      expect.any(String),
    );
    expect(result._meta?.[DESIGN_PROPOSAL_META_KEY]).toEqual({ batch });
  });
});

// PRJ-3-2678: モデルが変更案の見た目を確かめられるよう、プレビュー画像を content にも付ける
// （以前はウィジェット用の _meta にだけ渡していたので、モデルは「見た目は未確認」としか言えなかった）
describe('プレビュー画像をモデルにも見せる（PRJ-3-2678）', () => {
  const proposalWith = (pages: Array<{ page: number; pngBase64: string }>) =>
    route({
      preview: () =>
        response({
          outcome: 'success',
          proposed: true,
          version: 3,
          baseRevision: 'rev-1',
          touchedPageIds: ['p1'],
          createdRefs: [],
          pageCount: pages.length,
          pages,
        }),
    });

  it('preview_design_changes: 画像を content の image に付け、確かめるよう案内する', async () => {
    proposalWith([{ page: 1, pngBase64: PNG }]);
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.content[0].type).toBe('text');
    expect(result.content[0].text).toContain(
      'プレビュー画像（1 ページ目）を添付しました',
    );
    expect(result.content.slice(1)).toEqual([
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ]);
    // ウィジェットには従来どおり渡す（仕様変更 PRJ-3-3211: 形式を mimeType で添える）
    expect(result._meta?.[DESIGN_PREVIEW_META_KEY]).toEqual({
      pages: [{ page: 1, pngBase64: PNG, mimeType: 'image/png' }],
    });
  });

  it('preview_design_changes: 画像が無ければ、見た目は未確認だと伝えるよう案内する', async () => {
    proposalWith([]);
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain('見た目は確認できていない');
  });

  it(`モデルに付ける画像は ${MODEL_PREVIEW_MAX_PAGES} ページまで（残りは数を伝える）`, async () => {
    proposalWith(
      Array.from({ length: MODEL_PREVIEW_MAX_PAGES + 1 }, (_, i) => ({
        page: i + 1,
        pngBase64: PNG,
      })),
    );
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.content.slice(1)).toHaveLength(MODEL_PREVIEW_MAX_PAGES);
    expect(result.content[0].text).toContain(
      'プレビュー画像（1・2・3 ページ目）を添付しました',
    );
    expect(result.content[0].text).toContain(
      '残り 1 ページの画像は添付していません',
    );
  });

  it('base64 の合計の上限を超える画像は付けない', () => {
    const big = 'A'.repeat(MODEL_PREVIEW_MAX_BASE64_CHARS - 4);
    const { blocks, omitted } = previewImageBlocks([
      { page: 1, pngBase64: big, mimeType: 'image/png' },
      { page: 2, pngBase64: 'AAAAAAAA', mimeType: 'image/png' },
    ]);
    expect(blocks).toHaveLength(1);
    expect(omitted).toBe(1);
  });

  // 仕様変更 (PRJ-3-3211): ウィジェットへ載せる画像にも上限を置いた（結果が大きすぎると
  // ChatGPT が結果ごと捨てるため）。1 枚目だけで上限を超えると画面にも出せないので、そう伝える
  it('1 枚目だけで上限を超えるときは、画面にも表示できず添付もしていないと伝える（_meta に載せない）', async () => {
    const huge = 'A'.repeat(WIDGET_PREVIEW_MAX_BASE64_CHARS + 4);
    proposalWith([{ page: 1, pngBase64: huge }]);
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.content).toHaveLength(1);
    expect(result.content[0].text).toContain(
      'プレビュー画像（1 ページ）は大きすぎるため、画面にも表示できず添付もしていません',
    );
    expect(result.content[0].text).not.toContain('取得できませんでした');
    expect(result._meta?.[DESIGN_PREVIEW_META_KEY]).toBeUndefined();
    // 変更案（適用ボタン）はウィジェットへ届ける
    expect(result._meta?.[DESIGN_PROPOSAL_META_KEY]).toEqual({ batch });
  });

  it('画面には表示しているがモデルには添付していないときは、画面に表示していると伝える', () => {
    const pages = [
      { page: 1, pngBase64: 'AAAA', mimeType: 'image/png' as const },
    ];
    expect(
      previewImageNote(
        pages,
        { blocks: [], attachedPages: [], omitted: 1 },
        '',
      ),
    ).toContain(
      'プレビュー画像（1 ページ）は画面に表示していますが、大きすぎるため画像を添付していません',
    );
  });

  it('付けた画像のページ番号を書く（不正な 1 ページ目を除いたら 2・3 ページ目）', async () => {
    proposalWith([
      { page: 1, pngBase64: '"><script>' },
      { page: 2, pngBase64: PNG },
      { page: 3, pngBase64: PNG },
    ]);
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.content[0].text).toContain(
      'プレビュー画像（2・3 ページ目）を添付しました',
    );
    expect(result.content.slice(1)).toHaveLength(2);
  });

  it('open_design_editor: 1 ページ目の画像を content の image に付ける', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: PNG }],
        }),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.content[0].text).toContain(
      'プレビュー画像（1 ページ目）を添付しました',
    );
    // content[1] はモデル向けの ID 要約（PRJ-3-3538）。画像はその後ろ
    expect(result.content.slice(2)).toEqual([
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ]);
  });

  it('不正な base64 の画像はモデルにも付けない（safePngPages を通ったものだけ）', async () => {
    proposalWith([{ page: 1, pngBase64: '"><script>' }]);
    const result = await handlePreviewDesignChanges({
      designId: DESIGN,
      batch,
    });
    expect(result.content).toHaveLength(1);
  });
});

describe('apply_design_changes', () => {
  /** preview と同じ鍵（mockAccessToken）で署名した、プレビュー済みの変更案 */
  const signed = (
    claims: {
      version?: number;
      baseRevision?: string;
      batch?: typeof batch;
    } = {},
  ) =>
    signProposal({
      workspaceId: WS,
      designId: DESIGN,
      version: claims.version ?? 3,
      baseRevision: claims.baseRevision ?? 'rev-1',
      batch: claims.batch ?? batch,
    }) as string;
  // getter にして、テストごとの mockAccessToken で署名する
  const base = () => ({
    designId: DESIGN,
    version: 3,
    expectedRevision: 'rev-1',
    executionId: EXECUTION,
    batch,
    proposalToken: signed(),
  });
  let input: ReturnType<typeof base>;
  beforeEach(() => {
    input = base();
  });

  it('version / executionId / expectedRevision / batch をそのまま送り、新しい revision を返す', async () => {
    route({
      apply: () =>
        response({
          outcome: 'success',
          replayed: false,
          revision: 'rev-2',
          refs: {},
          touchedPageIds: ['p1'],
        }),
    });

    const result = await handleApplyDesignChanges(input);

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toEqual({
      view: 'applied',
      designId: DESIGN,
      revision: 'rev-2',
      replayed: false,
      touchedPageIds: ['p1'],
    });
    const [[url, init]] = callsTo('/apply');
    expect(url).toContain(`/${WS}/design/${DESIGN}/agent-ops/apply`);
    expect(JSON.parse(init.body as string)).toEqual({
      version: 3,
      executionId: EXECUTION,
      expectedRevision: 'rev-1',
      batch,
    });
  });

  it('同じ executionId の再送（replayed）は「二重には適用していない」と伝える', async () => {
    route({
      apply: () =>
        response({
          outcome: 'success',
          replayed: true,
          revision: 'rev-2',
          refs: {},
          touchedPageIds: [],
        }),
    });
    const result = await handleApplyDesignChanges(input);
    expect(result.content[0].text).toContain('二重には適用していません');
  });

  it('プレビュー後に別の編集が入った（revision_mismatch）なら反映されていないと伝え、読み直しを促す', async () => {
    route({
      apply: () =>
        response({
          outcome: 'conflict',
          error: { code: 'revision_mismatch', message: 'changed' },
          currentRevision: 'rev-9',
        }),
    });
    const result = await handleApplyDesignChanges(input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      view: 'apply_failed',
      outcome: 'conflict',
      currentRevision: 'rev-9',
    });
    expect(result.content[0].text).toContain('反映されていません');
    expect(result.content[0].text).toContain('open_design_editor');
  });

  it('プレビュー後に登録した画像の期限が切れたら、登録し直しを案内する（PRJ-3-3371）', async () => {
    route({
      apply: () =>
        response({
          outcome: 'validation_failed',
          error: { code: 'image_asset_expired', message: 'gone' },
        }),
    });
    const result = await handleApplyDesignChanges(input);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('反映されていません');
    expect(result.content[0].text).toContain('register_design_image');
  });

  it('権限不足（usecase の permission_denied）は書き込みが無いと伝える', async () => {
    route({
      apply: () =>
        response({
          outcome: 'permission_denied',
          error: { code: 'permission_denied', message: 'no' },
        }),
    });
    const result = await handleApplyDesignChanges(input);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('編集者以上');
  });

  it.each([
    [403, false],
    [400, false],
    [404, false],
    [500, true],
    [502, true],
  ])(
    'HTTP %i: 反映されたか不明かどうか = %p（不明なら同じ executionId での再送を案内）',
    async (status, unknown) => {
      route({ apply: () => response({ message: 'x' }, status) });
      const result = await handleApplyDesignChanges(input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        outcomeUnknown: unknown,
      });
      if (unknown) expect(result.content[0].text).toContain(EXECUTION);
    },
  );

  it('通信のタイムアウトは不明として扱い、同じ executionId での再送を案内する', async () => {
    mockFetch.mockRejectedValueOnce(new Error('Request timed out'));
    const result = await handleApplyDesignChanges(input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ outcomeUnknown: true });
    expect(result.content[0].text).toContain(EXECUTION);
  });

  it('2xx だが契約外の応答は成功にしない（不明）', async () => {
    route({ apply: () => response({ ok: true }) });
    const result = await handleApplyDesignChanges(input);
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ outcomeUnknown: true });
  });

  // 知らない outcome や revision の無い成功で「反映されていない」と言い切ると、widget が
  // executionId を捨てて次の適用が新しい ID になり、冪等が効かない（reportflow-mcp#208）
  it.each([
    [
      '知らない outcome',
      { outcome: 'partially_applied', error: { code: 'x', message: '' } },
    ],
    [
      '成功なのに revision が無い',
      { outcome: 'success', replayed: false, refs: {}, touchedPageIds: [] },
    ],
  ])(
    '2xx の %s は不明として扱い、executionId での再送を案内する',
    async (_label, body) => {
      route({ apply: () => response(body) });
      const result = await handleApplyDesignChanges(input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({ outcomeUnknown: true });
      expect(result.content[0].text).toContain(EXECUTION);
      expect(result.content[0].text).not.toContain('変更は反映されていません');
    },
  );

  it.each([
    'validation_failed',
    'conflict',
    'permission_denied',
    'unsupported',
    'external_failure',
  ])(
    '既知の失敗 %s は「反映されていない」と伝え、outcomeUnknown を付けない',
    async (outcome) => {
      route({
        apply: () => response({ outcome, error: { code: 'c', message: '' } }),
      });
      const result = await handleApplyDesignChanges(input);
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        view: 'apply_failed',
        outcome,
      });
      expect(result.structuredContent).not.toHaveProperty('outcomeUnknown');
      expect(result.content[0].text).toContain('変更は反映されていません');
    },
  );

  // プレビューした変更案と違うものは API を呼ばずに拒否する（reportflow-mcp#208。
  // ホストが apply をモデルから隠さなくても、プレビューしていない batch は書かない）
  describe('プレビューとの結び付け（proposalToken）', () => {
    const otherBatch = {
      ...batch,
      operations: [{ ...batch.operations[0], patch: { text: '納品書' } }],
    };

    it.each([
      ['プレビューしていない batch', () => ({ batch: otherBatch })],
      ['別の expectedRevision', () => ({ expectedRevision: 'rev-0' })],
      ['別の version', () => ({ version: 4 })],
      ['別のテンプレート', () => ({ designId: 'design-2' })],
      ['形の崩れた署名', () => ({ proposalToken: 'v1.x' })],
      [
        '別の batch に対する署名',
        () => ({ proposalToken: signed({ batch: otherBatch }) }),
      ],
    ])(
      '%s は API を呼ばずに拒否する（反映されていない）',
      async (_label, override) => {
        route({
          apply: () => response({ outcome: 'success', revision: 'rev-2' }),
        });
        const result = await handleApplyDesignChanges({
          ...input,
          ...override(),
        });
        expect(result.isError).toBe(true);
        expect(result.structuredContent).toMatchObject({
          view: 'apply_failed',
          outcome: 'proposal_mismatch',
        });
        expect(result.structuredContent).not.toHaveProperty('outcomeUnknown');
        expect(result.content[0].text).toContain('プレビューし直し');
        expect(callsTo('/apply')).toHaveLength(0);
      },
    );

    it('アクセストークンが変わった（refresh 後）署名は通らない', async () => {
      route({
        apply: () => response({ outcome: 'success', revision: 'rev-2' }),
      });
      mockAccessToken = 'access-token-2';
      const result = await handleApplyDesignChanges(input);
      expect(result.structuredContent).toMatchObject({
        outcome: 'proposal_mismatch',
      });
      expect(callsTo('/apply')).toHaveLength(0);
    });

    it('HTTP の Bearer が無い経路では署名も照合もできないので拒否する', async () => {
      route({
        apply: () => response({ outcome: 'success', revision: 'rev-2' }),
      });
      mockAccessToken = undefined;
      const result = await handleApplyDesignChanges(input);
      expect(result.structuredContent).toMatchObject({
        outcome: 'proposal_mismatch',
      });
      expect(callsTo('/apply')).toHaveLength(0);
    });

    it('ホストの往復で batch のキーの順が変わっても同じ変更案として通す', async () => {
      route({
        apply: () =>
          response({
            outcome: 'success',
            replayed: false,
            revision: 'rev-2',
            refs: {},
            touchedPageIds: ['p1'],
          }),
      });
      const reordered = {
        operations: [
          {
            patch: { text: '御請求書' },
            objectId: 'o1',
            pageId: 'p1',
            kind: 'update_object',
          },
        ],
        schemaVersion: 2 as const,
      };
      expect(canonicalJson(reordered)).toBe(canonicalJson(batch));
      const result = await handleApplyDesignChanges({
        ...input,
        batch: reordered,
      });
      expect(result.structuredContent).toMatchObject({ view: 'applied' });
      expect(callsTo('/apply')).toHaveLength(1);
    });
  });

  it.each([
    ['executionId が UUID でない', { executionId: 'abc' }],
    ['version が 0', { version: 0 }],
    ['expectedRevision が空', { expectedRevision: '' }],
  ])('入力スキーマ: %s は受け付けない', (_label, override) => {
    const schema = z.object(applyDesignChangesInputSchema);
    expect(schema.safeParse({ ...input, ...override }).success).toBe(false);
  });
});

describe('summarizeDesignState', () => {
  it('上限を超える文言は切り、切ったことを textTruncated で示す（書き戻しで欠けさせない）', () => {
    const long = 'あ'.repeat(MAX_TEXT_CHARS + 1);
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          label: 'p',
          objectSchemes: [{ id: 'o1', objectType: 'text', text: long }],
        },
      ],
    });
    const [object] = summary.pages[0].objects;
    expect(object.text).toHaveLength(MAX_TEXT_CHARS + 1); // 末尾の … を含む
    expect(object.textTruncated).toBe(true);
  });

  it('形の崩れたページ・オブジェクトでも落ちない', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [{} as never, { id: 'p2', objectSchemes: 'x' } as never],
      examples: 'x' as never,
    });
    expect(summary.pages).toHaveLength(2);
    expect(summary.parameters).toEqual([]);
  });

  // reportflow-mcp#208 のレビュー指摘: 件数の上限がページ直下にしか効いておらず、
  // グループ・表の子孫は全部モデルへ渡っていた。上限はすべての経路に掛ける
  type Summarized = { children?: Summarized[] };
  const countSummarized = (objects: Summarized[]): number =>
    objects.reduce(
      (sum, object) => sum + 1 + countSummarized(object.children ?? []),
      0,
    );
  const textObject = (id: string) => ({ id, objectType: 'text', text: 't' });

  it('子孫もページごとの件数の上限に数え、超えた分を omittedObjects に数える', () => {
    const children = Array.from({ length: 200 }, (_, i) => textObject(`c${i}`));
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            { id: 'g1', objectType: 'group', objectSchemes: children },
          ],
        },
      ],
    });
    const page = summary.pages[0];
    expect(countSummarized(page.objects)).toBe(MAX_OBJECTS_PER_PAGE);
    // グループ 1 + 子 200 = 201 件のうち 150 件を要約、残り 51 件を省略
    expect(page.omittedObjects).toBe(201 - MAX_OBJECTS_PER_PAGE);
  });

  it('入れ子は深さの上限で打ち切り、打ち切った子孫を omittedObjects に数える', () => {
    // 深さ 1〜5 の 1 本の鎖
    let node: Record<string, unknown> = textObject('d5');
    for (let depth = 4; depth >= 1; depth -= 1) {
      node = { id: `d${depth}`, objectType: 'group', objectSchemes: [node] };
    }
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [{ id: 'p1', objectSchemes: [node] }],
    });
    const page = summary.pages[0];
    expect(countSummarized(page.objects)).toBe(MAX_OBJECT_DEPTH);
    expect(page.omittedObjects).toBe(5 - MAX_OBJECT_DEPTH);
  });

  it('ページ数・パラメータ数も上限で打ち切り、省略数を返す', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: Array.from({ length: MAX_PAGES + 2 }, (_, i) => ({
        id: `p${i}`,
        objectSchemes: [],
      })),
      examples: Array.from({ length: MAX_PARAMETERS + 3 }, (_, i) => ({
        id: `e${i}`,
        key: `k${i}`,
        type: 'string',
      })),
    });
    expect(summary.pages).toHaveLength(MAX_PAGES);
    expect(summary.omittedPages).toBe(2);
    expect(summary.parameters).toHaveLength(MAX_PARAMETERS);
    expect(summary.omittedParameters).toBe(3);
  });

  it('上限内なら省略数を付けない', () => {
    const summary = summarizeDesignState(stateFixture);
    expect(summary.pages[0]).not.toHaveProperty('omittedObjects');
    expect(summary).not.toHaveProperty('omittedPages');
    expect(summary).not.toHaveProperty('omittedParameters');
  });

  // PRJ-3-2678: 座標を渡していなかったため、モデルは集計欄の配置を変える変更案を組めず、
  // プレビューが文言の変更だけになった（2026-11-12 stg の ChatGPT）
  it('オブジェクトの位置・大きさ・揃えと用紙の大きさを渡す（配置の変更案を組めるように）', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pageSize: { widthPt: 595.28, heightPt: 841.89 },
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'g1',
              objectType: 'group',
              x: 300,
              y: 600,
              width: 250,
              height: 80,
              rotation: 0,
              alignDirection: 'column',
              gap: 4,
              groupPadding: 8,
              objectSchemes: [
                {
                  id: 't1',
                  objectType: 'text',
                  text: '合計',
                  x: 0.04,
                  y: 12.345,
                  width: 120,
                  height: 20,
                  fontSize: 12,
                  align: 'right',
                  verticalAlign: 'middle',
                  rotation: 90,
                  fontWeight: 'bold',
                  lineHeight: 1.2,
                  padding: 2,
                },
              ],
            },
          ],
        },
      ],
    });
    expect(summary.pageSize).toEqual({ widthPt: 595.3, heightPt: 841.9 });
    const [group] = summary.pages[0].objects;
    expect(group).toMatchObject({
      x: 300,
      y: 600,
      width: 250,
      height: 80,
      alignDirection: 'column',
      gap: 4,
      groupPadding: 8,
    });
    // 回転 0 は既定値なので省く
    expect(group).not.toHaveProperty('rotation');
    expect(group.children?.[0]).toMatchObject({
      x: 0,
      y: 12.3,
      width: 120,
      height: 20,
      fontSize: 12,
      align: 'right',
      verticalAlign: 'middle',
      rotation: 90,
      fontWeight: 'bold',
      lineHeight: 1.2,
      padding: 2,
    });
  });

  it('pt の値だけを丸め、倍率・角度・太さ（lineHeight / rotation / fontWeight）は丸めない', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'o1',
              objectType: 'text',
              x: 10.04,
              padding: 2.25,
              lineHeight: 1.15,
              rotation: 12.345,
              fontWeight: 550,
            },
          ],
        },
      ],
    });
    expect(summary.pages[0].objects[0]).toMatchObject({
      x: 10,
      padding: 2.3,
      lineHeight: 1.15,
      rotation: 12.345,
      fontWeight: 550,
    });
  });

  it('配置の値が数でない・有限でない・空のときは渡さない（API の値を信用しない）', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pageSize: { widthPt: 'a4', heightPt: 842 } as never,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'o1',
              objectType: 'text',
              x: '10',
              y: Number.NaN,
              width: Number.POSITIVE_INFINITY,
              align: '',
              verticalAlign: 3,
            },
          ],
        },
      ],
    });
    expect(summary).not.toHaveProperty('pageSize');
    const [object] = summary.pages[0].objects;
    for (const key of ['x', 'y', 'width', 'align', 'verticalAlign']) {
      expect(object).not.toHaveProperty(key);
    }
  });

  it('batch の説明に配置の変え方（patch の x / y / width / align と座標の単位・規約）がある', () => {
    const description = designBatchInputSchema.description ?? '';
    for (const word of ['"x"', '"align"', 'pt', 'alignDirection', 'pageSize']) {
      expect(description).toContain(word);
    }
  });

  // 案内しているキーの一覧は説明文から取り出す（テストに一覧を書くと、説明にキーを
  // 増やしても検出できない。reportflow-mcp#220 のレビュー指摘）
  it('batch の説明で変え方を案内している配置のプロパティは、すべて現在値も要約に入る', () => {
    const description = designBatchInputSchema.description ?? '';
    const between = (from: string, to: string): string => {
      const start = description.indexOf(from);
      const end = description.indexOf(to, start + from.length);
      expect(start).toBeGreaterThanOrEqual(0);
      expect(end).toBeGreaterThan(start);
      return description.slice(start + from.length, end);
    };
    const segments = [
      between('位置・大きさを変えられるプロパティ:', '。座標の単位'),
      between('動かすときは親グループの', 'を変えるか'),
    ];
    // 値の例（揃えの値）と、オブジェクト種別の名前はプロパティではない
    const notProperties = new Set([
      'text',
      'left',
      'center',
      'right',
      'top',
      'middle',
      'bottom',
    ]);
    const advertised = [
      ...new Set(
        segments.flatMap((segment) => segment.match(/[A-Za-z]+/g) ?? []),
      ),
    ].filter((word) => !notProperties.has(word));
    expect(advertised).toEqual(
      expect.arrayContaining(['x', 'width', 'align', 'lineHeight', 'gap']),
    );
    const stringKeys = new Set(['align', 'verticalAlign']);
    const object = Object.fromEntries(
      advertised.map((key) => [key, stringKeys.has(key) ? 'right' : 7]),
    );
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [{ id: 'o1', objectType: 'text', ...object }],
        },
      ],
    });
    expect(summary.pages[0].objects[0]).toMatchObject(object);
  });

  // 説明は「揃え（alignmentEnabled: true）を使うグループは拒否される」と案内するので、どのグループが
  // 使っているかを要約で読めるようにする（reportflow-mcp#222 のレビュー指摘）
  it('説明が拒否の条件に挙げる alignmentEnabled は、使っているグループだけ要約に入る', () => {
    expect(designBatchInputSchema.description ?? '').toContain(
      'alignmentEnabled',
    );
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            { id: 'on', objectType: 'group', alignmentEnabled: true },
            { id: 'off', objectType: 'group', alignmentEnabled: false },
            { id: 'bad', objectType: 'group', alignmentEnabled: 'true' },
          ],
        },
      ],
    });
    const [on, off, bad] = summary.pages[0].objects;
    expect(on).toMatchObject({ alignmentEnabled: true });
    expect(off).not.toHaveProperty('alignmentEnabled');
    expect(bad).not.toHaveProperty('alignmentEnabled');
  });

  // PRJ-3-2772: x / y だけではページ基準か親グループ基準か分からなかった（2026-11-12 stg）
  it('API の objectPositions から、ページ位置と x / y の基準を各オブジェクトに付ける', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'g1',
              objectType: 'group',
              x: 300,
              y: 600,
              alignDirection: 'column',
              objectSchemes: [{ id: 't1', objectType: 'text', x: 0, y: 0 }],
            },
          ],
        },
        {
          id: 'p2',
          objectSchemes: [{ id: 't1', objectType: 'text', x: 5, y: 6 }],
        },
      ],
      objectPositions: [
        {
          pageId: 'p1',
          id: 'g1',
          pageX: 300,
          pageY: 600,
          coordinateSpace: 'page',
        },
        {
          pageId: 'p1',
          id: 't1',
          pageX: 304.04,
          pageY: 604,
          coordinateSpace: 'layout',
          parentId: 'g1',
        },
        // 別ページの同じ ID は取り違えない
        { pageId: 'p2', id: 't1', pageX: 5, pageY: 6, coordinateSpace: 'page' },
      ],
    });
    const [group] = summary.pages[0].objects;
    expect(group).toMatchObject({
      pageX: 300,
      pageY: 600,
      coordinateSpace: 'page',
    });
    expect(group.children?.[0]).toMatchObject({
      pageX: 304,
      pageY: 604,
      coordinateSpace: 'layout',
    });
    expect(summary.pages[1].objects[0]).toMatchObject({
      pageX: 5,
      coordinateSpace: 'page',
    });
  });

  it.each([
    ['objectPositions が無い（古い API）', undefined],
    ['配列でない', 'x'],
    [
      '形の崩れた要素',
      [
        {
          pageId: 'p1',
          id: 'o1',
          pageX: 1,
          pageY: 2,
          coordinateSpace: 'absolute',
        },
        { pageId: 1, id: 'o1', pageX: 1, pageY: 2, coordinateSpace: 'page' },
        null,
      ],
    ],
  ])('%s ときはページ位置を付けない', (_label, objectPositions) => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [{ id: 'o1', objectType: 'text', x: 1, y: 2 }],
        },
      ],
      objectPositions: objectPositions as never,
    });
    for (const key of ['pageX', 'pageY', 'coordinateSpace']) {
      expect(summary.pages[0].objects[0]).not.toHaveProperty(key);
    }
  });

  // core#275: 並べ方で決まる子で、兄弟の大きさが計測で決まるときは、API はページ位置を返さない
  it.each([
    ['ページ位置が無い', {}],
    ['数でないページ位置', { pageX: '1', pageY: 2 }],
    ['片方だけ有限', { pageX: 1, pageY: Number.NaN }],
  ])('%s ときは、基準だけ付けてページ位置は付けない', (_label, extra) => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [{ id: 'o1', objectType: 'text', x: 0, y: 0 }],
        },
      ],
      objectPositions: [
        {
          pageId: 'p1',
          id: 'o1',
          coordinateSpace: 'layout',
          parentId: 'g',
          ...extra,
        },
      ] as never,
    });
    const [object] = summary.pages[0].objects;
    expect(object).toMatchObject({ coordinateSpace: 'layout' });
    expect(object).not.toHaveProperty('pageX');
    expect(object).not.toHaveProperty('pageY');
  });

  // core#275: 縦並びの祖先が並べ方でずらす子は shifted（保存値はページ座標だが、ずれた位置に描かれる）
  it('shifted の基準をそのまま渡し、説明にその読み方がある', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [{ id: 'o1', objectType: 'rectangle', x: 0, y: 50 }],
        },
      ],
      objectPositions: [
        {
          pageId: 'p1',
          id: 'o1',
          pageX: 0,
          pageY: 70,
          coordinateSpace: 'shifted',
        },
      ] as never,
    });
    expect(summary.pages[0].objects[0]).toMatchObject({
      y: 50,
      pageY: 70,
      coordinateSpace: 'shifted',
    });
    expect(designBatchInputSchema.description ?? '').toContain('shifted は');
    expect(designBatchInputSchema.description ?? '').toContain(
      'x = P − (pageX − x)、y = Q − (pageY − y)',
    );
  });

  it('batch の説明に、座標の基準・拒否の条件・グループの作成と移動の操作がある', () => {
    const description = designBatchInputSchema.description ?? '';
    for (const word of [
      'coordinateSpace',
      'pageX',
      'position_controlled_by_layout',
      '"group_objects"',
      '"ungroup_object"',
      '"move_object"',
      'add_object では group を作れない',
      // objectPositions を返さない古い API でも基準を決められるよう、規則を残す（#222 のレビュー指摘）
      'coordinateSpace が無いとき',
      '通常のグループの中のグループは親グループの左上から',
      // 大きさの無い子があると alignDirection を外せない（core#275 のレビュー指摘）
      // 計測で大きさが決まる子は拒否される（core#275 のレビュー指摘）
      '計測で決まる子（文字・グループの幅と高さ、表の高さ）',
      // ページ位置が付かないことがある（core#275 の横展開）
      // 付かない要素の x / y の読み方（core#275 のレビュー指摘）
      'そのグループの中の要素どうしの x / y の差は描画でも保たれる',
      'layout の要素どうしの x / y の差は描画に出ない',
      '配置方向付きグループへ移すと末尾に並び、位置は並べ方で決まる',
      // alignDirection を付ける・向きを変えると位置は並べ方で決まり直す（core#275 のレビュー指摘）
      '子の位置はグループの並べ方（groupPadding・gap・順番）で決まり直す',
      // x / y と alignDirection の規則を 1 文にまとめて矛盾させない（#222 のレビュー指摘）
      'グループの x / y を変えると、中の要素も同じだけ動く',
      // 揃えを使うグループは両方向の大きさが要る（core の拒否条件と合わせる。#222 のレビュー指摘）
      '揃え（alignmentEnabled: true）を使うグループは、揃えの枠の大きさが計測で決まるので、子によらず拒否される',
      // move_object を拒否されたときの置き直し方（core#279 が拒否メッセージで返す 2 つの手順と合わせる。PRJ-3-2772）
      '移し先に先に alignDirection（row / column）を付けてから移す',
      'ページ直下は alignDirection を付けられないのでこの手は使えない',
      // 並べ方で移せるのはグループでない要素だけ（core apply.ts の intoLayout = leaf && arrangesChildren(target)。#225 のレビュー指摘）
      '移すのがグループでない要素（文字・図形・画像など）で',
      'グループを移すときはこの手でも上の拒否の条件は変わらない',
      'group_objects で並べたい要素をまとめ、できたグループに alignDirection: "row" を付ける',
    ]) {
      expect(description).toContain(word);
    }
    // 原点を無条件に「ページの左上」と書くと parent と食い違う
    expect(description).not.toContain('原点はページの左上');
  });

  it('パラメータの key も文字数の上限で切る', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [
        { id: 'e1', key: 'k'.repeat(MAX_TEXT_CHARS + 50), type: 'string' },
      ],
    });
    expect(summary.parameters[0].key).toHaveLength(MAX_TEXT_CHARS + 1);
  });
});

describe('withErrorView', () => {
  type R = {
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  it('content だけの失敗（call ガードの拒否など）に view=error と理由を足す', async () => {
    const wrapped = withErrorView<string, R>(async () => ({
      content: [{ type: 'text', text: 'エラー: 権限がありません' }],
      isError: true,
    }));
    await expect(wrapped('x')).resolves.toMatchObject({
      isError: true,
      structuredContent: { view: 'error', message: '権限がありません' },
    });
  });

  it('想定外の例外も view=error の失敗にして理由を載せる', async () => {
    const wrapped = withErrorView<string, R>(async () => {
      throw new Error('boom');
    });
    await expect(wrapped('x')).resolves.toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'エラー: boom' }],
      structuredContent: { view: 'error', message: 'boom' },
    });
  });

  // 仕様変更 (PRJ-3-2707): structuredContent を持つ結果は、同じ内容を _meta['reportflow/view']
  // にも載せる（ChatGPT ではウィジェットに structuredContent が届かないことがあった）。
  // structuredContent 自体と content は変えない
  it('既に structuredContent を持つ結果は内容を変えず、_meta にも同じ内容を載せる', async () => {
    const rejected: R = {
      content: [{ type: 'text', text: 'エラー: x' }],
      isError: true,
      structuredContent: { view: 'rejected' },
    };
    await expect(
      withErrorView<string, R>(async () => rejected)('x'),
    ).resolves.toEqual({
      ...rejected,
      _meta: { 'reportflow/view': { view: 'rejected' } },
    });
  });

  it('structuredContent の無い成功の結果は変えない', async () => {
    const ok: R = { content: [{ type: 'text', text: 'ok' }] };
    await expect(withErrorView<string, R>(async () => ok)('x')).resolves.toBe(
      ok,
    );
  });

  it('既存の _meta（プレビュー画像など）は残して表示内容を足す', async () => {
    type M = R & { _meta?: Record<string, unknown> };
    const result: M = {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { view: 'current', designId: 'd1' },
      _meta: { 'reportflow/preview': { pages: [] } },
    };
    await expect(
      withErrorView<string, M>(async () => result)('x'),
    ).resolves.toEqual({
      ...result,
      _meta: {
        'reportflow/preview': { pages: [] },
        'reportflow/view': { view: 'current', designId: 'd1' },
      },
    });
  });

  it('content だけの失敗にも、足した view=error を _meta に載せる', async () => {
    const wrapped = withErrorView<string, R>(async () => ({
      content: [{ type: 'text', text: 'エラー: 権限がありません' }],
      isError: true,
    }));
    const result = (await wrapped('x')) as R & {
      _meta?: Record<string, unknown>;
    };
    expect(result._meta?.['reportflow/view']).toEqual(result.structuredContent);
  });
});

// reportflow-mcp#208 の指摘: ページごとの上限だけでは要約全体が大きくなりうる
// PRJ-3-3211: 要約に入りきらなかったオブジェクトを取り出す手段が無く、ChatGPT が
// 「省略されたオブジェクトを追加取得する機能が無いので全ページの修正を完遂できない」と答えた
describe('summarizeDesignState のページ指定と続きの位置', () => {
  const textObjects = (prefix: string, n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: `${prefix}-${i}`,
      objectType: 'text',
      text: 't',
    }));
  const pagesOf = (counts: number[]) =>
    counts.map((n, p) => ({
      id: `p${p + 1}`,
      objectSchemes: textObjects(`o${p + 1}`, n),
    }));

  it('全体の上限で省いたページには nextObjectOffset 0 が付き、pages で指定すると中身を取れる', () => {
    const state = {
      ...stateFixture,
      pages: pagesOf([150, 150, 150, 10]),
      examples: [],
    };
    const first = summarizeDesignState(state);
    expect(first.pageCount).toBe(4);
    expect(first.pages.map((page) => page.pageNumber)).toEqual([1, 2, 3, 4]);
    expect(first.pages[2]).toMatchObject({
      omittedObjects: 50,
      nextObjectOffset: 100,
    });
    expect(first.pages[3]).toMatchObject({
      objects: [],
      omittedObjects: 10,
      nextObjectOffset: 0,
    });

    const page4 = summarizeDesignState(state, { pages: [4] });
    expect(page4.pages).toHaveLength(1);
    expect(page4.pages[0]).toMatchObject({ id: 'p4', pageNumber: 4 });
    expect(page4.pages[0].objects).toHaveLength(10);
    expect(page4.pages[0]).not.toHaveProperty('nextObjectOffset');
    expect(page4.omittedPages).toBe(3);

    const page3 = summarizeDesignState(state, {
      pages: [3],
      objectOffset: 100,
    });
    expect(page3.pages[0]).toMatchObject({ pageNumber: 3, objectOffset: 100 });
    expect(page3.pages[0].objects.map((o) => o.id)).toEqual(
      Array.from({ length: 50 }, (_, i) => `o3-${100 + i}`),
    );
    expect(page3.pages[0]).not.toHaveProperty('omittedObjects');
  });

  it('1 ページの上限を超えるページは nextObjectOffset をたどると全オブジェクトを 1 回ずつ取れる', () => {
    const state = {
      ...stateFixture,
      pages: pagesOf([MAX_OBJECTS_PER_PAGE * 2 + 7]),
      examples: [],
    };
    const seen: string[] = [];
    let offset: number | undefined = 0;
    for (let guard = 0; offset !== undefined && guard < 10; guard += 1) {
      const page: ReturnType<typeof summarizeDesignState>['pages'][number] =
        summarizeDesignState(state, {
          pages: [1],
          objectOffset: offset,
        }).pages[0];
      seen.push(...page.objects.map((o) => o.id));
      offset = page.nextObjectOffset;
    }
    expect(offset).toBeUndefined();
    expect(seen).toEqual(
      textObjects('o1', MAX_OBJECTS_PER_PAGE * 2 + 7).map((o) => o.id),
    );
  });

  it('子孫の途中で予算が尽きたオブジェクトは捨てて、次はそのオブジェクトから取り直す', () => {
    const group = (id: string, n: number) => ({
      id,
      objectType: 'group',
      objectSchemes: textObjects(`${id}c`, n),
    });
    const state = {
      ...stateFixture,
      pages: [
        { id: 'p1', objectSchemes: [group('g0', 100), group('g1', 100)] },
      ],
      examples: [],
    };
    const first = summarizeDesignState(state, { pages: [1] }).pages[0];
    expect(first.objects.map((o) => o.id)).toEqual(['g0']);
    expect(first.nextObjectOffset).toBe(1);
    // 省略数は「結果に無いもの」の数（g1 とその子 100 件）
    expect(first.omittedObjects).toBe(101);
    const second = summarizeDesignState(state, { pages: [1], objectOffset: 1 })
      .pages[0];
    expect(second.objects.map((o) => o.id)).toEqual(['g1']);
    expect(second.objects[0].children).toHaveLength(100);
    expect(second).not.toHaveProperty('nextObjectOffset');
  });

  it('取り直しのために捨てたオブジェクトの分は、後ろのページの予算から引かない', () => {
    const group = (id: string, n: number) => ({
      id,
      objectType: 'group',
      objectSchemes: textObjects(`${id}c`, n),
    });
    const state = {
      ...stateFixture,
      pages: [
        { id: 'p1', objectSchemes: [group('g0', 100), group('g1', 100)] },
        { id: 'p2', objectSchemes: textObjects('q', 150) },
        { id: 'p3', objectSchemes: textObjects('r', 150) },
      ],
      examples: [],
    };
    const summary = summarizeDesignState(state);
    // 1 ページ目は g0（101 件）だけ使う。捨てた g1 の分（49 件）を全体の予算から引くと、
    // 3 ページ目は 400 - 150 - 150 = 100 件しか入らない。引かなければ 400 - 101 - 150 = 149 件
    expect(MAX_TOTAL_OBJECTS).toBe(400);
    expect(summary.pages[0].objects.map((o) => o.id)).toEqual(['g0']);
    expect(summary.pages[1].objects).toHaveLength(MAX_OBJECTS_PER_PAGE);
    expect(summary.pages[2].objects).toHaveLength(149);
    expect(summary.pages[2].nextObjectOffset).toBe(149);
  });

  it('深さの上限だけで子を省いたオブジェクトは、予算がちょうど尽きても捨てない', () => {
    const deep = (id: string) => ({
      id,
      objectType: 'group',
      objectSchemes: [
        {
          id: `${id}-1`,
          objectType: 'group',
          objectSchemes: [
            {
              id: `${id}-2`,
              objectType: 'group',
              objectSchemes: [{ id: `${id}-3`, objectType: 'text' }],
            },
          ],
        },
      ],
    });
    const state = {
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            ...textObjects('t', MAX_OBJECTS_PER_PAGE - 3),
            deep('d'),
          ],
        },
      ],
      examples: [],
    };
    const page = summarizeDesignState(state, { pages: [1] }).pages[0];
    expect(page.objects.map((o) => o.id)).toContain('d');
    expect(page).not.toHaveProperty('nextObjectOffset');
  });

  it('最初の 1 件だけで予算を超えるときは同じ位置を返し続けない', () => {
    const state = {
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'big',
              objectType: 'group',
              objectSchemes: textObjects('c', MAX_OBJECTS_PER_PAGE + 5),
            },
            { id: 'next', objectType: 'text', text: 't' },
          ],
        },
      ],
      examples: [],
    };
    const page = summarizeDesignState(state, { pages: [1] }).pages[0];
    expect(page.objects.map((o) => o.id)).toEqual(['big']);
    expect(page.nextObjectOffset).toBe(1);
  });
});

describe('summarizeDesignState の全体の上限', () => {
  type Summarized = { children?: Summarized[] };
  const count = (objects: Summarized[]): number =>
    objects.reduce((sum, o) => sum + 1 + count(o.children ?? []), 0);

  it('全ページ合計のオブジェクト数を MAX_TOTAL_OBJECTS に抑え、超えた分を omittedObjects に数える', () => {
    const pages = Array.from({ length: 30 }, (_, p) => ({
      id: `p${p}`,
      objectSchemes: Array.from({ length: 150 }, (_, i) => ({
        id: `o${p}-${i}`,
        objectType: 'text',
        text: 't',
      })),
    }));
    const summary = summarizeDesignState({
      ...stateFixture,
      pages,
      examples: [],
    });
    const summarized = summary.pages.reduce(
      (sum, page) => sum + count(page.objects),
      0,
    );
    const omitted = summary.pages.reduce(
      (sum, page) => sum + (page.omittedObjects ?? 0),
      0,
    );
    expect(summarized).toBe(MAX_TOTAL_OBJECTS);
    expect(summarized + omitted).toBe(30 * 150);
  });

  it('id・objectType も長さの上限で切る', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'x'.repeat(MAX_ID_CHARS + 10),
              objectType: 'y'.repeat(MAX_ID_CHARS + 10),
            },
          ],
        },
      ],
    });
    const [object] = summary.pages[0].objects;
    expect(object.id).toHaveLength(MAX_ID_CHARS);
    expect(object.objectType).toHaveLength(MAX_ID_CHARS);
  });

  // 本文（content[0]）には要約を重ねない。モデル向けの JSON は 2 つ目の text の ID 要約だけ（PRJ-3-3538）
  it('open_design_editor の本文（1 つ目の text）には要約の JSON を重ねない', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          baseRevision: 'rev-1',
          pageCount: 0,
          pages: [],
        }),
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.content[0].text).not.toContain('請求書');
    expect(result.structuredContent).toMatchObject({ pages: [{ id: 'p1' }] });
    expect(
      JSON.parse((result.content[1] as { text: string }).text),
    ).toMatchObject({ pages: [{ id: 'p1' }] });
  });
});

describe('summarizeDesignState の childrenOmitted と parentObjectId（PRJ-3-3211）', () => {
  const leaf = (id: string) => ({ id, objectType: 'text', text: 't' });
  type Node = {
    id: string;
    objectType: string;
    text?: string;
    objectSchemes?: Node[];
  };
  type Summarized = {
    id: string;
    childrenOmitted?: true;
    children?: Summarized[];
  };
  const ids = (objects: Summarized[]): string[] =>
    objects.flatMap((o) => [o.id, ...ids(o.children ?? [])]);
  const allIds = (objects: Node[]): string[] =>
    objects.flatMap((o) => [o.id, ...allIds(o.objectSchemes ?? [])]);

  // 深い入れ子（MAX_OBJECT_DEPTH より深い）と、1 件で予算を超えるグループの両方を、
  // childrenOmitted と parentObjectId・objectOffset をたどって全件取れることを固定する
  it('どの入れ子・大きさでも、childrenOmitted をたどると全オブジェクトを取れる', () => {
    const deep: Node = {
      id: 'd1',
      objectType: 'group',
      objectSchemes: [
        {
          id: 'd2',
          objectType: 'group',
          objectSchemes: [
            {
              id: 'd3',
              objectType: 'group',
              objectSchemes: [
                { id: 'd4', objectType: 'group', objectSchemes: [leaf('d5')] },
              ],
            },
          ],
        },
      ],
    };
    const big: Node = {
      id: 'big',
      objectType: 'group',
      objectSchemes: Array.from({ length: MAX_OBJECTS_PER_PAGE * 2 }, (_, i) =>
        leaf(`b${i}`),
      ),
    };
    const pageObjects: Node[] = [deep, big, leaf('last')];
    const state = {
      ...stateFixture,
      pages: [{ id: 'p1', objectSchemes: pageObjects }],
      examples: [],
    };

    const seen = new Set<string>();
    const queue: { parentObjectId?: string; objectOffset: number }[] = [
      { objectOffset: 0 },
    ];
    for (let guard = 0; queue.length > 0 && guard < 50; guard += 1) {
      const request = queue.shift() as {
        parentObjectId?: string;
        objectOffset: number;
      };
      const page = summarizeDesignState(state, { pages: [1], ...request })
        .pages[0];
      ids(page.objects).forEach((id) => seen.add(id));
      const visit = (objects: Summarized[]) =>
        objects.forEach((o) => {
          if (o.childrenOmitted)
            queue.push({ parentObjectId: o.id, objectOffset: 0 });
          visit(o.children ?? []);
        });
      visit(page.objects);
      if (page.nextObjectOffset !== undefined)
        queue.push({ ...request, objectOffset: page.nextObjectOffset });
    }
    expect(queue).toHaveLength(0);
    expect([...seen].sort()).toEqual(allIds(pageObjects).sort());
  });

  it('深さの上限で子を省いたオブジェクトに childrenOmitted を付ける', () => {
    const state = {
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'a',
              objectType: 'group',
              objectSchemes: [
                {
                  id: 'b',
                  objectType: 'group',
                  objectSchemes: [
                    {
                      id: 'c',
                      objectType: 'group',
                      objectSchemes: [leaf('d')],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
      examples: [],
    };
    const [a] = summarizeDesignState(state).pages[0].objects;
    expect(a.childrenOmitted).toBeUndefined();
    const c = a.children?.[0].children?.[0];
    expect(c).toMatchObject({ id: 'c', childrenOmitted: true });
    expect(c?.children).toBeUndefined();
  });

  it('ページ番号は API の配列の位置で数え、形の崩れたページを除いても番号がずれない', () => {
    const state = {
      ...stateFixture,
      pages: [null, { id: 'p2', objectSchemes: [leaf('x')] }],
      examples: [],
    } as unknown as Parameters<typeof summarizeDesignState>[0];
    const summary = summarizeDesignState(state, { pages: [2] });
    expect(summary.pageCount).toBe(2);
    expect(summary.pages).toEqual([
      expect.objectContaining({ id: 'p2', pageNumber: 2 }),
    ]);
    expect(summarizeDesignState(state).pages.map((p) => p.pageNumber)).toEqual([
      2,
    ]);
  });
});

describe('open_design_editor の pages・objectOffset（PRJ-3-3211）', () => {
  const manyPages = {
    ...stateFixture,
    pages: Array.from({ length: 4 }, (_, p) => ({
      id: `p${p + 1}`,
      objectSchemes: Array.from({ length: 150 }, (_, i) => ({
        id: `o${p + 1}-${i}`,
        objectType: 'text',
        text: 't',
      })),
    })),
  };
  const noPreview = () =>
    response({
      outcome: 'success',
      baseRevision: 'rev-1',
      pageCount: 0,
      pages: [],
    });

  it('入りきらなかったときは、続きの読み方を text で伝える', async () => {
    route({ state: () => response(manyPages), preview: noPreview });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(
      '3 ページ目のページ直下の続きは objectOffset 100 から',
    );
    expect(result.content[0].text).toContain(
      '4 ページ目のページ直下の続きは objectOffset 0 から',
    );
    expect(result.content[0].text).toContain('pages');
  });

  it('pages で指定したページだけを要約する', async () => {
    route({ state: () => response(manyPages), preview: noPreview });
    const result = await handleOpenDesignEditor({
      designId: DESIGN,
      pages: [4],
      objectOffset: 0,
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      pageCount: 4,
      omittedPages: 3,
      pages: [{ id: 'p4', pageNumber: 4 }],
    });
    expect(result.content[0].text).toContain('4 ページ中 4 ページ目');
  });

  it('無いページ番号はエラーにしてページ数を伝える', async () => {
    route({ state: () => response(manyPages), preview: noPreview });
    const result = await handleOpenDesignEditor({
      designId: DESIGN,
      pages: [5],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('4 ページです');
  });

  it('parentObjectId で開いた結果の続きは、同じ parentObjectId を渡すよう書く', async () => {
    const bigGroup = {
      ...stateFixture,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'big',
              objectType: 'group',
              objectSchemes: Array.from(
                { length: MAX_OBJECTS_PER_PAGE + 20 },
                (_, i) => ({
                  id: `c${i}`,
                  objectType: 'text',
                  text: 't',
                }),
              ),
            },
          ],
        },
      ],
    };
    route({ state: () => response(bigGroup), preview: noPreview });
    const result = await handleOpenDesignEditor({
      designId: DESIGN,
      pages: [1],
      parentObjectId: 'big',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      pages: [
        { parentObjectId: 'big', nextObjectOffset: MAX_OBJECTS_PER_PAGE },
      ],
    });
    expect(result.content[0].text).toContain(
      `parentObjectId big と objectOffset ${MAX_OBJECTS_PER_PAGE} を渡す`,
    );
  });

  it('20,000 段の入れ子でも、一番深いオブジェクトを parentObjectId で開ける', async () => {
    type Node = { id: string; objectType: string; objectSchemes?: Node[] };
    const root: Node = { id: 'n0', objectType: 'group' };
    let cursor = root;
    for (let i = 1; i < 20_000; i += 1) {
      const child: Node = { id: `n${i}`, objectType: 'group' };
      cursor.objectSchemes = [child];
      cursor = child;
    }
    cursor.objectSchemes = [{ id: 'leaf', objectType: 'text' }];
    route({
      state: () =>
        response({
          ...stateFixture,
          pages: [{ id: 'p1', objectSchemes: [root] }],
        }),
      preview: noPreview,
    });
    const result = await handleOpenDesignEditor({
      designId: DESIGN,
      pages: [1],
      parentObjectId: 'n19999',
    });
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      pages: [{ objects: [{ id: 'leaf' }] }],
    });
  });

  it('形の崩れたページを指定したら、空の成功にせずエラーにする', async () => {
    route({
      state: () =>
        response({ ...stateFixture, pages: [null, ...manyPages.pages] }),
      preview: noPreview,
    });
    const result = await handleOpenDesignEditor({
      designId: DESIGN,
      pages: [1],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('ページ 1 は読めませんでした');
  });

  it.each([
    [
      'ページ直下',
      { objectOffset: 3 },
      'objectOffset 3 は範囲外です（1 ページ目のページ直下は 3 件です。objectOffset は 0 から 2 まで）',
    ],
    [
      'parentObjectId の子',
      { parentObjectId: 'g1', objectOffset: 1 },
      'objectOffset 1 は範囲外です（1 ページ目の g1 の子は 1 件です。objectOffset は 0 から 0 まで）',
    ],
    [
      '子を持たないオブジェクト',
      { parentObjectId: 't1', objectOffset: 1 },
      'objectOffset 1 は範囲外です（1 ページ目の t1 の子は 0 件です。objectOffset は 0 から 0 まで）',
    ],
  ])(
    'objectOffset が%sの件数以上なら、空の成功にせず件数を返して断る',
    async (_label, scope, message) => {
      route({
        state: () =>
          response({
            ...stateFixture,
            pages: [
              {
                id: 'p1',
                objectSchemes: [
                  { id: 't1', objectType: 'text' },
                  {
                    id: 'g1',
                    objectType: 'group',
                    objectSchemes: [{ id: 't2', objectType: 'text' }],
                  },
                  { id: 't3', objectType: 'text' },
                ],
              },
            ],
          }),
        preview: noPreview,
      });
      const result = await handleOpenDesignEditor({
        designId: DESIGN,
        pages: [1],
        ...scope,
      });
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain(message);
    },
  );

  it('parentObjectId が無いオブジェクトならエラーにする', async () => {
    route({ state: () => response(manyPages), preview: noPreview });
    const result = await handleOpenDesignEditor({
      designId: DESIGN,
      pages: [1],
      parentObjectId: 'nope',
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(
      '1 ページ目にオブジェクト nope はありません',
    );
  });

  it('続きの取得と 1 ページ目を含まないページの要約では、1 ページ目の画像を描画しない（PRJ-3-3211）', async () => {
    const withImage = () =>
      response({
        outcome: 'success',
        baseRevision: 'rev-1',
        pageCount: 4,
        pages: [{ page: 1, pngBase64: PNG }],
      });
    const NOTE = 'プレビュー画像は 1 ページ目の見た目で';
    route({ state: () => response(manyPages), preview: withImage });
    // 描画は API がテンプレートを読み直す重い処理。続きを何度も取ると API が詰まりタイムアウトした
    for (const scope of [
      { pages: [2] },
      { pages: [1], objectOffset: 1 },
      { pages: [1], parentObjectId: manyPages.pages[0].objectSchemes[0].id },
    ]) {
      jest.clearAllMocks();
      const result = await handleOpenDesignEditor({
        designId: DESIGN,
        ...scope,
      });
      expect(result.isError).toBeUndefined();
      expect(callsTo('preview')).toHaveLength(0);
      expect(result.content[0].text).not.toContain(NOTE);
      // わざと描画しないので、取得の失敗とは書かない
      expect(result.content[0].text).not.toContain('取得できませんでした');
      expect(result.content[0].text).toContain('取得の失敗ではありません');
      expect(result.content.some((c) => c.type === 'image')).toBe(false);
    }
    // 既定の要約と、1 ページ目を含む pages では描画する
    for (const scope of [{}, { pages: [1, 2] }]) {
      jest.clearAllMocks();
      const result = await handleOpenDesignEditor({
        designId: DESIGN,
        ...scope,
      });
      expect(callsTo('preview')).toHaveLength(1);
      expect(result.content[0].text).not.toContain(NOTE);
    }
  });

  it('同じ利用者の同時の呼び出しは、state を上流に 1 回だけ読み、終わったら次は読み直す（PRJ-3-3211）', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    route({
      state: () => gate.then(() => response(manyPages)),
      preview: noPreview,
    });
    // ChatGPT は続きを並列に呼ぶことがある（本番で 6 秒間に 14 回。API が詰まり全部タイムアウトした）
    const calls = [2, 3, 4].map((n) =>
      handleOpenDesignEditor({ designId: DESIGN, pages: [n] }),
    );
    await new Promise((r) => setTimeout(r, 0));
    release();
    const results = await Promise.all(calls);
    expect(results.every((r) => r.isError === undefined)).toBe(true);
    expect(callsTo('state')).toHaveLength(1);
    // 終わった後の呼び出しは結果を使い回さず、読み直す
    await handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
    expect(callsTo('state')).toHaveLength(2);
  });

  const gated = <T>(value: () => T) => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { handler: () => gate.then(value), release: () => release() };
  };
  const tick = () => new Promise((r) => setTimeout(r, 0));

  it('同時の既定の open は、確認用描画も上流に 1 回だけ頼む（PRJ-3-3211）', async () => {
    const preview = gated(() =>
      response({
        outcome: 'success',
        baseRevision: 'rev-1',
        pageCount: 4,
        pages: [{ page: 1, pngBase64: PNG }],
      }),
    );
    route({ state: () => response(manyPages), preview: preview.handler });
    const calls = [1, 2].map(() =>
      handleOpenDesignEditor({ designId: DESIGN }),
    );
    await tick();
    preview.release();
    await Promise.all(calls);
    expect(callsTo('preview')).toHaveLength(1);
  });

  it('内容か上限が違う確認用描画（open と変更案）は、同時でもまとめない（PRJ-3-3211）', async () => {
    const preview = gated(() =>
      response({
        outcome: 'success',
        proposed: true,
        version: 3,
        baseRevision: 'rev-1',
        touchedPageIds: ['p1'],
        createdRefs: [],
        pageCount: 1,
        pages: [{ page: 1, pngBase64: PNG }],
      }),
    );
    route({ state: () => response(manyPages), preview: preview.handler });
    const open = handleOpenDesignEditor({ designId: DESIGN });
    const proposal = handlePreviewDesignChanges({ designId: DESIGN, batch });
    await tick();
    await tick();
    preview.release();
    await Promise.all([open, proposal]);
    const bodies = callsTo('preview').map(([, init]) =>
      JSON.parse(String(init.body)),
    );
    expect(bodies).toHaveLength(2);
    expect(bodies).toEqual(
      expect.arrayContaining([
        { maxPages: 1 },
        expect.objectContaining({ batch }),
      ]),
    );
  });

  it('上流の失敗は相乗りした呼び出しすべてに返し、次の呼び出しは送り直す（PRJ-3-3211）', async () => {
    const state = gated(() => response({ message: 'boom' }, 500));
    route({ state: state.handler, preview: noPreview });
    const calls = [2, 3].map((n) =>
      handleOpenDesignEditor({ designId: DESIGN, pages: [n] }),
    );
    await tick();
    state.release();
    const results = await Promise.all(calls);
    expect(results.every((r) => r.isError === true)).toBe(true);
    expect(callsTo('state')).toHaveLength(1);
    route({ state: () => response(manyPages), preview: noPreview });
    const next = await handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
    expect(next.isError).toBeUndefined();
    expect(callsTo('state')).toHaveLength(2);
  });

  it('相乗りした呼び出しのテレメトリにも、共有した上流リクエストとその失敗を残す（PRJ-3-3211）', async () => {
    const state = gated(() => response({ message: 'boom' }, 500));
    route({ state: state.handler, preview: noPreview });
    const slots = [createInvocationUpstream(), createInvocationUpstream()];
    const calls = slots.map((slot, i) =>
      runWithInvocationUpstream(slot, () =>
        handleOpenDesignEditor({ designId: DESIGN, pages: [i + 2] }),
      ),
    );
    await tick();
    state.release();
    const results = await Promise.all(calls);
    expect(results.every((r) => r.isError === true)).toBe(true);
    expect(callsTo('state')).toHaveLength(1);
    // 相乗りした側も「上流を呼ばずに失敗した」(件数 0) には見えない
    for (const slot of slots) {
      expect(slot).toEqual({
        requestCount: 1,
        failureCount: 1,
        last: { status: 500, errorClass: 'HttpError' },
      });
    }
  });

  it('始まってから SHARE_WINDOW_MS を過ぎた読み取りには相乗りしない（別インスタンスでの適用に備える。PRJ-3-3211）', async () => {
    // 1 本目と 2 本目の上流リクエストを別々のゲートで止める
    const gates = [
      gated(() => response(manyPages)),
      gated(() => response(manyPages)),
    ];
    let served = 0;
    route({ state: () => gates[served++].handler(), preview: noPreview });
    const now = jest.spyOn(Date, 'now');
    try {
      now.mockReturnValue(1_000_000);
      const first = handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
      await tick();
      now.mockReturnValue(1_000_000 + SHARE_WINDOW_MS);
      const within = handleOpenDesignEditor({ designId: DESIGN, pages: [3] });
      await tick();
      expect(callsTo('state')).toHaveLength(1);
      now.mockReturnValue(1_000_000 + SHARE_WINDOW_MS + 1);
      const late = handleOpenDesignEditor({ designId: DESIGN, pages: [4] });
      await tick();
      expect(callsTo('state')).toHaveLength(2);
      // 期限切れで置き換えられた古い読み取りが終わっても、新しい読み取りへの相乗りは消えない
      gates[0].release();
      await Promise.all([first, within]);
      const joined = handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
      await tick();
      expect(callsTo('state')).toHaveLength(2);
      gates[1].release();
      const results = await Promise.all([late, joined]);
      expect(results.every((r) => r.isError === undefined)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it('apply を始めたら、それより前に始まった読み取りに相乗りさせない（PRJ-3-3211）', async () => {
    const state = gated(() => response(manyPages));
    // apply の応答も止め、適用の途中で始まった読み取りを確かめる（完了時の切り離しだけでは通らない）
    const apply = gated(() =>
      response({ outcome: 'applied', revision: 'rev-2' }),
    );
    route({ state: state.handler, preview: noPreview, apply: apply.handler });
    const before = handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
    await tick();
    const applying = applyDesignOps(WS, DESIGN, {
      version: 3,
      executionId: 'exec-1',
      expectedRevision: 'rev-1',
      batch: { schemaVersion: 2, operations: [] },
    });
    await tick();
    const during = handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
    await tick();
    expect(callsTo('state')).toHaveLength(2);
    // 適用が終わったら、適用中に始まった読み取り（まだ終わっていない）にも相乗りさせない
    apply.release();
    await applying;
    const after = handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
    await tick();
    expect(callsTo('state')).toHaveLength(3);
    state.release();
    await Promise.all([before, during, after]);
  });

  it('別の利用者（認証が違う）の同時の呼び出しは、state をまとめない', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    route({
      state: () => gate.then(() => response(manyPages)),
      preview: noPreview,
    });
    mockBearer = 'Bearer user-1';
    const first = handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
    await new Promise((r) => setTimeout(r, 0));
    mockBearer = 'Bearer user-2';
    const second = handleOpenDesignEditor({ designId: DESIGN, pages: [2] });
    await new Promise((r) => setTimeout(r, 0));
    release();
    await Promise.all([first, second]);
    expect(callsTo('state')).toHaveLength(2);
  });

  it('形の崩れたページは omittedPages に数えず、pages で読むよう案内しない', async () => {
    route({
      state: () =>
        response({ ...stateFixture, pages: [manyPages.pages[0], null] }),
      preview: noPreview,
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.structuredContent).not.toHaveProperty('omittedPages');
    expect(result.structuredContent).toMatchObject({ unreadablePages: [2] });
    expect(result.content[0].text).toContain(
      'ページ 2 は形が崩れていて読めません',
    );
    expect(result.content[0].text).not.toContain(
      '今回の要約に入れなかったページ',
    );
    // 読めないページしか無いときは、呼び直せば読めるとは書かない
    expect(result.content[0].text).not.toContain('呼び直すと続きを読めます');
  });

  it('読めないページの番号を MAX_PAGES 件で切ったときは、全体の数も返す', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      pages: Array.from({ length: MAX_PAGES + 5 }, () => null),
      examples: [],
    } as unknown as Parameters<typeof summarizeDesignState>[0]);
    expect(summary.unreadablePages).toHaveLength(MAX_PAGES);
    expect(summary.unreadablePageCount).toBe(MAX_PAGES + 5);
  });

  it('どのページも読めないときは、ページ番号の抜けた文にしない', async () => {
    route({
      state: () => response({ ...stateFixture, pages: [null, null] }),
      preview: noPreview,
    });
    const result = await handleOpenDesignEditor({ designId: DESIGN });
    expect(result.content[0].text).toContain('2 ページ・読めたページなし');
    expect(result.content[0].text).not.toContain('ページ中  ページ目');
  });

  it('objectOffset は pages を 1 ページだけ指定したときに限る', async () => {
    route({ state: () => response(manyPages), preview: noPreview });
    const result = await handleOpenDesignEditor({
      designId: DESIGN,
      pages: [1, 2],
      objectOffset: 3,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('1 ページだけ指定したとき');
  });
});

// reportflow-mcp#208 の指摘: 遅いプレビュー描画で開く処理を待たせない
describe('open_design_editor のプレビューの上限', () => {
  afterEach(() => jest.useRealTimers());

  it('プレビューが OPEN_PREVIEW_TIMEOUT_MS を超えたら、画像なしで開く', async () => {
    jest.useFakeTimers();
    mockFetch.mockImplementation((url: string, init: RequestInit) => {
      if (url.endsWith('/state'))
        return Promise.resolve(response(stateFixture));
      // プレビューは応答しない。中止されたら reject する
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason ?? new Error('aborted')),
        );
      });
    });
    const pending = handleOpenDesignEditor({ designId: DESIGN });
    await jest.advanceTimersByTimeAsync(OPEN_PREVIEW_TIMEOUT_MS + 1);
    const result = await pending;
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({ previewAvailable: false });
  });
});

// reportflow-mcp#208 の指摘: view=error に designId が無いと widget が「読み直す」を出せない
describe('withErrorView の designId', () => {
  type R = {
    content: Array<{ type: 'text'; text: string }>;
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
  };
  it.each([
    [
      'content だけの失敗',
      async (): Promise<R> => ({
        content: [{ type: 'text', text: 'エラー: x' }],
        isError: true,
      }),
    ],
    [
      'designId の無い view=error',
      async (): Promise<R> => ({
        content: [{ type: 'text', text: 'エラー: x' }],
        isError: true,
        structuredContent: { view: 'error', message: 'x' },
      }),
    ],
    [
      '例外',
      async (): Promise<R> => {
        throw new Error('x');
      },
    ],
  ])('%s には入力の designId を足す', async (_label, handler) => {
    const result = await withErrorView<{ designId: string }, R>(handler)({
      designId: 'd1',
    });
    expect(result.structuredContent).toMatchObject({
      view: 'error',
      designId: 'd1',
    });
  });

  // 仕様変更 (PRJ-3-2707): 同じ内容を _meta['reportflow/view'] にも載せるようになったので、
  // 同一オブジェクトではなく「内容（designId を含む）を変えない」ことを確かめる
  it('rejected など error 以外の結果は変えない', async () => {
    const rejected: R = {
      content: [{ type: 'text', text: 'エラー: x' }],
      isError: true,
      structuredContent: { view: 'rejected', designId: 'd9' },
    };
    await expect(
      withErrorView<{ designId: string }, R>(async () => rejected)({
        designId: 'd1',
      }),
    ).resolves.toEqual({
      ...rejected,
      _meta: { 'reportflow/view': { view: 'rejected', designId: 'd9' } },
    });
  });
});

/**
 * PRJ-3-3125: ChatGPT からパラメータを作成・編集できなかった（2026-12-05 kobori 報告）。batch の説明は
 * パラメータ操作の名前だけで形を書いておらず、要約は子パラメータの id もオブジェクトの参照先も渡して
 * いなかった。値（サンプルデータ）は引き続き渡さない（PRJ-3-2679 の方針）。
 */
describe('パラメータの作成・編集（PRJ-3-3125）', () => {
  const lineItems = (rows: number) =>
    Array.from({ length: rows }, (_, i) => [
      { id: 'c-name', key: 'itemName', type: 'string', value: `品名${i}` },
      {
        id: 'c-qty',
        key: 'quantity',
        type: 'number',
        label: '数量',
        value: i + 1,
      },
    ]);

  it('batch の説明にパラメータ操作の形・項目・value の形・紐付け方がある', () => {
    const description = designBatchInputSchema.description ?? '';
    for (const word of [
      // core OPERATION_FIELDS の形
      '"kind": "add_parameter", "ref": "$customerTel", "parameter": {',
      '"kind": "update_parameter", "parameterId": "<パラメータの id>", "patch": {',
      '"kind": "delete_parameter", "parameterId": "<id>"',
      // core PARAMETER_FIELDS / EXAMPLE_VALUE_TYPES
      'key / type / value / label / description / indexable',
      'string / number / date / url / boolean / object / array',
      'indexable（検索項目）は string / number / date だけ',
      // value の形（core ARRAY_VALUE_EXAMPLE / OBJECT_VALUE_EXAMPLE と同じ例）
      '[[{"key":"itemName","type":"string","value":"品名A"},{"key":"quantity","type":"number","value":2}],',
      '[{"key":"zipCode","type":"string","value":"100-0001"},{"key":"city","type":"string","value":"千代田区"}]',
      // 子の変更の規則（core updateNestedParameter）と、型の変更（updateParameter）
      'label / description / indexable だけ変えられる',
      'type を変えるときは新しい型の value も必須',
      // 削除の拒否（core deleteParameter）
      'reference_in_use',
      // 文字・表への紐付け
      '"ast": { "type": "literalVariable", "variableId": "<パラメータの id か同じ batch の ref>" }',
      'table の tableName に array パラメータの id',
      'objects[].parameterIds',
    ]) {
      expect(description).toContain(word);
    }
    // 名前だけを並べた以前の書き方に戻っていない
    expect(description).not.toContain(
      'add_parameter / update_parameter / delete_parameter などがある',
    );
  });

  it('パラメータの description・indexable と、array の子の id を渡す（値は渡さない）', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [
        {
          id: 'e1',
          key: 'invoiceNo',
          type: 'string',
          label: '請求番号',
          description: '請求書の通し番号',
          indexable: true,
          value: SECRET_PARAMETER_VALUE,
        },
        {
          id: 'e2',
          key: 'items',
          type: 'array',
          label: '明細',
          value: lineItems(3),
        },
      ],
    });
    expect(summary.parameters).toEqual([
      {
        id: 'e1',
        key: 'invoiceNo',
        type: 'string',
        label: '請求番号',
        description: '請求書の通し番号',
        indexable: true,
      },
      {
        id: 'e2',
        key: 'items',
        type: 'array',
        label: '明細',
        children: [
          { id: 'c-name', key: 'itemName', type: 'string' },
          { id: 'c-qty', key: 'quantity', type: 'number', label: '数量' },
        ],
        rowCount: 3,
      },
    ]);
    const json = JSON.stringify(summary);
    expect(json).not.toContain(SECRET_PARAMETER_VALUE);
    expect(json).not.toContain('品名0');
  });

  it('object の子と、行によって子がそろっていない array の子をすべて渡す', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [
        {
          id: 'e1',
          key: 'address',
          type: 'object',
          value: [
            { id: 'c-zip', key: 'zipCode', type: 'string', value: '100' },
            { id: 'c-city', key: 'city', type: 'string', value: '千代田区' },
          ],
        },
        {
          id: 'e2',
          key: 'items',
          type: 'array',
          value: [
            [{ id: 'c-a', key: 'a', type: 'string', value: 'x' }],
            [
              { id: 'c-a', key: 'a', type: 'string', value: 'y' },
              { id: 'c-b', key: 'b', type: 'number', value: 1 },
            ],
          ],
        },
      ],
    });
    expect(summary.parameters[0].children?.map((c) => c.id)).toEqual([
      'c-zip',
      'c-city',
    ]);
    expect(summary.parameters[0]).not.toHaveProperty('rowCount');
    expect(summary.parameters[1].children?.map((c) => c.id)).toEqual([
      'c-a',
      'c-b',
    ]);
    expect(summary.parameters[1].rowCount).toBe(2);
  });

  it('形の崩れた value・子は落とさず無視する', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [
        { id: 'e1', key: 'items', type: 'array', value: 'x' as never },
        {
          id: 'e2',
          key: 'rows',
          type: 'array',
          value: [null, 'x', [null, 1, { id: 'c1', key: 'k', type: 'string' }]],
        },
        { id: 'e3', key: 'obj', type: 'object', value: { a: 1 } as never },
      ],
    });
    expect(summary.parameters[0]).toEqual({
      id: 'e1',
      key: 'items',
      type: 'array',
    });
    expect(summary.parameters[1].children).toEqual([
      { id: 'c1', key: 'k', type: 'string' },
    ]);
    expect(summary.parameters[2]).not.toHaveProperty('children');
  });

  it('子の深さ・件数の上限を超えた分は omittedChildren で数える', () => {
    // 深さ 1〜4 の object の鎖（トップレベル = 1）
    let node: Record<string, unknown> = { id: 'd4', key: 'd4', type: 'string' };
    for (let depth = 3; depth >= 1; depth -= 1) {
      node = {
        id: `d${depth}`,
        key: `d${depth}`,
        type: 'object',
        value: [node],
      };
    }
    const deep = summarizeDesignState({ ...stateFixture, examples: [node] });
    // オブジェクトの MAX_OBJECT_DEPTH と同じく 3 段（d1・d2・d3）まで渡し、d4 を省く
    expect(MAX_PARAMETER_DEPTH).toBe(3);
    const third = deep.parameters[0].children?.[0].children?.[0];
    expect(third?.id).toBe('d3');
    expect(third?.children).toBeUndefined();
    expect(third?.omittedChildren).toBe(1);

    const many = summarizeDesignState({
      ...stateFixture,
      examples: [
        {
          id: 'e1',
          key: 'wide',
          type: 'object',
          value: Array.from({ length: MAX_PARAMETER_CHILDREN + 5 }, (_, i) => ({
            id: `c${i}`,
            key: `k${i}`,
            type: 'string',
          })),
        },
      ],
    });
    expect(many.parameters[0].children).toHaveLength(MAX_PARAMETER_CHILDREN);
    expect(many.parameters[0].omittedChildren).toBe(5);
  });

  it('オブジェクトが参照しているパラメータの id を parameterIds で渡す（実在するものだけ）', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [
        { id: 'e1', key: 'customer', type: 'string' },
        { id: 'e2', key: 'items', type: 'array', value: lineItems(1) },
        { id: 'e3', key: 'qr', type: 'string' },
      ],
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'o-value',
              objectType: 'text',
              text: '',
              calculator: {
                isVariable: true,
                ast: { type: 'literalVariable', variableId: 'e1' },
              },
            },
            {
              id: 'o-formula',
              objectType: 'text',
              calculator: {
                isVariable: true,
                ast: {
                  type: 'function',
                  name: 'comma',
                  args: [{ type: 'literalVariable', variableId: 'c-qty' }],
                },
              },
            },
            {
              // 表の tableName は key でも解決される
              id: 'o-table',
              objectType: 'table',
              tableName: 'items',
              columns: [
                {
                  label: '品名',
                  calculator: {
                    isVariable: true,
                    ast: { type: 'literalVariable', variableId: 'c-name' },
                  },
                },
              ],
            },
            // 参照切れの QR（パラメータの id でも key でもない値。core は既存の参照切れを許し、新しく作る
            // 参照切れだけを拒否するので、既存テンプレートには残りうる）と、計算式の key（id でしか解決されない）
            { id: 'o-qr', objectType: 'qr', qrText: 'https://example.com' },
            {
              id: 'o-key',
              objectType: 'text',
              calculator: {
                isVariable: true,
                ast: { type: 'literalVariable', variableId: 'customer' },
              },
            },
            // 削除済みのパラメータを指す参照切れ
            {
              id: 'o-dangling',
              objectType: 'text',
              calculator: {
                isVariable: true,
                ast: { type: 'literalVariable', variableId: 'gone' },
              },
            },
            // 子オブジェクトの参照は子の要約に付ける（グループには付けない）
            {
              id: 'g1',
              objectType: 'group',
              objectSchemes: [
                { id: 'o-child', objectType: 'qr', qrText: 'e3' },
              ],
            },
          ],
        },
      ],
    });
    const byId = Object.fromEntries(
      summary.pages[0].objects.map((object) => [object.id, object]),
    );
    expect(byId['o-value'].parameterIds).toEqual(['e1']);
    expect(byId['o-formula'].parameterIds).toEqual(['c-qty']);
    expect(byId['o-table'].parameterIds).toEqual(['e2', 'c-name']);
    expect(byId['o-qr']).not.toHaveProperty('parameterIds');
    expect(byId['o-key']).not.toHaveProperty('parameterIds');
    expect(byId['o-dangling']).not.toHaveProperty('parameterIds');
    // 索引が深さの上限で切れていなければ、参照切れに parameterIdsTruncated は付けない
    for (const id of ['o-qr', 'o-key', 'o-dangling']) {
      expect(byId[id]).not.toHaveProperty('parameterIdsTruncated');
    }
    expect(byId['g1']).not.toHaveProperty('parameterIds');
    expect(byId['g1'].children?.[0].parameterIds).toEqual(['e3']);
  });

  // セルフレビューの指摘: 参照先を件数・深さの上限で切っても印が無く、モデルが「参照されていない」と
  // 読み違えて delete_parameter を組みうる。また、省いた子の数え上げが入れ子の底まで再帰していた
  it('参照先を上限で切ったときは parameterIdsTruncated を付け、説明にも全部ではないことを書く', () => {
    const many = Array.from(
      { length: MAX_PARAMETER_REFS_PER_OBJECT + 1 },
      (_, i) => ({ id: `e${i}`, key: `k${i}`, type: 'string' }),
    );
    // 式の木が MAX_SCAN_DEPTH より深い所にある変数
    let deepAst: Record<string, unknown> = {
      type: 'literalVariable',
      variableId: 'e0',
    };
    for (let i = 0; i < MAX_SCAN_DEPTH; i += 1) {
      deepAst = { type: 'function', name: 'f', args: [deepAst] };
    }
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: many,
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'o-many',
              objectType: 'table',
              columns: many.map((parameter) => ({
                calculator: {
                  isVariable: true,
                  ast: { type: 'literalVariable', variableId: parameter.id },
                },
              })),
            },
            {
              id: 'o-deep',
              objectType: 'text',
              calculator: { isVariable: true, ast: deepAst },
            },
            {
              id: 'o-plain',
              objectType: 'text',
              calculator: {
                isVariable: true,
                ast: { type: 'literalVariable', variableId: 'e1' },
              },
            },
          ],
        },
      ],
    });
    const [manyRefs, deep, plain] = summary.pages[0].objects;
    expect(manyRefs.parameterIds).toHaveLength(MAX_PARAMETER_REFS_PER_OBJECT);
    expect(manyRefs.parameterIdsTruncated).toBe(true);
    expect(deep).not.toHaveProperty('parameterIds');
    expect(deep.parameterIdsTruncated).toBe(true);
    expect(plain.parameterIds).toEqual(['e1']);
    expect(plain).not.toHaveProperty('parameterIdsTruncated');
    expect(designBatchInputSchema.description ?? '').toContain(
      'parameterIdsTruncated が付いたオブジェクトは全部ではない',
    );
  });

  // reportflow-mcp#240 の CodeRabbit の指摘: 索引が深さの上限で子を辿りきれないと、その先の子への
  // 参照が索引に無いため黙って落ち、parameterIdsTruncated も付かなかった
  it('パラメータの索引が深さの上限で切れたら、解決できない参照に parameterIdsTruncated を付ける', () => {
    let parameter: Record<string, unknown> = {
      id: 'deep-leaf',
      key: 'leaf',
      type: 'string',
    };
    for (let i = 0; i < MAX_SCAN_DEPTH + 2; i += 1) {
      parameter = {
        id: `n${i}`,
        key: `n${i}`,
        type: 'object',
        value: [parameter],
      };
    }
    const reference = (id: string, variableId: string) => ({
      id,
      objectType: 'text',
      calculator: {
        isVariable: true,
        ast: { type: 'literalVariable', variableId },
      },
    });
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [parameter],
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            reference('o-deep', 'deep-leaf'),
            reference('o-root', `n${MAX_SCAN_DEPTH + 1}`),
          ],
        },
      ],
    });
    const [deep, root] = summary.pages[0].objects;
    expect(deep).not.toHaveProperty('parameterIds');
    expect(deep.parameterIdsTruncated).toBe(true);
    // 浅い所で解決できる参照はそのまま出し、印は付けない
    expect(root.parameterIds).toEqual([`n${MAX_SCAN_DEPTH + 1}`]);
    expect(root).not.toHaveProperty('parameterIdsTruncated');
  });

  it('id のある浅いパラメータが無く索引が深さの上限で切れても、解決できない参照に印を付ける', () => {
    // 上限より浅いパラメータに id が無いと索引の id は空になるが、印は伝える
    let parameter: Record<string, unknown> = {
      id: 'deep-leaf',
      key: 'leaf',
      type: 'string',
    };
    for (let i = 0; i < MAX_SCAN_DEPTH + 2; i += 1) {
      parameter = { key: `n${i}`, type: 'object', value: [parameter] };
    }
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [parameter],
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'o-deep',
              objectType: 'text',
              calculator: {
                isVariable: true,
                ast: { type: 'literalVariable', variableId: 'deep-leaf' },
              },
            },
          ],
        },
      ],
    });
    expect(summary.pages[0].objects[0].parameterIdsTruncated).toBe(true);
  });

  // セルフレビューの指摘: 説明が omittedObjects にしか触れておらず、MAX_PAGES を超えて省いたページの
  // 参照も出ないことが読み取れなかった
  it('省いたページのオブジェクトの参照は出ず、説明にも omittedPages を書く', () => {
    const reference = (variableId: string) => ({
      id: `o-${variableId}`,
      objectType: 'text',
      calculator: {
        isVariable: true,
        ast: { type: 'literalVariable', variableId },
      },
    });
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [{ id: 'e1', key: 'k1', type: 'string' }],
      pages: Array.from({ length: MAX_PAGES + 1 }, (_, i) => ({
        id: `p${i}`,
        objectSchemes: i === MAX_PAGES ? [reference('e1')] : [],
      })),
    });
    expect(summary.omittedPages).toBe(1);
    expect(JSON.stringify(summary.pages)).not.toContain('parameterIds');
    expect(designBatchInputSchema.description ?? '').toContain(
      'omittedObjects・omittedPages で要約から省いたオブジェクト・ページの参照は出ない',
    );
  });

  it('とても深い入れ子のパラメータ・オブジェクトでも要約は落ちない', () => {
    let parameter: Record<string, unknown> = {
      id: 'leaf',
      key: 'leaf',
      type: 'string',
    };
    let object: Record<string, unknown> = { id: 'leaf', objectType: 'text' };
    for (let i = 0; i < 20_000; i += 1) {
      parameter = {
        id: `n${i}`,
        key: `n${i}`,
        type: 'object',
        value: [parameter],
      };
      object = { id: `g${i}`, objectType: 'group', objectSchemes: [object] };
    }
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [parameter],
      pages: [{ id: 'p1', objectSchemes: [object] }],
    });
    const third = summary.parameters[0].children?.[0].children?.[0];
    expect(third?.omittedChildren).toBeGreaterThan(0);
    expect(summary.pages[0].omittedObjects).toBeGreaterThan(0);
  });

  // セルフレビューの指摘: 子を key ごとに 1 つにまとめた一覧で索引を作ると、行によって同じ key の
  // 子の id が違うとき 2 行目以降の id への参照が parameterIds から黙って落ちた
  it('行によって子の id が違う array でも、どの行の子 id への参照も parameterIds に出す', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: [
        {
          id: 'e1',
          key: 'items',
          type: 'array',
          value: [
            [{ id: 'row1-a', key: 'a', type: 'string' }],
            [{ id: 'row2-a', key: 'a', type: 'string' }],
          ],
        },
      ],
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'o1',
              objectType: 'text',
              calculator: {
                isVariable: true,
                ast: { type: 'literalVariable', variableId: 'row2-a' },
              },
            },
          ],
        },
      ],
    });
    // 要約の children は key ごとに 1 つのまま
    expect(summary.parameters[0].children?.map((c) => c.id)).toEqual([
      'row1-a',
    ]);
    expect(summary.pages[0].objects[0].parameterIds).toEqual(['row2-a']);
  });

  it('要約の上限で省いたパラメータへの参照も parameterIds に出す', () => {
    const summary = summarizeDesignState({
      ...stateFixture,
      examples: Array.from({ length: MAX_PARAMETERS + 1 }, (_, i) => ({
        id: `e${i}`,
        key: `k${i}`,
        type: 'string',
      })),
      pages: [
        {
          id: 'p1',
          objectSchemes: [
            {
              id: 'o1',
              objectType: 'text',
              calculator: {
                isVariable: true,
                ast: {
                  type: 'literalVariable',
                  variableId: `e${MAX_PARAMETERS}`,
                },
              },
            },
          ],
        },
      ],
    });
    expect(summary.parameters).toHaveLength(MAX_PARAMETERS);
    expect(summary.pages[0].objects[0].parameterIds).toEqual([
      `e${MAX_PARAMETERS}`,
    ]);
  });
});

/**
 * モデル向けの ID 要約（PRJ-3-3538）。structuredContent がモデルに渡らないクライアント（2026-12-20 の
 * claude.ai）でも、content の text だけでページ・オブジェクト・パラメータ（配列の子を含む）の ID を
 * 読めること（AC-04）。経路（ChatGPT / Claude / 通常 HTTP）によらず同じ handler が載せる
 * （判断: 全経路に載せる。2026-12-20 kobori）。
 */
describe('モデル向けの ID 要約（PRJ-3-3538）', () => {
  type IdSummary = {
    designId: string;
    revision: string;
    pageCount: number;
    pages: {
      id: string;
      pageNumber: number;
      objects: {
        id: string;
        objectType: string;
        label?: string;
        text?: string;
        textTruncated?: true;
        x?: number;
        coordinateSpace?: string;
        parameterIds?: string[];
        children?: { id: string }[];
      }[];
      omittedObjects?: number;
      nextObjectOffset?: number;
    }[];
    parameters: {
      id: string;
      key: string;
      type: string;
      label?: string;
      children?: { id: string; key: string; type: string }[];
    }[];
    unreadablePages?: number[];
    unreadablePageCount?: number;
  };

  const summaryOf = (result: { content: unknown[] }): IdSummary => {
    const part = result.content[1] as { type: string; text: string };
    expect(part.type).toBe('text');
    return JSON.parse(part.text) as IdSummary;
  };

  const tableFixture = {
    ...stateFixture,
    pages: [
      {
        id: 'p1',
        label: '1ページ',
        objectSchemes: [
          { id: 'o1', objectType: 'text', text: '納品書', x: 10, y: 20 },
          {
            id: 'o2',
            objectType: 'table',
            label: '明細表',
            x: 10,
            y: 100,
            width: 500,
            height: 200,
            tableName: 'items',
          },
          { id: 'o3', objectType: 'text', text: '{{customer}}', x: 10 },
        ],
      },
    ],
    objectPositions: [{ pageId: 'p1', id: 'o1', coordinateSpace: 'page' }],
    examples: [
      {
        id: 'items',
        key: 'items',
        type: 'array',
        label: '明細',
        value: [
          [
            { id: 'c1', key: 'itemName', type: 'string', value: '品名A' },
            { id: 'c2', key: 'quantity', type: 'number', value: 3 },
          ],
        ],
      },
    ],
  };

  it('text の JSON だけで pageId・objectId・parameterId・配列の子 ID を取り出せる（AC-04）', async () => {
    route({
      state: () => response(tableFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: PNG }],
        }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });
    const summary = summaryOf(result);

    expect(summary).toMatchObject({
      designId: DESIGN,
      revision: 'rev-1',
      pageCount: 1,
    });
    expect(summary.pages.map((page) => page.id)).toEqual(['p1']);
    expect(summary.pages[0]?.objects.map((object) => object.id)).toEqual([
      'o1',
      'o2',
      'o3',
    ]);
    expect(summary.pages[0]?.objects[0]).toMatchObject({
      objectType: 'text',
      text: '納品書',
      x: 10,
      y: 20,
      coordinateSpace: 'page',
    });
    // 表が参照している配列パラメータ（tableName は key でも解決される）。文言の無い表は label で見分ける
    expect(summary.pages[0]?.objects[1]).toMatchObject({
      label: '明細表',
      parameterIds: ['items'],
    });
    expect(summary.parameters).toEqual([
      {
        id: 'items',
        key: 'items',
        type: 'array',
        label: '明細',
        children: [
          { id: 'c1', key: 'itemName', type: 'string' },
          { id: 'c2', key: 'quantity', type: 'number' },
        ],
      },
    ]);
    // 本文は JSON の場所を案内し、「structuredContent にあります」だけで終わらない
    expect(result.content[0].text).toContain('次のテキストの JSON');
  });

  it('画像の base64・パラメータの値（サンプルデータ）を含めない', async () => {
    route({
      state: () => response(stateFixture),
      preview: () =>
        response({
          outcome: 'success',
          proposed: false,
          baseRevision: 'rev-1',
          pageCount: 1,
          pages: [{ page: 1, pngBase64: PNG }],
        }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });
    const text = (result.content[1] as { text: string }).text;

    expect(text).not.toContain(PNG);
    expect(text).not.toContain(SECRET_PARAMETER_VALUE);
    // 画像はモデル向けにも従来どおり別の image として付く
    expect(result.content.slice(2)).toEqual([
      { type: 'image', data: PNG, mimeType: 'image/png' },
    ]);
  });

  it('JSON は 1 行で、文言は先頭 40 字までにして長いものは textTruncated を付ける', async () => {
    const long = 'あ'.repeat(120);
    route({
      state: () =>
        response({
          ...stateFixture,
          pages: [
            {
              id: 'p1',
              objectSchemes: [{ id: 'o1', objectType: 'text', text: long }],
            },
          ],
        }),
      preview: () => response({ outcome: 'failure' }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });
    const text = (result.content[1] as { text: string }).text;
    expect(text).not.toContain('\n');
    const object = summaryOf(result).pages[0]?.objects[0];
    expect(object?.text).toBe('あ'.repeat(40));
    expect(object?.textTruncated).toBe(true);
  });

  // PR #292 の CodeRabbit の指摘: 末尾が「…」の 41 字の値も 40 字に切る（末尾を除いて数えない）
  it.each([
    ['40 字ちょうど', 'あ'.repeat(40), 'あ'.repeat(40), undefined],
    ['40 字＋末尾の「…」', `${'あ'.repeat(40)}…`, 'あ'.repeat(40), true],
    [
      '39 字＋末尾の「…」',
      `${'あ'.repeat(39)}…`,
      `${'あ'.repeat(39)}…`,
      undefined,
    ],
  ])(
    '%s の文言・ラベルは 40 字以内にする',
    async (_l, value, expected, truncated) => {
      route({
        state: () =>
          response({
            ...stateFixture,
            pages: [
              {
                id: 'p1',
                objectSchemes: [
                  { id: 'o1', objectType: 'text', label: value, text: value },
                ],
              },
            ],
            examples: [{ id: 'e1', key: 'k', type: 'string', label: value }],
          }),
        preview: () => response({ outcome: 'failure' }),
      });

      const result = await handleOpenDesignEditor({ designId: DESIGN });
      const summary = summaryOf(result);
      const object = summary.pages[0]?.objects[0];

      expect(object?.text).toBe(expected);
      expect(object?.label).toBe(expected);
      expect(object?.textTruncated).toBe(truncated);
      expect(summary.parameters[0]?.label).toBe(expected);
    },
  );

  it('要約の上限を超えたオブジェクトは並べず、省いた件数と続きの位置を書く', async () => {
    const count = MAX_OBJECTS_PER_PAGE + 5;
    route({
      state: () =>
        response({
          ...stateFixture,
          pages: [
            {
              id: 'p1',
              objectSchemes: Array.from({ length: count }, (_, i) => ({
                id: `o${i}`,
                objectType: 'text',
                text: `${i}`,
              })),
            },
          ],
        }),
      preview: () => response({ outcome: 'failure' }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });
    const page = summaryOf(result).pages[0];

    expect(page?.objects).toHaveLength(MAX_OBJECTS_PER_PAGE);
    expect(page?.omittedObjects).toBe(5);
    expect(page?.nextObjectOffset).toBe(MAX_OBJECTS_PER_PAGE);
    // structuredContent の要約と同じ範囲（ID 要約だけが多く・少なく並べない）
    const structuredPages = result.structuredContent?.['pages'] as {
      objects: { id: string }[];
    }[];
    expect(page?.objects.map((object) => object.id)).toEqual(
      structuredPages[0]?.objects.map((object) => object.id),
    );
  });

  it('読めないページが上限を超えたら、全体の数（unreadablePageCount）も載せる', async () => {
    route({
      state: () =>
        response({
          ...stateFixture,
          pages: [
            { id: 'p1', objectSchemes: [] },
            ...Array.from({ length: MAX_PAGES + 2 }, () => null),
          ],
        }),
      preview: () => response({ outcome: 'failure' }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });
    const summary = summaryOf(result);

    expect(summary.unreadablePages).toHaveLength(MAX_PAGES);
    expect(summary.unreadablePageCount).toBe(MAX_PAGES + 2);
  });

  it('オブジェクト 0 件・パラメータ 0 件でも空配列の要約を返す', async () => {
    route({
      state: () =>
        response({
          ...stateFixture,
          pages: [{ id: 'p1', objectSchemes: [] }],
          examples: [],
        }),
      preview: () => response({ outcome: 'failure' }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });
    const summary = summaryOf(result);

    expect(summary.pages).toEqual([{ id: 'p1', pageNumber: 1, objects: [] }]);
    expect(summary.parameters).toEqual([]);
  });

  it('失敗（error の結果）には要約を付けず、既存のエラー文だけを返す', async () => {
    route({ state: () => response({ message: 'not found' }, 404) });

    const result = await withErrorView(handleOpenDesignEditor)({
      designId: DESIGN,
    });

    expect(result.isError).toBe(true);
    expect(result.content).toHaveLength(1);
    expect(result.structuredContent?.['view']).toBe('error');
  });

  it('structuredContent の形は変えない（ウィジェットが読む。ID 要約は content にだけ載る）', async () => {
    route({
      state: () => response(stateFixture),
      preview: () => response({ outcome: 'failure' }),
    });

    const result = await handleOpenDesignEditor({ designId: DESIGN });

    expect(Object.keys(result.structuredContent ?? {}).sort()).toEqual(
      [
        'designId',
        'editorUrl',
        'pageCount',
        'pageSize',
        'pages',
        'parameters',
        'previewAvailable',
        'revision',
        'version',
        'view',
      ].sort(),
    );
  });
});
