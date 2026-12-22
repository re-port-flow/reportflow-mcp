import {
  generatePublicFormPdf,
  getPublicForm,
  InvalidPublicFormUrlError,
  listOwnPublicFormPdfs,
  parsePublicFormUrl,
} from './public-form-client';

jest.mock('./auth', () => ({
  requestWithAuth: jest.fn(
    (fn: (headers: Record<string, string>) => Promise<unknown>) =>
      fn({ Authorization: 'Bearer test-token' }),
  ),
}));

const mockFetch = jest.fn();
global.fetch = mockFetch as unknown as typeof fetch;

const TOKEN = 'a'.repeat(42) + '_';
const ORIGIN = 'http://localhost:3000';

const sent = (): { url: string; init: RequestInit; headers: Headers } => {
  const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
  return { url, init, headers: new Headers(init.headers) };
};

beforeEach(() => jest.clearAllMocks());

describe('parsePublicFormUrl', () => {
  it('公式のオリジンの /forms/#<43 文字> から token を取り出す', () => {
    expect(parsePublicFormUrl(`${ORIGIN}/forms/#${TOKEN}`)).toBe(TOKEN);
  });

  it.each([
    ['URL ではない', 'not a url'],
    ['別ドメイン', `https://evil.example/forms/#${TOKEN}`],
    ['別ポート', `http://localhost:3001/forms/#${TOKEN}`],
    ['別スキーム', `https://localhost:3000/forms/#${TOKEN}`],
    ['認証情報つき', `http://user:pass@localhost:3000/forms/#${TOKEN}`],
    ['公式に見せかけたユーザー名', `${ORIGIN}@evil.example/forms/#${TOKEN}`],
    ['fragment なし', `${ORIGIN}/forms/`],
    ['42 文字', `${ORIGIN}/forms/#${'a'.repeat(42)}`],
    ['44 文字', `${ORIGIN}/forms/#${'a'.repeat(44)}`],
    ['使えない文字', `${ORIGIN}/forms/#${'a'.repeat(42)}.`],
    ['別のパス', `${ORIGIN}/other/#${TOKEN}`],
    ['クエリつき', `${ORIGIN}/forms/?workspaceId=ws#${TOKEN}`],
    ['token がクエリ', `${ORIGIN}/forms/?token=${TOKEN}`],
  ])('%s は断り、文言に入力を含めない', (_label, url) => {
    let error: unknown;
    try {
      parsePublicFormUrl(url);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InvalidPublicFormUrlError);
    expect((error as Error).message).not.toContain(TOKEN);
    expect((error as Error).message).not.toContain('evil');
  });
});

describe('公開フォームの API', () => {
  it('フォームは token を本文で送る（URL に載せない）', async () => {
    const form = { title: '請求書', description: null, example: [] };
    mockFetch.mockResolvedValue(Response.json(form));
    expect(await getPublicForm(TOKEN)).toEqual(form);
    const { url, init, headers } = sent();
    expect(url).toContain('/public/forms/account/form');
    expect(url).not.toContain(TOKEN);
    expect(headers.get('authorization')).toBe('Bearer test-token');
    expect(headers.get('app-key')).toBeTruthy();
    expect(JSON.parse(init.body as string)).toEqual({ formToken: TOKEN });
  });

  const pdf = (headers: Record<string, string> = {}): Response =>
    new Response('%PDF-1.7', {
      headers: { 'Content-Type': 'application/pdf', ...headers },
    });
  const link = {
    'X-Download-Url': 'https://example.com/dl',
    'X-Download-Expires-At': '2026-12-19T01:00:00.000Z',
  };
  const download = {
    url: 'https://example.com/dl',
    expiresAt: '2026-12-19T01:00:00.000Z',
  };

  it('生成は token と params だけを送り、本体とリンクを返す', async () => {
    mockFetch.mockResolvedValue(pdf(link));
    const result = await generatePublicFormPdf(TOKEN, { 宛名: 'A' }, true);
    expect(Buffer.from(result.data!).toString()).toBe('%PDF-1.7');
    expect(result.download).toEqual(download);
    expect(JSON.parse(sent().init.body as string)).toEqual({
      formToken: TOKEN,
      params: { 宛名: 'A' },
    });
    expect(sent().url).not.toContain(TOKEN);
  });

  it('本体が要らないときはリンクだけを返す', async () => {
    mockFetch.mockResolvedValue(pdf(link));
    expect(await generatePublicFormPdf(TOKEN, {}, false)).toEqual({ download });
  });

  it('リンクのヘッダーが欠けていれば download は無い', async () => {
    mockFetch.mockResolvedValue(
      pdf({ 'X-Download-Url': link['X-Download-Url'] }),
    );
    const result = await generatePublicFormPdf(TOKEN, {}, true);
    expect(result.download).toBeUndefined();
  });

  // 本番・STG の CDN は API の 404 を Web アプリの HTML（200）に差し替えることがある
  it('HTML の 200 は、フォームが無い（404）として扱う', async () => {
    mockFetch.mockImplementation(() =>
      Promise.resolve(
        new Response('<!doctype html>', {
          headers: { 'Content-Type': 'text/html' },
        }),
      ),
    );
    for (const call of [
      () => generatePublicFormPdf(TOKEN, {}, true),
      () => generatePublicFormPdf(TOKEN, {}, false),
    ]) {
      await expect(call()).rejects.toMatchObject({ status: 404 });
    }
  });

  it('フォームの取得で JSON でない 200 も、404 として扱う', async () => {
    mockFetch.mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers({ 'Content-Type': 'text/html' }),
      json: () => Promise.reject(new SyntaxError('Unexpected token <')),
    } as unknown as Response);
    await expect(getPublicForm(TOKEN)).rejects.toMatchObject({ status: 404 });
  });

  it('通信の失敗は 404 に変えない', async () => {
    mockFetch.mockRejectedValue(new TypeError('fetch failed'));
    await expect(getPublicForm(TOKEN)).rejects.toThrow('fetch failed');
  });

  it('自分の一覧を返す', async () => {
    const submissions = [{ title: null, createdAt: 'x', download }];
    mockFetch.mockResolvedValue(Response.json({ submissions }));
    expect(await listOwnPublicFormPdfs()).toEqual(submissions);
    expect(sent().url).toContain('/public/forms/account/submissions');
  });
});
