import { createHash } from 'node:crypto';
import {
  allowedFileHosts,
  CHATGPT_IMAGE_MAX_BYTES,
  ChatGptFileError,
  isDesignImageImportEnabled,
  isImageHandoffProbeEnabled,
  logImageHandoff,
  receiveChatGptImage,
} from './chatgpt-file';

const URL_OK =
  'https://files.oaiusercontent.com/file-1?sig=SECRET-SIGNATURE&se=1';
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('png-body'),
]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

const file = (overrides: Record<string, unknown> = {}) => ({
  download_url: URL_OK,
  file_id: 'file-1',
  ...overrides,
});

const fetchMock = jest.fn();
const codeOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    () => 'ok',
    (err: unknown) => (err instanceof ChatGptFileError ? err.code : err),
  );

describe('receiveChatGptImage (PRJ-3-3371)', () => {
  const realFetch = global.fetch;
  beforeEach(() => {
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
  });
  afterEach(() => {
    global.fetch = realFetch;
  });

  it.each([
    ['PNG', PNG, 'image/png'],
    ['JPEG', JPEG, 'image/jpeg'],
  ])(
    '%s を受け取り、実体と同じバイト列とハッシュを返す',
    async (_l, body, mime) => {
      fetchMock.mockResolvedValue(new Response(body));
      const image = await receiveChatGptImage(file());
      expect(image.mimeType).toBe(mime);
      expect(image.bytes.equals(body)).toBe(true);
      expect(image.sha256).toBe(
        createHash('sha256').update(body).digest('hex'),
      );
      expect(fetchMock).toHaveBeenCalledWith(
        new URL(URL_OK),
        expect.objectContaining({ redirect: 'manual' }),
      );
    },
  );

  it('申告が PNG でも、形式は中身で決める', async () => {
    fetchMock.mockResolvedValue(new Response(JPEG));
    await expect(
      receiveChatGptImage(file({ mime_type: 'image/png' })),
    ).resolves.toMatchObject({ mimeType: 'image/jpeg' });
  });

  it.each([
    ['別のホスト', 'https://example.com/a.png'],
    ['似た名前のホスト', 'https://evil-oaiusercontent.com/a.png'],
    [
      '許可ホストを前に付けた別ホスト',
      'https://files.oaiusercontent.com.evil.test/a',
    ],
    ['http', 'http://files.oaiusercontent.com/a.png'],
    ['ポート指定', 'https://files.oaiusercontent.com:8443/a.png'],
    ['ユーザー情報つき', 'https://files.oaiusercontent.com@evil.test/a.png'],
    ['資格情報つきの許可ホスト', 'https://u:p@files.oaiusercontent.com/a.png'],
    ['メタデータ IP', 'http://169.254.169.254/latest/meta-data'],
    ['file スキーム', 'file:///etc/passwd'],
    ['URL ではない', 'not a url'],
  ])('%s は取得せずに拒否する', async (_l, download_url) => {
    expect(await codeOf(receiveChatGptImage(file({ download_url })))).toBe(
      'host_not_allowed',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('転送は追わない', async () => {
    fetchMock.mockResolvedValue(
      new Response(null, {
        status: 302,
        headers: { Location: 'https://evil.test/' },
      }),
    );
    expect(await codeOf(receiveChatGptImage(file()))).toBe('redirected');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [403, 'expired'],
    [404, 'expired'],
    [410, 'expired'],
    [500, 'fetch_failed'],
  ])('応答 %i は %s', async (status, code) => {
    fetchMock.mockResolvedValue(new Response('x', { status }));
    expect(await codeOf(receiveChatGptImage(file()))).toBe(code);
  });

  it.each([
    ['空', Buffer.alloc(0), 'empty'],
    ['PDF', Buffer.from('%PDF-1.7 ...'), 'document_not_image'],
    ['Office (ZIP)', Buffer.from('PK\u0003\u0004rest'), 'document_not_image'],
    [
      '旧 Office (OLE2)',
      Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1]),
      'document_not_image',
    ],
    ['SVG', Buffer.from('<svg xmlns="x"/>'), 'unsupported_type'],
    ['WebP', Buffer.from('RIFF0000WEBP'), 'unsupported_type'],
  ])('%s の中身は %s として拒否する', async (_l, body, code) => {
    fetchMock.mockResolvedValue(new Response(body));
    expect(
      await codeOf(receiveChatGptImage(file({ mime_type: 'image/png' }))),
    ).toBe(code);
  });

  it('本文の無い応答は空として拒否する', async () => {
    fetchMock.mockResolvedValue(new Response(null));
    expect(await codeOf(receiveChatGptImage(file()))).toBe('empty');
  });

  it('文書と申告されたファイルは取りに行かず、ChatGPT での画像化を案内する', async () => {
    const error = await receiveChatGptImage(
      file({ mime_type: 'application/pdf' }),
    ).catch((e: unknown) => e as Error);
    expect((error as ChatGptFileError).code).toBe('document_not_image');
    expect((error as Error).message).toContain('ChatGPT で PNG の画像にして');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('Content-Length が上限を超えれば読まない。無い・偽っていても読みながら止める', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(PNG, {
        headers: { 'Content-Length': String(CHATGPT_IMAGE_MAX_BYTES + 1) },
      }),
    );
    expect(await codeOf(receiveChatGptImage(file()))).toBe('too_large');

    const chunk = new Uint8Array(1024 * 1024);
    let pulled = 0;
    fetchMock.mockResolvedValueOnce(
      new Response(
        new ReadableStream({
          pull(controller) {
            pulled += 1;
            controller.enqueue(chunk);
          },
        }),
        { headers: { 'Content-Length': '10' } },
      ),
    );
    expect(await codeOf(receiveChatGptImage(file()))).toBe('too_large');
    expect(pulled).toBeLessThan(15);
  });

  it('応答が来ないときは timeout、通信の失敗は fetch_failed で、URL を出さない', async () => {
    fetchMock.mockImplementationOnce(
      (_url: URL, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          // AbortSignal.timeout のタイマーはプロセスを起こし続けないので、待つ間だけ起こしておく
          const keepAlive = setTimeout(() => undefined, 5_000);
          init.signal?.addEventListener('abort', () => {
            clearTimeout(keepAlive);
            reject(new Error('aborted'));
          });
        }),
    );
    expect(await codeOf(receiveChatGptImage(file(), { timeoutMs: 10 }))).toBe(
      'timeout',
    );

    fetchMock.mockRejectedValueOnce(new Error(`failed: ${URL_OK}`));
    const error = await receiveChatGptImage(file()).catch(
      (e: unknown) => e as Error,
    );
    expect((error as ChatGptFileError).code).toBe('fetch_failed');
    expect((error as Error).message).not.toContain('SECRET-SIGNATURE');
  });
});

