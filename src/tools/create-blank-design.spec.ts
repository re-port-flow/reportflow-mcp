import { z } from 'zod';
import { HttpError } from '../http';
import type { DesignEditorToolResult } from './design-editor-common';
import {
  createBlankDesignInputSchema,
  describeCreateError,
  handleCreateBlankDesign,
  markRejectedAsNotCreated,
} from './create-blank-design';

jest.mock('../auth', () => {
  class AuthRequiredError extends Error {
    readonly mode: 'stdio' | 'http';
    readonly retryAttempted: boolean;
    constructor(
      message = '再認証が必要です。',
      mode: 'stdio' | 'http' = 'stdio',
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
    requestWithAuth: jest.fn(),
  };
});

jest.mock('../design-ops-client', () => {
  const actual = jest.requireActual<typeof import('../design-ops-client')>(
    '../design-ops-client',
  );
  return { ...actual, createBlankDesign: jest.fn() };
});

// eslint-disable-next-line @typescript-eslint/no-require-imports
const authMock = require('../auth') as {
  AuthRequiredError: new (
    message?: string,
    mode?: 'stdio' | 'http',
    retryAttempted?: boolean,
  ) => Error;
  getAuthWorkspaceId: jest.Mock;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const opsMock = require('../design-ops-client') as {
  createBlankDesign: jest.Mock;
};

const REQUEST_ID = '9d3c7f1e-5b2a-4e8d-b6c1-0a7f2e9d4c31';

const openedResult = (designId: string): DesignEditorToolResult => ({
  content: [{ type: 'text', text: `デザイン ${designId} を開きました。` }],
  structuredContent: { view: 'editor', designId, revision: 'rev-1' },
});

const textOf = (result: DesignEditorToolResult): string =>
  result.content.map((c) => ('text' in c ? c.text : '')).join('\n');

beforeEach(() => {
  jest.clearAllMocks();
  authMock.getAuthWorkspaceId.mockResolvedValue('ws-1');
});

describe('createBlankDesignInputSchema', () => {
  const schema = z.object(createBlankDesignInputSchema);

  it('名前だけで受け付け、前後の空白を落とす', () => {
    expect(schema.parse({ label: '  請求書 ' })).toEqual({ label: '請求書' });
  });

  it.each([
    ['空の名前', { label: '   ' }],
    ['81 文字の名前', { label: 'あ'.repeat(81) }],
    ['名刺など白紙で作れない用紙', { label: 'x', size: 'BUSINESS_CARD' }],
    ['UUID でない requestId', { label: 'x', requestId: 'abc' }],
  ])('%s は拒否する', (_l, input) => {
    expect(schema.safeParse(input).success).toBe(false);
  });
});

describe('handleCreateBlankDesign（PRJ-3-3145）', () => {
  it('作成した designId で open_design_editor の処理を呼び、その結果に作成情報を足して返す', async () => {
    opsMock.createBlankDesign.mockResolvedValue({
      designId: 'design-A',
      version: 1,
      replayed: false,
    });
    const open = jest.fn().mockResolvedValue(openedResult('design-A'));

    const result = await handleCreateBlankDesign(
      { label: '請求書', size: 'A5', isHorizontal: true },
      { open, newRequestId: () => REQUEST_ID },
    );

    expect(opsMock.createBlankDesign).toHaveBeenCalledTimes(1);
    expect(opsMock.createBlankDesign).toHaveBeenCalledWith('ws-1', {
      requestId: REQUEST_ID,
      label: '請求書',
      size: 'A5',
      isHorizontal: true,
    });
    // 開く対象は作ったデザイン（ギャラリーや既存 ID を求めない）
    expect(open).toHaveBeenCalledWith({ designId: 'design-A' });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      view: 'editor',
      designId: 'design-A',
      created: {
        designId: 'design-A',
        version: 1,
        replayed: false,
        requestId: REQUEST_ID,
      },
    });
    expect(textOf(result)).toContain('作成して保存しました');
    expect(textOf(result)).toContain('preview_design_changes');
  });

  it('省略した用紙・向きは API に送らない（既定は API 側の A4 縦）', async () => {
    opsMock.createBlankDesign.mockResolvedValue({
      designId: 'design-A',
      version: 1,
      replayed: false,
    });
    await handleCreateBlankDesign(
      { label: '請求書' },
      {
        open: jest.fn().mockResolvedValue(openedResult('design-A')),
        newRequestId: () => REQUEST_ID,
      },
    );
    expect(opsMock.createBlankDesign).toHaveBeenCalledWith('ws-1', {
      requestId: REQUEST_ID,
      label: '請求書',
    });
  });

  it('再試行で渡された requestId をそのまま使い、replayed なら「新しくは作っていない」と伝える', async () => {
    opsMock.createBlankDesign.mockResolvedValue({
      designId: 'design-A',
      version: 1,
      replayed: true,
    });
    const newRequestId = jest.fn(() => 'should-not-be-used');
    const result = await handleCreateBlankDesign(
      { label: '請求書', requestId: REQUEST_ID },
      {
        open: jest.fn().mockResolvedValue(openedResult('design-A')),
        newRequestId,
      },
    );
    expect(newRequestId).not.toHaveBeenCalled();
    expect(opsMock.createBlankDesign.mock.calls[0][1]).toMatchObject({
      requestId: REQUEST_ID,
    });
    expect(textOf(result)).toContain('新しくは作っていません');
  });

  it.each([
    ['open が error を返した', () => Promise.resolve(openFailed())],
    ['open が throw した', () => Promise.reject(new Error('boom'))],
  ])(
    '%s: isError にせず、作成済みの designId と open_design_editor での再開を返す（作成は 1 回だけ）',
    async (_l, openImpl) => {
      opsMock.createBlankDesign.mockResolvedValue({
        designId: 'design-A',
        version: 1,
        replayed: false,
      });
      const open = jest.fn(openImpl);
      const result = await handleCreateBlankDesign(
        { label: '請求書' },
        { open, newRequestId: () => REQUEST_ID },
      );
      expect(opsMock.createBlankDesign).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledTimes(1);
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        view: 'error',
        designId: 'design-A',
        created: { designId: 'design-A', requestId: REQUEST_ID },
      });
      const text = textOf(result);
      expect(text).toContain('open_design_editor を designId design-A');
      expect(text).toContain('create_blank_design は呼び直さず');
      // widget に出る message にはツール名入りの指示を入れない
      const message = String(result.structuredContent?.['message']);
      expect(message).toContain('作成・保存済み');
      expect(message).not.toMatch(
        /create_blank_design|open_design_editor|list_templates|designs:write/,
      );
    },
  );

  it('作成に失敗したら open を呼ばない', async () => {
    opsMock.createBlankDesign.mockRejectedValue(
      new HttpError(403, 'forbidden'),
    );
    const open = jest.fn();
    const result = await handleCreateBlankDesign(
      { label: '請求書' },
      { open, newRequestId: () => REQUEST_ID },
    );
    expect(open).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      createOutcome: 'not_created',
    });
    expect(result.structuredContent).not.toHaveProperty('requestId');
  });

  it('結果が分からない失敗（タイムアウト）は requestId を返し、同じ requestId での再呼び出しを案内する', async () => {
    opsMock.createBlankDesign.mockRejectedValue(
      new Error('Request timed out after 60000ms'),
    );
    const open = jest.fn();
    const result = await handleCreateBlankDesign(
      { label: '請求書', size: 'B5' },
      { open, newRequestId: () => REQUEST_ID },
    );
    expect(open).not.toHaveBeenCalled();
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      createOutcome: 'unknown',
      requestId: REQUEST_ID,
    });
    expect(textOf(result)).toContain(`同じ requestId（${REQUEST_ID}）`);
    // widget に出る message にはツール名・requestId を入れない（モデル向けの content にだけ書く）
    const message = String(result.structuredContent?.['message']);
    expect(message).toContain('作成されたかを確認できませんでした');
    expect(message).not.toMatch(/create_blank_design|requestId|list_templates/);
    // 2 件目を防げるのは同じ requestId の再送だけなので、利用者には重複しないと言い切らない
    expect(message).not.toContain('2 件できることはありません');
    expect(message).toContain('テンプレート一覧');
    expect(textOf(result)).toContain('用紙 B5');
  });

  it.each([
    [
      '409 REQUEST_REUSED',
      new HttpError(409, 'reused', { code: 'DESIGN_CREATE_REQUEST_REUSED' }),
    ],
    ['再試行の権限不足 403', new HttpError(403, 'role')],
  ])(
    '%s: widget には「前回の同じ依頼で作成済みの可能性」を出す',
    async (_l, err) => {
      opsMock.createBlankDesign.mockRejectedValue(err);
      const result = await handleCreateBlankDesign(
        { label: '請求書', requestId: REQUEST_ID },
        { open: jest.fn() },
      );
      expect(result.structuredContent).toMatchObject({
        createOutcome: 'not_created',
        earlierMayExist: true,
        message:
          '前回の同じ依頼でテンプレートが作成済みの可能性があります。作り直す前に、テンプレート一覧でご確認ください。',
      });
    },
  );

  it('409 PREVIOUS_ATTEMPT_FAILED は「作成されていません」と言い切らず、作りかけの確認を促す', async () => {
    opsMock.createBlankDesign.mockRejectedValue(
      new HttpError(409, 'previous attempt failed', {
        code: 'DESIGN_CREATE_PREVIOUS_ATTEMPT_FAILED',
      }),
    );
    const result = await handleCreateBlankDesign(
      { label: '請求書', requestId: REQUEST_ID },
      { open: jest.fn() },
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      createOutcome: 'not_created',
      earlierMayExist: true,
      message:
        '前回の作成が途中で失敗しました。作りかけのテンプレートが残っていないか、テンプレート一覧でご確認ください。',
    });
    expect(textOf(result)).toContain('list_templates で確認');
  });

  it.each([
    ['designId が無い', { version: 1, replayed: false }],
    ['designId が空', { designId: '', version: 1, replayed: false }],
    ['本文が文字列', 'ok'],
    ['replayed が無い', { designId: 'd1', version: 1 }],
    ['version が無い', { designId: 'd1', replayed: false }],
  ])(
    '2xx でも応答が %s なら open を呼ばず、結果不明として requestId を返す',
    async (_l, response) => {
      opsMock.createBlankDesign.mockResolvedValue(response);
      const open = jest.fn();
      const result = await handleCreateBlankDesign(
        { label: '請求書' },
        { open, newRequestId: () => REQUEST_ID },
      );
      expect(open).not.toHaveBeenCalled();
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        createOutcome: 'unknown',
        requestId: REQUEST_ID,
      });
      expect(textOf(result)).toContain('応答の形が想定と違いました');
      expect(textOf(result)).not.toContain('到達できませんでした');
    },
  );

  it('ワークスペースが紐づかないトークンでは作成を呼ばない', async () => {
    authMock.getAuthWorkspaceId.mockResolvedValue(undefined);
    const open = jest.fn();
    const result = await handleCreateBlankDesign({ label: 'x' }, { open });
    expect(result.isError).toBe(true);
    expect(opsMock.createBlankDesign).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
    // 作成 API に送っていないので、widget に「変更は反映されていません」を出させない
    expect(result.structuredContent).toMatchObject({
      view: 'error',
      createOutcome: 'not_created',
    });
  });

  it('requestId を渡した再試行でワークスペースを解決できないときは、以前の呼び出しの確認を促す', async () => {
    authMock.getAuthWorkspaceId.mockResolvedValue(undefined);
    const result = await handleCreateBlankDesign(
      { label: 'x', requestId: REQUEST_ID },
      { open: jest.fn() },
    );
    expect(opsMock.createBlankDesign).not.toHaveBeenCalled();
    expect(result.structuredContent).toMatchObject({
      createOutcome: 'not_created',
      earlierMayExist: true,
      message:
        '前回の同じ依頼でテンプレートが作成済みの可能性があります。作り直す前に、テンプレート一覧でご確認ください。',
    });
    expect(textOf(result)).toContain(
      `同じ requestId（${REQUEST_ID}）の以前の呼び出し`,
    );
  });
});

