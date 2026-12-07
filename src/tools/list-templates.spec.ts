import {
  EMPTY_LIST_TEMPLATES_NEXT_STEP,
  handleListTemplates,
  LIST_TEMPLATES_NEXT_STEP,
} from './list-templates';

jest.mock('../auth', () => ({
  requestWithAuth: jest.fn((fn: (h: Record<string, string>) => unknown) =>
    fn({ Authorization: 'Bearer test-token' }),
  ),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch;

function mockJsonResponse(data: unknown, status = 200) {
  mockFetch.mockResolvedValue({
    ok: status < 400,
    status,
    statusText: status < 400 ? 'OK' : 'Error',
    json: () => Promise.resolve(data),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
  });
}

describe('handleListTemplates', () => {
  beforeEach(() => jest.clearAllMocks());

  it('正常系: デザイン一覧を返す', async () => {
    const mockData = {
      designs: [
        {
          id: 'design-uuid-1',
          label: '請求書テンプレート',
          latestVersion: 3,
          thumbnail: 'https://example.com/thumb1.png',
          updatedAt: '2026-03-01T00:00:00.000Z',
        },
        {
          id: 'design-uuid-2',
          label: '見積書テンプレート',
          latestVersion: 1,
          thumbnail: 'https://example.com/thumb2.png',
          updatedAt: '2026-02-15T00:00:00.000Z',
        },
      ],
    };
    mockJsonResponse(mockData);

    const result = await handleListTemplates({});

    // PRJ-3-3124 で仕様変更: 上流の値はそのまま返し、次の手順 nextStep を足す。
    expect(result.isError).toBeUndefined();
    expect(JSON.parse(result.content[0].text)).toEqual({
      ...mockData,
      nextStep: LIST_TEMPLATES_NEXT_STEP,
    });
    expect(mockFetch.mock.calls[0][0]).toContain('/v1/file/designs');
  });

  it('1 件以上: nextStep が項目取得 → 生成と、合わないときのギャラリー複製を案内する', async () => {
    mockJsonResponse({
      designs: [{ id: 'd1', label: 'Invoice', latestVersion: 1 }],
    });

    const result = await handleListTemplates({});
    const body = JSON.parse(result.content[0].text);

    expect(body.designs).toEqual([
      { id: 'd1', label: 'Invoice', latestVersion: 1 },
    ]);
    for (const tool of [
      'get_design_parameters',
      'generate_pdf_sync',
      'search_gallery_templates',
      'copy_gallery_template',
    ]) {
      expect(body.nextStep).toContain(tool);
    }
  });

  it('0 件: エラーにせず、ギャラリーからの複製を案内する', async () => {
    mockJsonResponse({ designs: [] });

    const result = await handleListTemplates({});
    const body = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(body.designs).toEqual([]);
    expect(body.nextStep).toBe(EMPTY_LIST_TEMPLATES_NEXT_STEP);
    // 定数との一致だけでなく、0 件固有の説明そのものを確かめる
    expect(body.nextStep).toContain('まだテンプレートがありません');
    expect(body.nextStep).toContain('エラーではありません');
    expect(body.nextStep).toContain('search_gallery_templates');
    expect(body.nextStep).toContain('copy_gallery_template');
    expect(body.nextStep).not.toContain('label で選び');
  });

  it('複製を案内するときは、必要な権限と、使えない原因ごとの案内を添える', async () => {
    for (const designs of [
      [],
      [{ id: 'd1', label: 'Invoice', latestVersion: 1 }],
    ]) {
      mockJsonResponse({ designs });
      const body = JSON.parse((await handleListTemplates({})).content[0].text);
      expect(body.nextStep).toContain('編集者以上の権限が必要');
      // 未認証でも copy_gallery_template は一覧に出ないので、閲覧者と決めつけず先に認証させる
      expect(body.nextStep).toContain('未認証なら、先に認証してください');
      expect(body.nextStep).toContain('authenticate');
      // 拒否の応答（scope 不足の再認可など）があればそちらに従わせる
      expect(body.nextStep).toContain('拒否の応答に再認可や認証の案内があれば');
      // 他のメンバーに頼むのは認証済みの閲覧者のときだけ
      expect(body.nextStep).toContain(
        '認証済みで閲覧者の権限のために使えないときだけ',
      );
      expect(body.nextStep).toContain('管理者に権限の変更を依頼');
    }
  });

  it('designs が配列でない契約外の応答: 0 件と言い切らず、上流の値をそのまま返す', async () => {
    mockJsonResponse({ unexpected: true });

    const result = await handleListTemplates({});
    const body = JSON.parse(result.content[0].text);

    expect(result.isError).toBeUndefined();
    expect(body).toEqual({ unexpected: true });
    expect(body.nextStep).toBeUndefined();
  });

  it('エラー系: APIエラー時にisError=trueを返す', async () => {
    mockFetch.mockRejectedValue(new Error('Network Error'));

    const result = await handleListTemplates({});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('エラー: Network Error');
  });
});