describe('許可ホストと有効化の設定', () => {
  it('許可ホストは環境変数で変えられ、広すぎる指定だけなら既定に戻る', () => {
    expect(allowedFileHosts({})).toEqual(['oaiusercontent.com']);
    expect(
      allowedFileHosts({
        REPORTFLOW_CHATGPT_FILE_HOSTS: ' Files.Example.com, com,*,, b.test ',
      }),
    ).toEqual(['files.example.com', 'b.test']);
    expect(
      allowedFileHosts({ REPORTFLOW_CHATGPT_FILE_HOSTS: '*,com' }),
    ).toEqual(['oaiusercontent.com']);
  });

  it.each([
    ['staging の既定', { NODE_ENV: 'staging' }, true, true],
    ['production の既定', { NODE_ENV: 'production' }, false, false],
    ['未設定', {}, false, false],
    [
      'production で明示',
      {
        NODE_ENV: 'production',
        REPORTFLOW_DESIGN_IMAGE_IMPORT: '1',
        REPORTFLOW_IMAGE_HANDOFF_PROBE: '1',
      },
      true,
      // 検証ツールは staging の外では有効にできない
      false,
    ],
    [
      'staging で停止',
      {
        NODE_ENV: 'staging',
        REPORTFLOW_DESIGN_IMAGE_IMPORT: '0',
        REPORTFLOW_IMAGE_HANDOFF_PROBE: '0',
      },
      false,
      false,
    ],
  ])('%s: 登録=%s 検証=%s', (_l, env, register, probe) => {
    expect(isDesignImageImportEnabled(env)).toBe(register);
    expect(isImageHandoffProbeEnabled(env)).toBe(probe);
  });

  it('ログは相関 ID・結果・容量の区分だけ', () => {
    const log = jest.spyOn(console, 'log').mockImplementation();
    const MB = 1024 * 1024;
    for (const bytes of [undefined, 1, 2 * MB, 9 * MB]) {
      logImageHandoff('e', { correlationId: 'c', outcome: 'ok', bytes });
    }
    expect(log.mock.calls.map(([line]) => JSON.parse(line as string))).toEqual(
      ['unknown', '<=1MB', '<=5MB', '<=10MB'].map((size) => ({
        event: 'e',
        correlationId: 'c',
        outcome: 'ok',
        size,
      })),
    );
    log.mockRestore();
  });
});