describe('markRejectedAsNotCreated', () => {
  it('呼び出しガードの拒否（structuredContent なしの isError）に createOutcome=not_created を付ける', async () => {
    const wrapped = markRejectedAsNotCreated(async () => ({
      content: [
        { type: 'text' as const, text: 'エラー: 有料プランが必要です。' },
      ],
      isError: true,
    }));
    const result = await wrapped({});
    expect(result.structuredContent).toEqual({
      view: 'error',
      message: '有料プランが必要です。',
      createOutcome: 'not_created',
    });
  });

  it('requestId を渡した再試行の拒否は、以前の呼び出しの確認を content と widget の文に足す', async () => {
    const wrapped = markRejectedAsNotCreated(
      async (_input: { requestId?: string }) => ({
        content: [
          { type: 'text' as const, text: 'エラー: 有料プランが必要です。' },
        ],
        isError: true,
      }),
    );
    const result = await wrapped({ requestId: REQUEST_ID });
    expect(result.structuredContent).toMatchObject({
      view: 'error',
      createOutcome: 'not_created',
      earlierMayExist: true,
      message:
        '前回の同じ依頼でテンプレートが作成済みの可能性があります。作り直す前に、テンプレート一覧でご確認ください。',
    });
    const text = result.content
      .map((part) => (part.type === 'text' ? part.text : ''))
      .join('');
    expect(text).toContain('有料プランが必要です。');
    expect(text).toContain('この呼び出しではテンプレートは作成されていません');
    expect(text).toContain(`同じ requestId（${REQUEST_ID}）の以前の呼び出し`);
  });

  it('ハンドラの結果（structuredContent あり）と成功はそのまま返す', async () => {
    const failed = {
      content: [{ type: 'text' as const, text: 'x' }],
      isError: true,
      structuredContent: {
        view: 'error',
        message: 'x',
        createOutcome: 'unknown',
      },
    };
    expect(await markRejectedAsNotCreated(async () => failed)({})).toBe(failed);
    const ok = { content: [{ type: 'text' as const, text: 'ok' }] };
    expect(await markRejectedAsNotCreated(async () => ok)({})).toBe(ok);
  });

  it('ハンドラが投げた例外は付け替えずに投げ直す（作成後に投げた可能性を「作られていない」と言い切らない）', async () => {
    const wrapped = markRejectedAsNotCreated(async () => {
      throw new Error('boom');
    });
    await expect(wrapped({})).rejects.toThrow('boom');
  });
});

function openFailed(): DesignEditorToolResult {
  return {
    content: [
      {
        type: 'text',
        text: 'エラー: 見つかりません。designId を list_templates で確認してください。',
      },
    ],
    structuredContent: {
      view: 'error',
      message:
        '見つかりません。designId を list_templates で確認してください。',
    },
    isError: true,
  };
}

describe('describeCreateError', () => {
  const input = { label: '請求書' };
  it.each([
    [
      'プラン不足の 403',
      new HttpError(403, 'plan', { code: 'DESIGN_AGENT_OPS_PLAN_REQUIRED' }),
      false,
      'テンプレートは作成されていません',
    ],
    ['権限不足の 403', new HttpError(403, 'role'), false, '編集者以上'],
    [
      '409 IN_PROGRESS',
      new HttpError(409, 'busy', { code: 'DESIGN_CREATE_IN_PROGRESS' }),
      true,
      '同じ requestId',
    ],
    [
      '409 REQUEST_REUSED',
      new HttpError(409, 'reused', { code: 'DESIGN_CREATE_REQUEST_REUSED' }),
      false,
      'requestId を省略',
    ],
    [
      '409 PREVIOUS_ATTEMPT_FAILED',
      new HttpError(409, 'failed', {
        code: 'DESIGN_CREATE_PREVIOUS_ATTEMPT_FAILED',
      }),
      false,
      'list_templates',
    ],
    [
      '409 RESULT_DELETED',
      new HttpError(409, 'deleted', { code: 'DESIGN_CREATE_RESULT_DELETED' }),
      false,
      '削除されています',
    ],
    ['400', new HttpError(400, 'bad'), false, '入力が不正'],
    ['429（テンプレート数の上限）', new HttpError(429, 'limit'), false, '拒否'],
    ['500', new HttpError(500, 'oops'), true, '作成されたかは不明'],
    [
      '再認証後の送信の失敗',
      new authMock.AuthRequiredError('再認証が必要です。', 'http', true),
      true,
      '作成されたかは不明',
    ],
    [
      '送信前の認証切れ',
      new authMock.AuthRequiredError('再認証が必要です。', 'http', false),
      false,
      '再認証が必要です。',
    ],
  ])('%s', (_l, err, unknown, phrase) => {
    const result = describeCreateError(err, REQUEST_ID, input);
    expect(result.outcomeUnknown).toBe(unknown);
    expect(result.text).toContain(phrase);
  });
  it.each([
    [
      'プラン不足の 403',
      new HttpError(403, 'plan', { code: 'DESIGN_AGENT_OPS_PLAN_REQUIRED' }),
    ],
    ['権限不足の 403', new HttpError(403, 'role')],
    ['400', new HttpError(400, 'bad')],
    ['429', new HttpError(429, 'limit')],
    [
      '送信前の認証切れ',
      new authMock.AuthRequiredError('再認証が必要です。', 'http', false),
    ],
  ])(
    '%s: requestId を渡した再試行では「作成されていません」と言い切らず、以前の呼び出しの確認を促す',
    (_l, err) => {
      const retried = describeCreateError(err, REQUEST_ID, {
        ...input,
        requestId: REQUEST_ID,
      });
      expect(retried.outcomeUnknown).toBe(false);
      expect(retried.earlierMayExist).toBe(true);
      expect(retried.text).toContain(
        'この呼び出しではテンプレートは作成されていません',
      );
      expect(retried.text).toContain('list_templates で確かめてから');
      // 新しい依頼（requestId 省略）なら以前の呼び出しは無いので、そのまま言い切る
      const fresh = describeCreateError(err, REQUEST_ID, input);
      expect(fresh.earlierMayExist).toBeUndefined();
      expect(fresh.text).toContain('テンプレートは作成されていません');
      expect(fresh.text).not.toContain('以前の呼び出し');
    },
  );

  it('409 REQUEST_REUSED は、その requestId の依頼で作られている可能性を伝え、同じ入力での呼び直しか確認を促す', () => {
    const result = describeCreateError(
      new HttpError(409, 'reused', { code: 'DESIGN_CREATE_REQUEST_REUSED' }),
      REQUEST_ID,
      { ...input, requestId: REQUEST_ID },
    );
    expect(result.earlierMayExist).toBe(true);
    expect(result.text).toContain('作られている可能性があります');
    expect(result.text).toContain('前回と同じ名前・用紙・向きで呼び直す');
    expect(result.text).toContain('list_templates');
  });
});
