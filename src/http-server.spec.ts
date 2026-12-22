import request from 'supertest';
import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from '@modelcontextprotocol/server';
import type { Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';
import {
  buildHttpApp,
  isAllowedHost,
  isRejectableOrigin,
  MCP_HTTP_IP_RATE_LIMIT_MAX,
  MCP_HTTP_RATE_LIMIT_MAX,
  MCP_HTTP_RATE_LIMIT_WINDOW_MS,
  parsePort,
  logUnresolvedWorkspaceRole,
  refreshRoleForCalls,
  startHttpServer,
  requiredCapabilitiesOf,
} from './http-server';
import { MCP_RESOURCE_URL, REPORTFLOW_OAUTH_ISSUER_URL } from './config';
import { fixedAuthorization } from './integration/helpers/createTestClient';
import type { WorkspaceAuthorization } from './workspace-role';
import {
  clearProbeFetches,
  PDF_DOWNLOAD_PROBE_IP_RATE_LIMIT_PER_MINUTE,
  probePdfFor,
  recentProbeFetches,
} from './tools/pdf-download-probe';

/**
 * 上流応答モックの本文ストリーム。
 *
 * **`text()` だけのモックにしない。** `callOAuthUpstream` は本文サイズの上限を
 * **実測**で効かせるため `res.body` をストリームで読む。`text()` しか持たない
 * モックは「`body` を持たない応答」という**本番の fetch では起きない形**なので、
 * それに合わせると本文を読む経路そのものを検査しないテストになる。
 *
 * ストリームは 1 度しか読めない。使い回す helper では `mockResolvedValue`
 * ではなく `mockImplementation` で**毎回作る**こと。
 */
const bodyOf = (text: string): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      if (text !== '') controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });

/** 本文の読み取り自体が失敗する応答（中断・通信断の再現）。 */
const failingBodyOf = (err: unknown): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      controller.error(err);
    },
  });

const parseLastSseMessage = (text: string): Record<string, unknown> => {
  const dataLine = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data: '))
    .at(-1);
  expect(dataLine).toBeDefined();
  return JSON.parse(dataLine!.slice('data: '.length)) as Record<
    string,
    unknown
  >;
};

describe('parsePort', () => {
  it('returns undefined when PORT is unset', () => {
    expect(parsePort(undefined)).toBeUndefined();
  });

  it('returns undefined when PORT is an empty string', () => {
    expect(parsePort('')).toBeUndefined();
  });

  it('parses a valid positive integer', () => {
    expect(parsePort('8080')).toBe(8080);
  });

  it('trims surrounding whitespace', () => {
    expect(parsePort(' 8080 ')).toBe(8080);
  });

  it('throws when PORT is not a number', () => {
    expect(() => parsePort('abc')).toThrow(
      'PORT must be an integer in the range 1-65535 (got abc)',
    );
  });

  it('throws when PORT is zero', () => {
    expect(() => parsePort('0')).toThrow(
      'PORT must be an integer in the range 1-65535 (got 0)',
    );
  });

  it('throws when PORT is negative', () => {
    expect(() => parsePort('-1')).toThrow(
      'PORT must be an integer in the range 1-65535 (got -1)',
    );
  });

  it('throws when PORT exceeds 65535', () => {
    expect(() => parsePort('65536')).toThrow(
      'PORT must be an integer in the range 1-65535 (got 65536)',
    );
  });

  it('throws when PORT is a float', () => {
    expect(() => parsePort('8080.5')).toThrow(
      'PORT must be an integer in the range 1-65535 (got 8080.5)',
    );
  });

  it('throws when PORT has trailing non-numeric characters', () => {
    expect(() => parsePort('8080abc')).toThrow(
      'PORT must be an integer in the range 1-65535 (got 8080abc)',
    );
  });
});

describe('isAllowedHost (MCP spec §Security: DNS rebinding 対策)', () => {
  it.each([
    'mcp.re-port-flow.com', // MCP_RESOURCE_URL のホスト (テストは NODE_ENV=test = prod 扱い)
    'mcp.re-port-flow.com:443', // ポート付き表記は hostname 一致で許可 (port-agnostic)
    'MCP.RE-PORT-FLOW.COM', // hostname は大文字小文字非区別 (URL パースで正規化)
    'localhost',
    'localhost:5173',
    '127.0.0.1:3000',
    '[::1]:3000',
  ])('許可: %s', (host) => {
    expect(isAllowedHost(host)).toBe(true);
  });

  it.each([
    'evil.example',
    'evil.example:443',
    'mcp.re-port-flow.com.evil.example', // suffix 偽装
    '10.0.0.1:3000', // ヘルスチェック相当の Host (MCP エンドポイントでは拒否)
    '127.0.0.2', // localhost 系は完全一致のみ
  ])('拒否: %s', (host) => {
    expect(isAllowedHost(host)).toBe(false);
  });

  it('Host 欠落 (undefined) は拒否する', () => {
    expect(isAllowedHost(undefined)).toBe(false);
  });

  it('空文字 / パース不能 Host は拒否する', () => {
    expect(isAllowedHost('')).toBe(false);
    expect(isAllowedHost('bad host name')).toBe(false);
  });
});

describe('isRejectableOrigin (MCP spec §Security: 構造検証のみ)', () => {
  it.each([
    undefined, // Origin を送らないネイティブクライアント
    'null', // sandboxed iframe 等の opaque origin (PRJ-3-1115: 許容に倒す)
    'https://claude.ai',
    'http://localhost:6274', // MCP Inspector
    'http://[::1]:6274', // IPv6 ホストの serialized origin
    'https://example.com:8443', // ポート付き serialized origin
    'chrome-extension://abcdefg', // 拡張ページの fetch が実際に送る serialized origin (非特殊スキーム)
    'capacitor://localhost', // WebView シェルのアプリ内スキーム (denylist 方式のため許可される)
    'https://xn--fiq228c.example', // IDN punycode ホスト
  ])('許可 (拒否しない): %s', (origin) => {
    expect(isRejectableOrigin(origin)).toBe(false);
  });

  it.each([
    '', // present but empty (Node は空値ヘッダーを '' で公開する。欠落 undefined とは区別)
    'http://[invalid', // ブラケット不整合 (raw 文法不一致)
    'not a url',
    // 以下は URL としてはパース可能だが serialized origin (RFC 6454) の形ではない
    'https://example.com/path', // path 付き
    'https://claude.ai/', // 末尾スラッシュ (raw 文法検証のため拒否できる。実ブラウザは送らない)
    'https://user@example.com', // userinfo 付き
    'https://example.com?q=1', // query 付き
    'https://example.com#frag', // fragment 付き
    'data:text/plain,x', // data: URL は origin ではない
    // authority 成分が無い形 (WHATWG パーサーの受理・正規化に依らず拒否)
    'https:example.com', // '://' 無し (パーサーは https://example.com/ に正規化する)
    'foo:', // scheme のみ
    'file:///', // host 空
    // パース中の正規化・空デリミタ除去で成分検査をすり抜ける形 (raw 文法で拒否)
    'https://example.com/.', // dot segment → パーサーは pathname '/' に正規化
    'https://example.com/..',
    'https://example.com/%2e', // %2e = '.' の pct-encode。同上
    'https://@example.com', // 空 userinfo デリミタ
    'https://example.com?', // 空 query デリミタ
    'https://example.com:', // 空 port デリミタ
    'https://example.com:99999', // 文法一致だがポートレンジ外 (new URL が throw)
    // opaque origin にしかなり得ないスキームに `//host` を付けた偽装 (raw 文法には一致する)
    'data://evil',
    'file://evil',
    'javascript://evil',
    'blob://evil',
    'urn://evil', // IANA 登録済み非 authority スキームも同様に拒否
    'tel://evil',
  ])('拒否: %s', (origin) => {
    expect(isRejectableOrigin(origin)).toBe(true);
  });
});

describe('http-server', () => {
  const app = buildHttpApp();

  describe('GET /healthz', () => {
    it('200 OK + status: ok を返す', async () => {
      const res = await request(app).get('/healthz').expect(200);
      expect(res.body).toEqual({ status: 'ok' });
    });
  });

  // PRJ-3-3210: 検証用ダミー PDF の配信は staging だけ
  describe('GET /probe/pdf-download/:name', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    it('staging では固定の 2 つだけを PDF で返す', async () => {
      process.env.NODE_ENV = 'staging';
      // 外から =0 が渡っていても、staging の既定で配信される前提で検証する
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const probeApp = buildHttpApp();
      const res = await request(probeApp)
        .get('/probe/pdf-download/reportflow-probe-invoice-path.pdf')
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on('data', (c: Buffer) => chunks.push(c));
          r.on('end', () => cb(null, Buffer.concat(chunks)));
        })
        .expect(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      // ASCII 名はそのまま filename に入る（保存名から読んだ欄を見分けるため）
      expect(res.headers['content-disposition']).toBe(
        `attachment; filename="reportflow-probe-invoice.pdf"; filename*=UTF-8''reportflow-probe-invoice.pdf`,
      );
      expect(res.headers['cache-control']).toBe('no-store');
      expect((res.body as Buffer).subarray(0, 5).toString()).toBe('%PDF-');

      const ja = await request(probeApp)
        .get('/probe/pdf-download/reportflow-probe-ja-path.pdf')
        .expect(200);
      // 日本語名は filename に別の名前、filename* に日本語名
      expect(ja.headers['content-disposition']).toBe(
        `attachment; filename="reportflow-probe-ja-fallback.pdf"; filename*=UTF-8''${encodeURIComponent('ReportFlow検証_請求書.pdf')}`,
      );

      await request(probeApp).get('/probe/pdf-download/other.pdf').expect(404);
      // 元のファイル名のパスでは配信しない（パスの名前はほかの欄と別）
      await request(probeApp)
        .get('/probe/pdf-download/reportflow-probe-invoice.pdf')
        .expect(404);
    });

    it('取得のログに method を残し、HEAD と GET を区別できる', async () => {
      process.env.NODE_ENV = 'staging';
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const probeApp = buildHttpApp();
        const path = '/probe/pdf-download/reportflow-probe-invoice-path.pdf';
        const head = await request(probeApp).head(path).expect(200);
        // HEAD は本文を送らず大きさだけを返し、本文全体の ETag も計算しない
        expect(head.headers['content-length']).toBe(
          String(probePdfFor('reportflow-probe-invoice.pdf').length),
        );
        expect(head.headers.etag).toBeUndefined();
        await request(probeApp).get(path).expect(200);
        const fetched = logSpy.mock.calls
          .map(([line]) => {
            try {
              return JSON.parse(String(line)) as Record<string, unknown>;
            } catch {
              return null;
            }
          })
          .filter((e) => e?.event === 'pdf_download_probe_fetched');
        expect(fetched.map((e) => e?.method)).toEqual(['HEAD', 'GET']);
        expect(fetched[0]?.name).toBe('reportflow-probe-invoice.pdf');
      } finally {
        logSpy.mockRestore();
      }
    });

    it('詰め物つきの PDF は同時に 2 本までしか返さず、送り終わったら次を受け付ける', async () => {
      process.env.NODE_ENV = 'staging';
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const server = buildHttpApp().listen(0);
      const sockets: Socket[] = [];
      try {
        await new Promise<void>((r) => server.once('listening', () => r()));
        const { port } = server.address() as AddressInfo;
        const path =
          '/probe/pdf-download/reportflow-probe-invoice-path.pdf?kb=20480';
        // 読まない接続を 2 本開き、20MB の応答を送り終わらない状態にする
        for (let i = 0; i < 2; i++) {
          const s = connect(port, '127.0.0.1');
          sockets.push(s);
          await new Promise<void>((r) => s.once('connect', () => r()));
          await new Promise<void>((r) => {
            s.once('data', () => {
              s.pause();
              r();
            });
            s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
          });
        }
        clearProbeFetches();
        const busy = await request(server).get(path);
        expect(busy.status).toBe(503);
        // 断った取得も記録に残す（取りに来ていないのと区別する）
        expect(recentProbeFetches().map((f) => f.status)).toEqual([503]);
        clearProbeFetches();
        // 小さい詰め物でも数える（1MB 未満を並べてもメモリを増やせないように）
        await request(server)
          .get('/probe/pdf-download/reportflow-probe-invoice-path.pdf?kb=1')
          .expect(503);
        // 詰め物の無い PDF は制限しない
        await request(server)
          .get('/probe/pdf-download/reportflow-probe-invoice-path.pdf')
          .expect(200);
        // 接続が切れたら枠が戻る
        sockets.forEach((s) => s.destroy());
        // 枠は応答の close で戻るので、固定の待ち時間ではなく期限つきで取り直す
        let status = 503;
        for (let i = 0; i < 40 && status !== 200; i++) {
          status = (await request(server).get(path)).status;
          if (status !== 200) await new Promise((r) => setTimeout(r, 50));
        }
        expect(status).toBe(200);
      } finally {
        sockets.forEach((s) => s.destroy());
        await new Promise((r) => server.close(() => r(undefined)));
        logSpy.mockRestore();
        clearProbeFetches();
      }
    });

    it('本文を読まずに接続を保つクライアントは、送信の期限で切って枠を戻す', async () => {
      process.env.NODE_ENV = 'staging';
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      const server = buildHttpApp({ probePaddedSendTimeoutMs: 2_000 }).listen(
        0,
      );
      const sockets: Socket[] = [];
      try {
        await new Promise<void>((r) => server.once('listening', () => r()));
        const { port } = server.address() as AddressInfo;
        const path =
          '/probe/pdf-download/reportflow-probe-invoice-path.pdf?kb=20480';
        // 2 本を開いて確かめ終えるまで期限が来ないよう、期限は 2 秒にしてある（並列実行で遅いときの余裕）
        for (let i = 0; i < 2; i++) {
          const s = connect(port, '127.0.0.1');
          sockets.push(s);
          await new Promise<void>((r) => s.once('connect', () => r()));
          await new Promise<void>((r) => {
            s.once('data', () => {
              s.pause();
              r();
            });
            s.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\n\r\n`);
          });
        }
        // 枠の確認は小さい詰め物で行う（20MB を取り直すと、それ自体が期限で切られる）
        const small =
          '/probe/pdf-download/reportflow-probe-invoice-path.pdf?kb=1';
        await request(server).get(small).expect(503);
        // クライアントは読まないまま接続を保つ。サーバーが期限で切ると枠が戻る
        // （一時停止したクライアントには切断が届かないので、サーバー側の枠で確かめる）
        let status = 503;
        // 取り直しは IP の回数上限（60 回/分）に届かない 50 回まで
        for (let i = 0; i < 50 && status !== 200; i++) {
          status = (await request(server).get(small)).status;
          if (status !== 200) await new Promise((r) => setTimeout(r, 200));
        }
        expect(status).toBe(200);
        // 期限で切った 2 本は、200 とは別に 504 として残る（ホストが断ったのと見分けるため）。
        // 2 本は開いた時刻がずれるので、1 本目が切れた時点で上の取り直しが通る。2 本目も出そろうまで待つ
        const timedOut = () =>
          recentProbeFetches().filter((f) => f.status === 504);
        for (let i = 0; i < 50 && timedOut().length < 2; i++) {
          await new Promise((r) => setTimeout(r, 100));
        }
        expect(timedOut().map((f) => f.paddingKb)).toEqual([20480, 20480]);
      } finally {
        sockets.forEach((s) => s.destroy());
        await new Promise((r) => server.close(() => r(undefined)));
        logSpy.mockRestore();
        clearProbeFetches();
      }
    }, 30_000);

    // 60 回の取得を順に送るので、並列実行で遅いときに既定の 5 秒で切られないようにする
    it('同じ IP からの取得回数に上限をかける', async () => {
      process.env.NODE_ENV = 'staging';
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const probeApp = buildHttpApp();
        const path = '/probe/pdf-download/reportflow-probe-invoice-path.pdf';
        for (let i = 0; i < PDF_DOWNLOAD_PROBE_IP_RATE_LIMIT_PER_MINUTE; i++) {
          await request(probeApp).head(path).expect(200);
        }
        clearProbeFetches();
        // 不正な名前は回数に数えない（上限を超えた最初の 1 件を正しい取得に使わせる）
        await request(probeApp)
          .head('/probe/pdf-download/other.pdf')
          .expect(404);
        await request(probeApp).head(path).expect(429);
        await request(probeApp).head(path).expect(429);
        // 断った取得も記録に残す（取りに来ていないのと区別する）。ただし窓ごとに最初の 1 件だけ
        expect(recentProbeFetches().map((f) => f.status)).toEqual([429]);
      } finally {
        logSpy.mockRestore();
        clearProbeFetches();
      }
    }, 30_000);

    it('取得をメモリに記録し（fetch_log 用）、?kb= で大きい PDF を返す', async () => {
      process.env.NODE_ENV = 'staging';
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      clearProbeFetches();
      const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const probeApp = buildHttpApp();
        const path = '/probe/pdf-download/reportflow-probe-invoice-path.pdf';
        const res = await request(probeApp)
          .get(`${path}?kb=32`)
          .set('User-Agent', 'probe-test-agent')
          .buffer(true)
          .parse((r, cb) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => cb(null, Buffer.concat(chunks)));
          })
          .expect(200);
        expect(res.body as Buffer).toEqual(
          probePdfFor('reportflow-probe-invoice.pdf', 32),
        );
        await request(probeApp).get(`${path}?kb=99999`).expect(400);
        await request(probeApp).get(`${path}?kb=abc`).expect(400);
        const fetches = recentProbeFetches();
        expect(fetches).toHaveLength(1);
        expect(fetches[0]).toMatchObject({
          method: 'GET',
          name: 'reportflow-probe-invoice.pdf',
          paddingKb: 32,
          status: 200,
          userAgent: 'probe-test-agent',
        });
      } finally {
        logSpy.mockRestore();
        clearProbeFetches();
      }
    });

    // スイッチの値でルートの登録が変わることを、HTTP の応答で確かめる
    it.each([
      ['staging + =0 は配信しない', 'staging', '0', false],
      ['production + =1 は配信する', 'production', '1', true],
    ] as const)('%s', async (_label, nodeEnv, flag, served) => {
      process.env.NODE_ENV = nodeEnv;
      process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE = flag;
      const res = await request(buildHttpApp()).get(
        '/probe/pdf-download/reportflow-probe-invoice-path.pdf',
      );
      if (served) {
        expect(res.status).toBe(200);
        expect(res.headers['content-type']).toContain('application/pdf');
      } else {
        expect(res.status).toBe(404);
      }
    });

    it('production では配信しない', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.REPORTFLOW_PDF_DOWNLOAD_PROBE;
      const prodApp = buildHttpApp();
      const res = await request(prodApp).get(
        '/probe/pdf-download/reportflow-probe-invoice-path.pdf',
      );
      expect(res.status).not.toBe(200);
    });
  });

  describe('GET /favicon.ico', () => {
    it('200 + image Content-Type + 非空 body を返す', async () => {
      const res = await request(app).get('/favicon.ico').expect(200);
      expect(res.headers['content-type']).toContain('image/');
      expect(res.body.length).toBeGreaterThan(0);
    });

    it('Cache-Control が付与される', async () => {
      const res = await request(app).get('/favicon.ico');
      expect(res.headers['cache-control']).toContain('max-age=');
    });
  });

  describe('GET /favicon.svg', () => {
    it('200 + image/svg+xml を返す', async () => {
      const res = await request(app).get('/favicon.svg').expect(200);
      expect(res.headers['content-type']).toContain('image/svg+xml');
      expect(res.body.length).toBeGreaterThan(0);
    });
  });

  describe('GET /.well-known/oauth-protected-resource', () => {
    it('RFC 9728 形式の Protected Resource Metadata を返す', async () => {
      const res = await request(app)
        .get('/.well-known/oauth-protected-resource')
        .expect(200);
      expect(res.body.resource).toBe(MCP_RESOURCE_URL);
      expect(res.body.authorization_servers).toEqual([MCP_RESOURCE_URL]);
      expect(res.body.bearer_methods_supported).toEqual(['header']);
      expect(res.body.scopes_supported).toEqual(
        expect.arrayContaining(['openid', 'profile', 'pdf:generate']),
      );
    });

    it('Cache-Control が付与される', async () => {
      const res = await request(app).get(
        '/.well-known/oauth-protected-resource',
      );
      expect(res.headers['cache-control']).toContain('no-cache');
    });

    it('pathful endpoint は RFC 9728 の resource と既存 metadata を維持する', async () => {
      const [existing, pathBased] = await Promise.all([
        request(app)
          .get('/.well-known/oauth-protected-resource')
          .expect(200)
          .expect('Content-Type', /application\/json/),
        request(app)
          .get('/.well-known/oauth-protected-resource/mcp')
          .expect(200)
          .expect('Content-Type', /application\/json/),
      ]);

      expect(existing.body.resource).toBe('https://mcp.re-port-flow.com');
      expect(pathBased.body.resource).toBe('https://mcp.re-port-flow.com/mcp');
      const pathlessMetadata = { ...existing.body };
      const pathfulMetadata = { ...pathBased.body };
      delete pathlessMetadata.resource;
      delete pathfulMetadata.resource;
      expect(pathfulMetadata).toEqual(pathlessMetadata);
      expect(pathBased.headers['cache-control']).toContain('no-cache');
    });

    // Claude のコネクタ要件: 401 が指す PRM の resource は接続 URL と完全一致 (PRJ-3-3484)
    it.each(['tools/call', 'prompts/get'])(
      '未認証の %s の 401 は、resource が接続 URL と一致する PRM を指す',
      async (method) => {
        const res = await request(app)
          .post('/mcp')
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method,
            params: { name: 'list_templates', arguments: {} },
          })
          .expect(401);

        const pointer = /resource_metadata="([^"]+)"/.exec(
          res.headers['www-authenticate'] ?? '',
        )?.[1];
        expect(pointer).toBe(
          'https://mcp.re-port-flow.com/.well-known/oauth-protected-resource/mcp',
        );
        const metadata = await request(app)
          .get(new URL(pointer!).pathname)
          .expect(200);
        expect(metadata.body.resource).toBe('https://mcp.re-port-flow.com/mcp');
      },
    );

    // ルートを接続 URL にした既存クライアントには、従来どおりルートの PRM を案内する
    it.each([
      ['/', ''],
      ['/mcp/', '/mcp'],
    ])(
      '%s への未認証の tools/call の 401 は resource_metadata%s を指す',
      async (path, suffix) => {
        const res = await request(app)
          .post(path)
          .set('Content-Type', 'application/json')
          .set('Accept', 'application/json, text/event-stream')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name: 'list_templates', arguments: {} },
          })
          .expect(401);

        expect(res.headers['www-authenticate']).toContain(
          `resource_metadata="https://mcp.re-port-flow.com/.well-known/oauth-protected-resource${suffix}"`,
        );
      },
    );
  });

  describe('GET /robots.txt', () => {
    it('200 + text/plain で MCP サービスのクロール拒否ポリシーを返す', async () => {
      const res = await request(app).get('/robots.txt').expect(200);

      expect(res.headers['content-type']).toContain('text/plain');
      expect(res.text).toBe('User-agent: *\nDisallow: /\n');
    });
  });

  describe('GET /.well-known/oauth-authorization-server', () => {
    it('registration_endpoint を含む AS metadata を返す', async () => {
      const res = await request(app)
        .get('/.well-known/oauth-authorization-server')
        .expect(200);
      expect(res.body.issuer).toBe(MCP_RESOURCE_URL);
      // registration_endpoint は MCP サーバー自身の /register プロキシを指す
      // (issuer と同一ドメインにすることでクライアントのドメインチェックに対応)
      expect(res.body.registration_endpoint).toBe(
        `${MCP_RESOURCE_URL}/register`,
      );
      expect(res.body.authorization_endpoint).toBe(
        `${MCP_RESOURCE_URL}/authorize`,
      );
      expect(res.body.token_endpoint).toBe(`${MCP_RESOURCE_URL}/token`);
      expect(res.body.code_challenge_methods_supported).toContain('S256');
    });

    // Claude が CIMD を選ぶ条件は supported=true と auth method の none の両方 (PRJ-3-3487)
    it('CIMD を広告し、DCR の registration_endpoint も残す', async () => {
      const res = await request(app)
        .get('/.well-known/oauth-authorization-server')
        .expect(200);
      expect(res.body.client_id_metadata_document_supported).toBe(true);
      expect(res.body.token_endpoint_auth_methods_supported).toEqual(['none']);
      expect(res.body.registration_endpoint).toBe(
        `${MCP_RESOURCE_URL}/register`,
      );
    });

    it('Cache-Control が付与される', async () => {
      const res = await request(app).get(
        '/.well-known/oauth-authorization-server',
      );
      expect(res.headers['cache-control']).toContain('no-cache');
    });
  });

  describe('GET /.well-known/openai-apps-challenge (ChatGPT Apps ドメイン所有確認)', () => {
    const KEY = 'OPENAI_APPS_CHALLENGE_TOKEN';
    const original = process.env[KEY];
    afterEach(() => {
      if (original === undefined) delete process.env[KEY];
      else process.env[KEY] = original;
    });

    it('トークン設定時は 200 + text/plain でトークンそのままを返す', async () => {
      process.env[KEY] = 'challenge-token-abc123';
      const res = await request(app)
        .get('/.well-known/openai-apps-challenge')
        .expect(200);
      expect(res.headers['content-type']).toContain('text/plain');
      expect(res.text).toBe('challenge-token-abc123');
    });

    it('前後の空白は trim して返す (改行混入による検証失敗を防ぐ)', async () => {
      process.env[KEY] = '  spaced-token\n';
      const res = await request(app)
        .get('/.well-known/openai-apps-challenge')
        .expect(200);
      expect(res.text).toBe('spaced-token');
    });

    it('Cache-Control が付与される', async () => {
      process.env[KEY] = 'tok';
      const res = await request(app).get('/.well-known/openai-apps-challenge');
      expect(res.headers['cache-control']).toContain('no-cache');
    });

    it('未設定時は 404 + not_found (従来どおり、空ボディで検証を通さない)', async () => {
      delete process.env[KEY];
      const res = await request(app)
        .get('/.well-known/openai-apps-challenge')
        .expect(404);
      expect(res.body).toEqual({ error: 'not_found' });
    });

    it('空文字 / 空白のみは未設定扱いで 404', async () => {
      process.env[KEY] = '   ';
      const res = await request(app)
        .get('/.well-known/openai-apps-challenge')
        .expect(404);
      expect(res.body).toEqual({ error: 'not_found' });
    });
  });

  describe('GET /authorize', () => {
    it.each([
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
    ])('%s の resource を変更せず上流へ渡す', async (metadataPath) => {
      const metadata = await request(app).get(metadataPath).expect(200);
      const res = await request(app)
        .get('/authorize')
        .query({ resource: metadata.body.resource })
        .expect(302);

      const upstream = new URL(res.headers.location);
      expect(upstream.searchParams.getAll('resource')).toEqual([
        metadata.body.resource,
      ]);
    });

    it.each([
      'https://claude.ai/oauth/mcp-oauth-client-metadata',
      'https://claude.ai/oauth/claude-code-client-metadata',
      'https://client.example/meta?a=1&b=%2F',
    ])('CIMD の client_id %s を変えずに上流へ渡す', async (clientId) => {
      const res = await request(app)
        .get(`/authorize?client_id=${encodeURIComponent(clientId)}`)
        .expect(302);
      const upstream = new URL(res.headers.location);
      expect(upstream.searchParams.getAll('client_id')).toEqual([clientId]);
    });

    it('issuer の path prefix (/api/v1) を保持して 302 redirect する', async () => {
      const res = await request(app).get('/authorize').query({
        response_type: 'code',
        client_id: 'claude-ai-mcp',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        state: 'st-1',
        scope: 'openid profile',
        resource: 'https://mcp.re-port-flow.com',
      });
      expect(res.status).toBe(302);
      const loc = res.headers.location ?? '';
      // /api/v1 が drop されないこと (PR #31 で発見した new URL leading slash bug の回帰防止)
      expect(loc).toContain(`${REPORTFLOW_OAUTH_ISSUER_URL}/oauth/authorize`);
      expect(loc).toContain('client_id=claude-ai-mcp');
      expect(loc).toContain('state=st-1');
    });

    // PRJ-3-2694: ChatGPT は `openid profile` だけで来る (2026-11-08 stg 実測)。
    // そのまま渡すと pdf:generate の無い token になり全ツールが 401 になる。
    it('ChatGPT の scope=openid profile に足りない scope を補って上流へ渡す', async () => {
      const res = await request(app)
        .get('/authorize')
        .query({
          response_type: 'code',
          client_id: 'dcr-chatgpt',
          redirect_uri: 'https://chatgpt.com/connector/oauth/abc',
          scope: 'openid profile',
          code_challenge: 'abc',
          code_challenge_method: 'S256',
          resource: `${MCP_RESOURCE_URL}/mcp`,
        })
        .expect(302);
      const upstream = new URL(res.headers.location);
      expect(upstream.searchParams.get('scope')).toBe(
        'openid profile designs:write pdf:generate',
      );
      // scope 以外は変えない
      expect(upstream.searchParams.get('client_id')).toBe('dcr-chatgpt');
      expect(upstream.searchParams.get('redirect_uri')).toBe(
        'https://chatgpt.com/connector/oauth/abc',
      );
      expect(upstream.searchParams.get('code_challenge')).toBe('abc');
      expect(upstream.searchParams.getAll('resource')).toEqual([
        `${MCP_RESOURCE_URL}/mcp`,
      ]);
    });

    it('pdf:generate を持つ要求は designs:write を足さずにそのまま渡す（登録済みの上限を超えさせない）', async () => {
      const res = await request(app)
        .get('/authorize')
        .query({ scope: 'openid profile pdf:generate' })
        .expect(302);
      expect(new URL(res.headers.location).searchParams.get('scope')).toBe(
        'openid profile pdf:generate',
      );
    });

    it('designs:write を持つ要求も pdf:generate を足さずにそのまま渡す', async () => {
      const res = await request(app)
        .get('/authorize')
        .query({ scope: 'openid profile designs:write' })
        .expect(302);
      expect(new URL(res.headers.location).searchParams.get('scope')).toBe(
        'openid profile designs:write',
      );
    });

    it('Claude が送る全 scope はそのまま渡す', async () => {
      const res = await request(app)
        .get('/authorize')
        .query({ scope: 'openid profile designs:write pdf:generate' })
        .expect(302);
      expect(new URL(res.headers.location).searchParams.get('scope')).toBe(
        'openid profile designs:write pdf:generate',
      );
    });

    it('scope が無いときも全 scope を付ける（上流は省略を openid profile と読む）', async () => {
      const res = await request(app)
        .get('/authorize')
        .query({ client_id: 'x' })
        .expect(302);
      expect(
        new URL(res.headers.location).searchParams.getAll('scope'),
      ).toEqual(['openid profile designs:write pdf:generate']);
    });
  });

  describe('POST /token (OAuth token proxy)', () => {
    const realFetch = global.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
      fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
    });
    afterEach(() => {
      global.fetch = realFetch;
    });

    const upstreamOk = (
      body: unknown = { access_token: 'at', token_type: 'Bearer' },
      status = 200,
    ): void => {
      // ストリームは 1 度しか読めないので**呼ばれるたびに作る**。
      fetchMock.mockImplementation(() =>
        Promise.resolve({
          status,
          body: bodyOf(JSON.stringify(body)),
          headers: new Headers({ 'content-type': 'application/json' }),
        }),
      );
    };

    type FetchInit = {
      method: string;
      headers: Record<string, string>;
      body: string;
    };
    const calledUrl = (): string => fetchMock.mock.calls[0][0] as string;
    const sentBody = (): Record<string, unknown> =>
      JSON.parse((fetchMock.mock.calls[0][1] as FetchInit).body) as Record<
        string,
        unknown
      >;
    const sentInit = (): FetchInit => fetchMock.mock.calls[0][1] as FetchInit;

    it.each([
      ['authorization_code', 'form'],
      ['authorization_code', 'json'],
      ['refresh_token', 'form'],
      ['refresh_token', 'json'],
    ])(
      '%s (%s) は pathless / pathful resource を変更せず転送する',
      async (grantType, encoding) => {
        for (const resource of [
          'https://mcp.re-port-flow.com',
          'https://mcp.re-port-flow.com/mcp',
        ]) {
          fetchMock.mockClear();
          upstreamOk();
          await request(app)
            .post('/token')
            .type(encoding)
            .send({
              grant_type: grantType,
              resource,
              ...(grantType === 'refresh_token'
                ? { refresh_token: 'rt' }
                : { code: 'abc', code_verifier: 'verifier' }),
            })
            .expect(200);

          expect(fetchMock).toHaveBeenCalledTimes(1);
          expect(calledUrl()).toBe(
            `${REPORTFLOW_OAUTH_ISSUER_URL}/oauth/token`,
          );
          expect(sentBody().resource).toBe(resource);
          expect(sentBody().grant_type).toBe(grantType);
        }
      },
    );

    it('resource 不一致の invalid_target を書き換えず再試行もしない', async () => {
      const error = {
        error: 'invalid_target',
        error_description: 'resource parameter mismatch (RFC 8707)',
      };
      upstreamOk(error, 400);
      const res = await request(app)
        .post('/token')
        .type('form')
        .send({
          grant_type: 'refresh_token',
          refresh_token: 'rt-for-pathless-resource',
          resource: 'https://mcp.re-port-flow.com/mcp',
        })
        .expect(400);

      expect(res.body).toEqual(error);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(sentBody().resource).toBe('https://mcp.re-port-flow.com/mcp');
    });

    it('form-encoded を JSON に変換し upstream /oauth/token へ転送する', async () => {
      upstreamOk();
      const res = await request(app)
        .post('/token')
        .type('form')
        .send({
          grant_type: 'authorization_code',
          code: 'abc',
          code_verifier: 'verifier',
          redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        })
        .expect(200);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(calledUrl()).toBe(`${REPORTFLOW_OAUTH_ISSUER_URL}/oauth/token`);
      expect(sentInit().method).toBe('POST');
      expect(sentInit().headers['Content-Type']).toBe('application/json');
      const body = sentBody();
      expect(body.grant_type).toBe('authorization_code');
      expect(body.code).toBe('abc');
      expect(res.body.access_token).toBe('at');
    });

    it('application/json はそのまま JSON で転送する', async () => {
      upstreamOk();
      await request(app)
        .post('/token')
        .send({ grant_type: 'refresh_token', refresh_token: 'rt' })
        .expect(200);

      const body = sentBody();
      expect(body.grant_type).toBe('refresh_token');
      expect(body.refresh_token).toBe('rt');
      expect(body).not.toHaveProperty('resource');
    });

    it('JSON 経路でも単一要素 resource 配列はスカラーに正規化する', async () => {
      upstreamOk();
      await request(app)
        .post('/token')
        .send({
          grant_type: 'authorization_code',
          resource: ['https://only.example'],
        })
        .expect(200);

      expect(sentBody().resource).toBe('https://only.example');
    });

    it('repeated resource キーは配列で転送する (RFC 8707)', async () => {
      upstreamOk();
      await request(app)
        .post('/token')
        .type('form')
        .send(
          'grant_type=authorization_code&resource=https://a.example&resource=https://b.example',
        )
        .expect(200);

      expect(sentBody().resource).toEqual([
        'https://a.example',
        'https://b.example',
      ]);
    });

    it('単一 resource はスカラーで転送する (reposts-api は string を期待)', async () => {
      upstreamOk();
      await request(app)
        .post('/token')
        .type('form')
        .send('grant_type=authorization_code&resource=https://only.example')
        .expect(200);

      expect(sentBody().resource).toBe('https://only.example');
    });

    it('Authorization ヘッダがあれば upstream に引き継ぐ', async () => {
      upstreamOk();
      await request(app)
        .post('/token')
        .set('Authorization', 'Basic Y2xpZW50')
        .type('form')
        .send({ grant_type: 'authorization_code' })
        .expect(200);

      expect(sentInit().headers.Authorization).toBe('Basic Y2xpZW50');
    });

    // RFC 6749 §5.1: token を含む応答は `Cache-Control: no-store` が MUST。
    // ヘッダーを自前で組み立てる以上、上流の Cache-Control は写らないので
    // ここが落ちると access_token がキャッシュ制御なしで中間層へ届く。
    it('token 応答に Cache-Control: no-store と Pragma: no-cache を付ける', async () => {
      upstreamOk();
      const res = await request(app)
        .post('/token')
        .type('form')
        .send({ grant_type: 'authorization_code' })
        .expect(200);

      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['pragma']).toBe('no-cache');
    });

    it('upstream のステータスとボディをそのまま透過する (4xx も)', async () => {
      upstreamOk({ error: 'invalid_grant' }, 400);
      const res = await request(app)
        .post('/token')
        .type('form')
        .send({ grant_type: 'authorization_code' })
        .expect(400);

      expect(res.body.error).toBe('invalid_grant');
    });

    it('upstream 通信失敗時は 502 + server_error (ユーザーフレンドリー)', async () => {
      fetchMock.mockRejectedValue(new Error('ECONNREFUSED'));
      const res = await request(app)
        .post('/token')
        .type('form')
        .send({ grant_type: 'authorization_code' })
        .expect(502);

      expect(res.body.error).toBe('server_error');
      expect(res.body.error_description).toBeTruthy();
    });
  });

  describe('POST /register (Dynamic Client Registration proxy)', () => {
    const realFetch = global.fetch;
    let fetchMock: jest.Mock;

    beforeEach(() => {
      fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
    });
    afterEach(() => {
      global.fetch = realFetch;
    });

    it('body を upstream /oauth/register に転送し no-cache を付ける', async () => {
      fetchMock.mockResolvedValue({
        status: 201,
        body: bodyOf(JSON.stringify({ client_id: 'generated-id' })),
        headers: new Headers({ 'content-type': 'application/json' }),
      });

      const res = await request(app)
        .post('/register')
        .send({
          client_name: 'Claude',
          redirect_uris: ['https://claude.ai/api/mcp/auth_callback'],
        })
        .expect(201);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock.mock.calls[0][0]).toBe(
        `${REPORTFLOW_OAUTH_ISSUER_URL}/oauth/register`,
      );
      expect(res.body.client_id).toBe('generated-id');
      // DCR 応答は client_secret / registration_access_token を含み得るので
      // **保存させない** (`no-cache` は保存を許すので足りない)。
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['pragma']).toBe('no-cache');
    });

    // PRJ-3-2694: 上流は DCR の scope をクライアントの上限 (allowed_scopes) にする。
    // 省略・openid profile のまま登録すると、/authorize で補った scope が
    // scope_not_allowed (400) になる。
    it.each([
      ['scope 省略', undefined],
      ['openid profile だけ', 'openid profile'],
    ])(
      '%s の登録は足りない scope を補って上流へ渡す',
      async (_label, scope) => {
        fetchMock.mockResolvedValue({
          status: 201,
          body: bodyOf(JSON.stringify({ client_id: 'dcr-x' })),
          headers: new Headers({ 'content-type': 'application/json' }),
        });
        const registration: Record<string, unknown> = {
          client_name: 'ChatGPT',
          redirect_uris: ['https://chatgpt.com/connector/oauth/abc'],
          ...(scope === undefined ? {} : { scope }),
        };
        await request(app).post('/register').send(registration).expect(201);
        const sent = JSON.parse(
          (fetchMock.mock.calls[0][1] as { body: string }).body,
        ) as Record<string, unknown>;
        expect(sent).toEqual({
          ...registration,
          scope: 'openid profile designs:write pdf:generate',
        });
      },
    );

    it('upstream 通信失敗時は 502 + server_error', async () => {
      fetchMock.mockRejectedValue(new Error('upstream down'));
      const res = await request(app)
        .post('/register')
        .send({ client_name: 'Claude' })
        .expect(502);

      expect(res.body.error).toBe('server_error');
      expect(res.body.error_description).toBeTruthy();
    });
  });

  // ─── Cloudflare Access Service Auth + fail-closed (PRJ-3-1573) ────────────
  // staging の上流は Cloudflare Access の裏に居る。身元 (service token) を
  // 載せないと Access が 302 でログイン画面へ送り、`fetch` の既定がそれを追従して
  // ログイン HTML を 200 として claude.ai へ返していた (2026-09-05 実測: /register
  // が 3 回 200 / 約 36.9 KiB)。ここで固定するのは 2 つ:
  //   1. 2 値が揃うときだけ Access ヘッダーを載せ、外部応答には出さない
  //   2. redirect / 非 JSON 2xx / 空 body / timeout を成功扱いしない
  describe('OAuth proxy の Cloudflare Access Service Auth と fail-closed', () => {
    const realFetch = global.fetch;
    let fetchMock: jest.Mock;
    let errorSpy: jest.SpyInstance;

    // 実発行値ではないダミー。ID は Cloudflare の実物と同じ形 (末尾 `.access`)。
    const DUMMY_CLIENT_ID = 'a1b2c3d4e5f6.access';
    const DUMMY_CLIENT_SECRET = 'dummy-service-token-secret-not-real';
    // Access のログイン画面相当。実測の応答サイズ (36,936 bytes) を再現する。
    const ACCESS_LOGIN_HTML = `<!DOCTYPE html><html><head><title>Sign in</title></head><body>${'x'.repeat(36_800)}</body></html>`;

    type FetchInit = {
      method: string;
      headers: Record<string, string>;
      body: string;
      redirect?: RequestRedirect;
      signal?: AbortSignal;
    };
    const sentInit = (): FetchInit => fetchMock.mock.calls[0][1] as FetchInit;
    const loggedLines = (): string =>
      errorSpy.mock.calls.map((args) => args.join(' ')).join('\n');

    /**
     * 2 値を設定した状態でアプリを組み、**すぐ環境変数を消す**。
     * `buildHttpApp` は生成時に 1 度だけ env を読むので、これで
     * 「staging 相当のアプリ」と「他テストへ漏らさない env」が同時に成立する。
     */
    const buildStagingApp = (): ReturnType<typeof buildHttpApp> => {
      process.env['RF_ACCESS_CLIENT_ID'] = DUMMY_CLIENT_ID;
      process.env['RF_ACCESS_CLIENT_SECRET'] = DUMMY_CLIENT_SECRET;
      try {
        return buildHttpApp();
      } finally {
        delete process.env['RF_ACCESS_CLIENT_ID'];
        delete process.env['RF_ACCESS_CLIENT_SECRET'];
      }
    };

    const upstream = (init: {
      status: number;
      contentType?: string | null;
      text?: string;
    }): void => {
      // ストリームは 1 度しか読めないので**呼ばれるたびに作る**。
      fetchMock.mockImplementation(() =>
        Promise.resolve({
          status: init.status,
          body: bodyOf(init.text ?? ''),
          headers: new Headers(
            init.contentType === null || init.contentType === undefined
              ? {}
              : { 'content-type': init.contentType },
          ),
        }),
      );
    };

    beforeEach(() => {
      fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      global.fetch = realFetch;
      errorSpy.mockRestore();
      delete process.env['RF_ACCESS_CLIENT_ID'];
      delete process.env['RF_ACCESS_CLIENT_SECRET'];
    });

    // ── UT1: 両方未設定 (production 相当) ──────────────────────────────────
    it.each([
      ['/register', { client_name: 'Claude' }, 201, { client_id: 'generated' }],
      [
        '/token',
        { grant_type: 'refresh_token', refresh_token: 'rt' },
        200,
        { access_token: 'at', token_type: 'Bearer' },
      ],
    ] as const)(
      '2 値未設定なら %s の上流 fetch に Access ヘッダーを付けない',
      async (path, body, status, upstreamBody) => {
        upstream({
          status,
          contentType: 'application/json',
          text: JSON.stringify(upstreamBody),
        });
        // describe 冒頭の `app` は env 未設定で生成済み (= production 相当)。
        await request(app).post(path).send(body).expect(status);

        const headers = sentInit().headers;
        expect(headers['CF-Access-Client-Id']).toBeUndefined();
        expect(headers['CF-Access-Client-Secret']).toBeUndefined();
      },
    );

    // ── UT2: 両方設定 (staging 相当) ──────────────────────────────────────
    it.each([
      ['/register', { client_name: 'Claude' }, 201, { client_id: 'generated' }],
      [
        '/token',
        { grant_type: 'refresh_token', refresh_token: 'rt' },
        200,
        { access_token: 'at', token_type: 'Bearer' },
      ],
    ] as const)(
      '2 値設定なら %s の上流 fetch に CF-Access-Client-Id/Secret を付ける',
      async (path, body, status, upstreamBody) => {
        upstream({
          status,
          contentType: 'application/json',
          text: JSON.stringify(upstreamBody),
        });
        const res = await request(buildStagingApp())
          .post(path)
          .send(body)
          .expect(status);

        expect(sentInit().headers['CF-Access-Client-Id']).toBe(DUMMY_CLIENT_ID);
        expect(sentInit().headers['CF-Access-Client-Secret']).toBe(
          DUMMY_CLIENT_SECRET,
        );
        // **外部応答に出さない** (ヘッダーも本文も)。
        expect(JSON.stringify(res.headers)).not.toContain(DUMMY_CLIENT_ID);
        expect(JSON.stringify(res.headers)).not.toContain(DUMMY_CLIENT_SECRET);
        expect(res.text).not.toContain(DUMMY_CLIENT_ID);
        expect(res.text).not.toContain(DUMMY_CLIENT_SECRET);
      },
    );

    it('クライアントが送った CF-Access-* ヘッダーで上書きされない', async () => {
      upstream({
        status: 201,
        contentType: 'application/json',
        text: JSON.stringify({ client_id: 'generated' }),
      });
      await request(buildStagingApp())
        .post('/register')
        .set('CF-Access-Client-Id', 'attacker.access')
        .set('CF-Access-Client-Secret', 'attacker-secret')
        .send({ client_name: 'Claude' })
        .expect(201);

      expect(sentInit().headers['CF-Access-Client-Id']).toBe(DUMMY_CLIENT_ID);
      expect(sentInit().headers['CF-Access-Client-Secret']).toBe(
        DUMMY_CLIENT_SECRET,
      );
    });

    it('Authorization を引き継ぐ /token でも Access ヘッダーが勝つ', async () => {
      upstream({
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({ access_token: 'at' }),
      });
      await request(buildStagingApp())
        .post('/token')
        .set('Authorization', 'Basic Y2xpZW50')
        .type('form')
        .send({ grant_type: 'authorization_code' })
        .expect(200);

      expect(sentInit().headers.Authorization).toBe('Basic Y2xpZW50');
      expect(sentInit().headers['CF-Access-Client-Id']).toBe(DUMMY_CLIENT_ID);
    });

    // ── UT3 / UT4: 片方だけ (fail-fast) ──────────────────────────────────
    it.each([
      ['Client ID のみ', 'RF_ACCESS_CLIENT_ID', DUMMY_CLIENT_ID],
      ['Client Secret のみ', 'RF_ACCESS_CLIENT_SECRET', DUMMY_CLIENT_SECRET],
    ])('%s の設定ではアプリ生成が失敗する', (_label, envName, value) => {
      process.env[envName] = value;
      let caught: unknown;
      try {
        buildHttpApp();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(Error);
      // 値そのものは例外へ入れない (Cloudflare Workers Logs に残る)。
      expect((caught as Error).message).not.toContain(value);
    });

    // ── UT7: 302 (Access ログイン画面へのリダイレクト) ────────────────────
    it.each(['/register', '/token'] as const)(
      '%s: 上流 302 は追従せず 502 の OAuth JSON エラーにする',
      async (path) => {
        const loginUrl =
          'https://monepla.cloudflareaccess.com/cdn-cgi/access/login/stg.re-port-flow.com';
        fetchMock.mockResolvedValue({
          status: 302,
          body: bodyOf(ACCESS_LOGIN_HTML),
          headers: new Headers({
            location: loginUrl,
            'content-type': 'text/html',
          }),
        });

        const res = await request(buildStagingApp())
          .post(path)
          .send({ client_name: 'Claude', grant_type: 'authorization_code' })
          .expect(502);

        expect(res.body.error).toBe('server_error');
        expect(res.body.error_description).toBeTruthy();
        // Location も HTML もクライアントへ漏らさない。
        expect(res.text).not.toContain(loginUrl);
        expect(res.text).not.toContain('<!DOCTYPE html');
        // redirect を自動追従しない指定になっていること (直接原因の固定)。
        expect(sentInit().redirect).toBe('manual');
      },
    );

    // 読み残しの解放に失敗しても、**確定した理由を塗り替えない**。
    // ここで例外が漏れると `redirect` が `network_error` に化け、
    // Cloudflare Workers Logs の `rejection=` が原因を指さなくなる。
    it('読み残しの cancel が失敗しても rejection=redirect のまま 502 にする', async () => {
      fetchMock.mockResolvedValue({
        status: 302,
        body: { cancel: () => Promise.reject(new Error('cancel failed')) },
        headers: new Headers({
          location: 'https://monepla.cloudflareaccess.com/login',
          'content-type': 'text/html',
        }),
      });

      const res = await request(buildStagingApp())
        .post('/register')
        .send({ client_name: 'Claude' })
        .expect(502);

      expect(res.body.error).toBe('server_error');
      expect(loggedLines()).toContain('rejection=redirect');
      expect(loggedLines()).not.toContain('rejection=network_error');
    });

    // ── UT8: 200 text/html (約 36.9 KiB) ────────────────────────────────
    it.each(['/register', '/token'] as const)(
      '%s: 上流 200 + text/html (Access ログイン HTML) を成功扱いしない',
      async (path) => {
        upstream({
          status: 200,
          contentType: 'text/html; charset=utf-8',
          text: ACCESS_LOGIN_HTML,
        });

        const res = await request(buildStagingApp())
          .post(path)
          .send({ client_name: 'Claude', grant_type: 'authorization_code' })
          .expect(502);

        expect(res.body.error).toBe('server_error');
        expect(res.text).not.toContain('<!DOCTYPE html');
        expect(res.text.length).toBeLessThan(1_000);
      },
    );

    // ── UT9 / UT10: 不正 JSON / 空 body / 必須項目欠落 ────────────────────
    it.each([
      ['壊れた JSON', 'application/json', '{"client_id":'],
      ['空 body', 'application/json', ''],
      ['オブジェクトでない JSON', 'application/json', 'null'],
      ['必須項目なし', 'application/json', '{"foo":"bar"}'],
      ['Content-Type なし + 非 JSON', null, 'plain text'],
    ])(
      '/register: 上流 200 + %s は 502 にする',
      async (_label, contentType, text) => {
        upstream({ status: 200, contentType, text });
        const res = await request(buildStagingApp())
          .post('/register')
          .send({ client_name: 'Claude' })
          .expect(502);
        expect(res.body.error).toBe('server_error');
      },
    );

    it.each([
      ['壊れた JSON', 'application/json', '{"access_token":'],
      ['空 body', 'application/json', ''],
      ['必須項目 (access_token) なし', 'application/json', '{"foo":"bar"}'],
    ])(
      '/token: 上流 200 + %s は 502 にする',
      async (_label, contentType, text) => {
        upstream({ status: 200, contentType, text });
        const res = await request(buildStagingApp())
          .post('/token')
          .type('form')
          .send({ grant_type: 'authorization_code' })
          .expect(502);
        expect(res.body.error).toBe('server_error');
      },
    );

    // ── UT11: 正規 4xx は維持 / 非 JSON 4xx は転送しない ──────────────────
    it('/token: 正規 4xx OAuth JSON エラーは status と本文を維持する', async () => {
      upstream({
        status: 400,
        contentType: 'application/json',
        text: JSON.stringify({
          error: 'invalid_grant',
          error_description: 'code expired',
        }),
      });
      const res = await request(buildStagingApp())
        .post('/token')
        .type('form')
        .send({ grant_type: 'authorization_code' })
        .expect(400);

      expect(res.body.error).toBe('invalid_grant');
      expect(res.body.error_description).toBe('code expired');
    });

    it('/register: 4xx の HTML 本文は転送せず 502 にする', async () => {
      upstream({
        status: 403,
        contentType: 'text/html',
        text: ACCESS_LOGIN_HTML,
      });
      const res = await request(buildStagingApp())
        .post('/register')
        .send({ client_name: 'Claude' })
        .expect(502);

      expect(res.body.error).toBe('server_error');
      expect(res.text).not.toContain('<!DOCTYPE html');
    });

    // ── UT12: timeout / network error ────────────────────────────────────
    it('上流 timeout は 502 + rejection=timeout でログする', async () => {
      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      fetchMock.mockRejectedValue(timeoutErr);

      const res = await request(buildStagingApp())
        .post('/register')
        .send({ client_name: 'Claude' })
        .expect(502);

      expect(res.body.error).toBe('server_error');
      expect(loggedLines()).toContain('rejection=timeout');
      // タイムアウト指定が実際に fetch へ渡っていること。
      expect(sentInit().signal).toBeInstanceOf(AbortSignal);
    });

    it('上流 network error は 502 + rejection=network_error でログする', async () => {
      fetchMock.mockRejectedValue(new TypeError('fetch failed'));

      await request(buildStagingApp())
        .post('/token')
        .type('form')
        .send({ grant_type: 'authorization_code' })
        .expect(502);

      expect(loggedLines()).toContain('rejection=network_error');
    });

    it('上流応答の読み取りが予期せず失敗しても 502 で閉じる', async () => {
      // `headers.get` が投げる = callOAuthUpstream が想定していない失敗。
      // ハンドラ側の最終 catch が 502 を返すことを固定する。
      fetchMock.mockResolvedValue({
        status: 200,
        body: bodyOf('{}'),
        headers: {
          get: (): string => {
            throw new Error('boom');
          },
        },
      });

      const res = await request(buildStagingApp())
        .post('/register')
        .send({ client_name: 'Claude' })
        .expect(502);
      expect(res.body.error).toBe('server_error');
    });

    it('body の読み取りが中断された場合も 502 にする', async () => {
      const abortErr = new Error('aborted');
      abortErr.name = 'AbortError';
      // 本文ストリームそのものを error 状態にする（実際の中断と同じ形）。
      fetchMock.mockResolvedValue({
        status: 200,
        body: failingBodyOf(abortErr),
        headers: new Headers({ 'content-type': 'application/json' }),
      });

      await request(buildStagingApp())
        .post('/register')
        .send({ client_name: 'Claude' })
        .expect(502);
      expect(loggedLines()).toContain('rejection=timeout');
    });

    // ── UT13: 秘密がログへ出ない ─────────────────────────────────────────
    it('ログに Client ID / Secret / Authorization / token / 上流 HTML を出さない', async () => {
      const stagingApp = buildStagingApp();
      const cases: (() => void)[] = [
        () =>
          fetchMock.mockResolvedValue({
            status: 302,
            body: bodyOf(ACCESS_LOGIN_HTML),
            headers: new Headers({
              location: 'https://monepla.cloudflareaccess.com/login',
              'content-type': 'text/html',
            }),
          }),
        () =>
          fetchMock.mockResolvedValue({
            status: 200,
            body: bodyOf(ACCESS_LOGIN_HTML),
            headers: new Headers({ 'content-type': 'text/html' }),
          }),
        () => fetchMock.mockRejectedValue(new TypeError('fetch failed')),
      ];

      for (const arrange of cases) {
        arrange();
        await request(stagingApp)
          .post('/token')
          .set('Authorization', 'Basic c2VjcmV0LWNsaWVudC1hdXRo')
          .type('form')
          .send({
            grant_type: 'authorization_code',
            code: 'super-secret-auth-code',
            code_verifier: 'super-secret-verifier',
          })
          .expect(502);
      }

      const logged = loggedLines();
      expect(logged).not.toContain(DUMMY_CLIENT_ID);
      expect(logged).not.toContain(DUMMY_CLIENT_SECRET);
      expect(logged).not.toContain('Basic c2VjcmV0LWNsaWVudC1hdXRo');
      expect(logged).not.toContain('super-secret-auth-code');
      expect(logged).not.toContain('super-secret-verifier');
      expect(logged).not.toContain('<!DOCTYPE html');
      expect(logged).not.toContain('cloudflareaccess.com');
      // 代わりに切り分けに要る分類だけが出ている。
      expect(logged).toContain('endpoint=token');
      expect(logged).toContain('path=/api/v1/oauth/token');
      expect(logged).toContain('rejection=redirect');
      expect(logged).toContain('rejection=non_json_content_type');
      expect(logged).toContain('rejection=network_error');
    });

    it('上流の Content-Type に改行を混ぜられてもログ行を分断されない', async () => {
      // ヘッダー値経由のログ注入。Node の Headers は制御文字を拒否するため
      // 分類関数側と同じ経路 (mock オブジェクト) で直接与える。
      fetchMock.mockResolvedValue({
        status: 200,
        body: bodyOf('not json'),
        headers: {
          get: (): string => 'text/html\nrejection=forged path=/spoofed',
        },
      });

      await request(buildStagingApp())
        .post('/register')
        .send({ client_name: 'Claude' })
        .expect(502);

      const logged = loggedLines();
      expect(logged).not.toContain('\nrejection=forged');
      expect(logged).toContain('rejection=non_json_content_type');
    });
  });

  describe('GET /userinfo (UserInfo proxy)', () => {
    const realFetch = global.fetch;
    let fetchMock: jest.Mock;
    let errorSpy: jest.SpyInstance;

    // 実発行値ではないダミー。
    const DUMMY_CLIENT_ID = 'a1b2c3d4e5f6.access';
    const DUMMY_CLIENT_SECRET = 'dummy-service-token-secret-not-real';

    type FetchInit = {
      method: string;
      headers: Record<string, string>;
      body?: string;
      redirect?: RequestRedirect;
    };
    const calledUrl = (): string => fetchMock.mock.calls[0][0] as string;
    const sentInit = (): FetchInit => fetchMock.mock.calls[0][1] as FetchInit;

    const upstream = (init: {
      status: number;
      contentType?: string;
      text: string;
    }): void => {
      fetchMock.mockImplementation(() =>
        Promise.resolve({
          status: init.status,
          body: bodyOf(init.text),
          headers: new Headers(
            init.contentType ? { 'content-type': init.contentType } : {},
          ),
        }),
      );
    };

    const buildStagingApp = (): ReturnType<typeof buildHttpApp> => {
      process.env['RF_ACCESS_CLIENT_ID'] = DUMMY_CLIENT_ID;
      process.env['RF_ACCESS_CLIENT_SECRET'] = DUMMY_CLIENT_SECRET;
      try {
        return buildHttpApp();
      } finally {
        delete process.env['RF_ACCESS_CLIENT_ID'];
        delete process.env['RF_ACCESS_CLIENT_SECRET'];
      }
    };

    beforeEach(() => {
      fetchMock = jest.fn();
      global.fetch = fetchMock as unknown as typeof fetch;
      errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => {
      global.fetch = realFetch;
      errorSpy.mockRestore();
    });

    it('上流 /oauth/userinfo へ GET で Bearer をそのまま転送し、応答を no-store で返す', async () => {
      const claims = { sub: 'user-1', email: 'user@example.test' };
      upstream({
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify(claims),
      });

      const res = await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer at-123')
        .expect(200);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(calledUrl()).toBe(`${REPORTFLOW_OAUTH_ISSUER_URL}/oauth/userinfo`);
      expect(sentInit().method).toBe('GET');
      expect(sentInit().headers.Authorization).toBe('Bearer at-123');
      // GET に本文・Content-Type を付けない。
      expect(sentInit().body).toBeUndefined();
      expect(sentInit().headers['Content-Type']).toBeUndefined();
      // Access のログイン画面へのリダイレクトを追従しない。
      expect(sentInit().redirect).toBe('manual');
      expect(res.body).toEqual(claims);
      expect(res.headers['content-type']).toMatch(/^application\/json/);
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('production 相当 (2 値未設定) では Access ヘッダーを付けない', async () => {
      upstream({
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({ sub: 'user-1' }),
      });
      await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer at')
        .expect(200);

      expect(sentInit().headers['CF-Access-Client-Id']).toBeUndefined();
      expect(sentInit().headers['CF-Access-Client-Secret']).toBeUndefined();
    });

    it('staging 相当 (2 値設定) では Access ヘッダーを付け、クライアントの CF-Access-* で上書きされず、応答に出さない', async () => {
      upstream({
        status: 200,
        contentType: 'application/json',
        text: JSON.stringify({ sub: 'user-1' }),
      });
      const res = await request(buildStagingApp())
        .get('/userinfo')
        .set('Authorization', 'Bearer at')
        .set('CF-Access-Client-Id', 'attacker.access')
        .set('CF-Access-Client-Secret', 'attacker-secret')
        .expect(200);

      expect(sentInit().headers.Authorization).toBe('Bearer at');
      expect(sentInit().headers['CF-Access-Client-Id']).toBe(DUMMY_CLIENT_ID);
      expect(sentInit().headers['CF-Access-Client-Secret']).toBe(
        DUMMY_CLIENT_SECRET,
      );
      expect(JSON.stringify(res.headers)).not.toContain(DUMMY_CLIENT_SECRET);
      expect(res.text).not.toContain(DUMMY_CLIENT_SECRET);
    });

    it('上流の 401 (JSON) は status と本文をそのまま返す', async () => {
      const error = { error: 'invalid_token' };
      upstream({
        status: 401,
        contentType: 'application/json',
        text: JSON.stringify(error),
      });
      const res = await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer expired')
        .expect(401);
      expect(res.body).toEqual(error);
    });

    it('Bearer の無い要求も上流の判定に任せ、Authorization を作らない', async () => {
      upstream({
        status: 401,
        contentType: 'application/json',
        text: JSON.stringify({ error: 'invalid_token' }),
      });
      await request(app).get('/userinfo').expect(401);
      expect(sentInit().headers.Authorization).toBeUndefined();
    });

    const upstreamWithHeaders = (
      status: number,
      headers: Record<string, string>,
      text: string,
    ): void => {
      fetchMock.mockImplementation(() =>
        Promise.resolve({
          status,
          body: bodyOf(text),
          headers: new Headers(headers),
        }),
      );
    };
    const CHALLENGE =
      'Bearer error="invalid_token", error_description="The access token expired"';

    it('上流 401 (JSON) の WWW-Authenticate を中継する', async () => {
      upstreamWithHeaders(
        401,
        { 'content-type': 'application/json', 'www-authenticate': CHALLENGE },
        JSON.stringify({ error: 'invalid_token' }),
      );
      const res = await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer expired')
        .expect(401);
      expect(res.headers['www-authenticate']).toBe(CHALLENGE);
      expect(res.body).toEqual({ error: 'invalid_token' });
    });

    it('本文の無い 401 (RFC 6750 §3) は 502 にせず、WWW-Authenticate だけで返す', async () => {
      upstreamWithHeaders(401, { 'www-authenticate': CHALLENGE }, '');
      const res = await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer expired')
        .expect(401);
      expect(res.headers['www-authenticate']).toBe(CHALLENGE);
      expect(res.text).toBe('');
      expect(res.headers['cache-control']).toBe('no-store');
    });

    it('403 (scope 不足) の WWW-Authenticate も中継する', async () => {
      const insufficient = 'Bearer error="insufficient_scope", scope="openid"';
      upstreamWithHeaders(
        403,
        {
          'content-type': 'application/json',
          'www-authenticate': insufficient,
        },
        JSON.stringify({ error: 'insufficient_scope' }),
      );
      const res = await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer at')
        .expect(403);
      expect(res.headers['www-authenticate']).toBe(insufficient);
    });

    it('200 の WWW-Authenticate は中継しない (401 / 403 だけ)', async () => {
      upstreamWithHeaders(
        200,
        { 'content-type': 'application/json', 'www-authenticate': CHALLENGE },
        JSON.stringify({ sub: 'user-1' }),
      );
      const res = await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer at')
        .expect(200);
      expect(res.headers['www-authenticate']).toBeUndefined();
    });

    it('本文の無い 401 の透過は /userinfo だけ。/token では従来どおり 502', async () => {
      upstreamWithHeaders(401, { 'www-authenticate': CHALLENGE }, '');
      await request(app)
        .post('/token')
        .send({ grant_type: 'refresh_token', refresh_token: 'rt' })
        .expect(502);
    });

    it('本文の無い 403 は /userinfo でも 502 (透過するのは 401 だけ)', async () => {
      upstreamWithHeaders(403, { 'www-authenticate': CHALLENGE }, '');
      await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer at')
        .expect(502);
    });

    it('上流 302 (Access のログイン画面) は追従せず 502 にする', async () => {
      upstream({
        status: 302,
        contentType: 'text/html',
        text: '<html></html>',
      });
      const res = await request(app)
        .get('/userinfo')
        .set('Authorization', 'Bearer at')
        .expect(502);
      expect(res.text).not.toContain('<html>');
    });

    it.each([
      ['sub が無い 200', 'application/json', JSON.stringify({ email: 'a@b' })],
      ['HTML の 200', 'text/html', '<!DOCTYPE html><html></html>'],
    ])(
      '%s は成功として返さず 502 にする',
      async (_label, contentType, text) => {
        upstream({ status: 200, contentType, text });
        await request(app)
          .get('/userinfo')
          .set('Authorization', 'Bearer at')
          .expect(502);
      },
    );
  });

  describe('POST /mcp 認可ガード', () => {
    // PROTECTED_METHODS 全要素を Bearer 無しで叩くと 401 になることを回帰固定する。
    // resources/list/read は未認証時にも静的 public resource を公開するため、
    // この一覧には含めない。workspace resource は capability filtering 側で保護する。
    const PROTECTED_METHODS = ['tools/call', 'prompts/get'] as const;
    it.each(PROTECTED_METHODS)(
      '保護対象メソッド %s を Bearer 無しで叩くと 401 + WWW-Authenticate',
      async (method) => {
        const res = await request(app)
          .post('/mcp')
          .set('Accept', 'application/json, text/event-stream')
          .send({ jsonrpc: '2.0', id: 1, method, params: {} })
          .expect(401);
        expect(res.headers['www-authenticate']).toContain('Bearer');
        expect(res.headers['www-authenticate']).toContain(
          '/.well-known/oauth-protected-resource',
        );
        expect(res.body.error).toBe('invalid_token');
      },
    );

    // 公開ギャラリーのツールも未認証の実行は 401。ツール定義の securitySchemes が
    // oauth2 だけなのは、この動作に合わせたもの (PRJ-3-3341)。
    it.each(['search_gallery_templates', 'get_gallery_template'])(
      '公開ギャラリーのツール %s も Bearer 無しの tools/call は 401',
      async (name) => {
        const res = await request(app)
          .post('/mcp')
          .set('Accept', 'application/json, text/event-stream')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: { query: 'x', slug: 'x' } },
          })
          .expect(401);
        expect(res.headers['www-authenticate']).toContain('Bearer');
      },
    );

    it('保護対象メソッド (tools/call) を Bearer 無しで叩くと 401 + WWW-Authenticate', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_templates', arguments: {} },
        })
        .expect(401);

      expect(res.headers['www-authenticate']).toContain('Bearer');
      expect(res.headers['www-authenticate']).toContain(
        '/.well-known/oauth-protected-resource',
      );
      expect(res.body.error).toBe('invalid_token');
      // PRJ-3-2694: 要求すべき scope を challenge で伝える
      expect(res.headers['www-authenticate']).toContain(
        'scope="openid profile designs:write pdf:generate"',
      );
    });

    it('保護対象メソッドを Bearer 有りで叩くと 401 にはならない (上流処理は別問題)', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Authorization', 'Bearer dummy-token')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_templates', arguments: {} },
        });
      // 401 で弾かれていなければ HTTP 認可ガードの責務は果たしている。
      // (MCP transport 側の処理結果は本テストのスコープ外)
      expect(res.status).not.toBe(401);
    });

    it('未認証の resources/list は静的 public resource を返す', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send({ jsonrpc: '2.0', id: 3, method: 'resources/list', params: {} })
        .expect(200);
      const message = parseLastSseMessage(res.text) as {
        result?: { resources?: Array<{ uri: string }> };
      };
      const uris = (message.result?.resources ?? []).map(
        (resource) => resource.uri,
      );
      expect(uris).toContain('reportflow://server-info');
      expect(uris).toContain('reportflow://errors');
      expect(uris).not.toContain('reportflow://designs');
      expect(uris).not.toContain('reportflow://designs/d1/parameters');
    });

    it('未認証の静的 resources/read は 200 を返す', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          id: 4,
          method: 'resources/read',
          params: { uri: 'reportflow://server-info' },
        })
        .expect(200);
      const message = parseLastSseMessage(res.text) as {
        result?: {
          contents?: Array<{
            uri: string;
            mimeType?: string;
            text: string;
          }>;
        };
      };
      const contents = message.result?.contents ?? [];
      expect(contents).toHaveLength(1);
      expect(contents[0]).toMatchObject({
        uri: 'reportflow://server-info',
        mimeType: 'application/json',
      });
      expect(JSON.parse(contents[0].text)).toMatchObject({
        name: 'reportflow-mcp',
        version: expect.any(String),
      });
      const serverInfo = JSON.parse(contents[0].text) as {
        capabilities: { resources: string[] };
      };
      expect(serverInfo.capabilities.resources).toEqual([
        'reportflow://errors',
        'reportflow://server-info',
      ]);
    });

    it('未認証の workspace resource read は公開しない', async () => {
      for (const uri of [
        'reportflow://designs',
        'reportflow://designs/d1/parameters',
      ]) {
        const res = await request(app)
          .post('/mcp')
          .set('Accept', 'application/json, text/event-stream')
          .send({
            jsonrpc: '2.0',
            id: 5,
            method: 'resources/read',
            params: { uri },
          });
        expect(res.status).toBe(200);
        const message = parseLastSseMessage(res.text) as {
          result?: unknown;
          error?: unknown;
        };
        expect(message.result).toBeUndefined();
        expect(message.error).toBeDefined();
      }
    });

    it('READ role with Bearer lists and reads workspace resources', async () => {
      const readApp = buildHttpApp({
        resolveAuthorization: () => Promise.resolve(fixedAuthorization('READ')),
      });
      const realFetch = global.fetch;
      global.fetch = jest
        .fn()
        .mockImplementation((input: RequestInfo | URL) => {
          const url = String(input);
          if (url.endsWith('/v1/file/designs')) {
            return Promise.resolve(
              new Response(
                JSON.stringify({
                  designs: [
                    {
                      id: 'd1',
                      label: 'Invoice',
                      latestVersion: 1,
                      thumbnail: '',
                      updatedAt: '2026-01-01T00:00:00Z',
                    },
                  ],
                }),
                {
                  status: 200,
                  headers: { 'Content-Type': 'application/json' },
                },
              ),
            );
          }
          if (url.includes('/v1/file/design/parameter/d1')) {
            return Promise.resolve(
              new Response(JSON.stringify({ amount: { type: 'number' } }), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            );
          }
          throw new Error(`unexpected fetch URL: ${url}`);
        }) as unknown as typeof fetch;
      try {
        const list = await request(readApp)
          .post('/mcp')
          .set('Accept', 'application/json, text/event-stream')
          .set('Authorization', 'Bearer dummy-token')
          .send({
            jsonrpc: '2.0',
            id: 6,
            method: 'resources/list',
            params: {},
          })
          .expect(200);
        const listMessage = parseLastSseMessage(list.text) as {
          result?: { resources?: Array<{ uri: string }> };
        };
        const uris = (listMessage.result?.resources ?? []).map(
          (resource) => resource.uri,
        );
        expect(uris).toContain('reportflow://designs');
        expect(uris).toContain('reportflow://designs/d1/parameters');

        for (const [uri, expectedText] of [
          ['reportflow://designs', 'Invoice'],
          ['reportflow://designs/d1/parameters', 'number'],
        ]) {
          const res = await request(readApp)
            .post('/mcp')
            .set('Accept', 'application/json, text/event-stream')
            .set('Authorization', 'Bearer dummy-token')
            .send({
              jsonrpc: '2.0',
              id: 7,
              method: 'resources/read',
              params: { uri },
            })
            .expect(200);
          const message = parseLastSseMessage(res.text) as {
            result?: {
              contents?: Array<{
                uri: string;
                mimeType?: string;
                text: string;
              }>;
            };
          };
          expect(message.result?.contents).toHaveLength(1);
          expect(message.result?.contents?.[0]).toMatchObject({
            uri,
            mimeType: 'application/json',
          });
          expect(message.result?.contents?.[0]?.text).toContain(expectedText);
        }
      } finally {
        global.fetch = realFetch;
      }
    });

    it('非保護メソッド (initialize) は Bearer 無しでも 401 にしない', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0.0.0' },
          },
        });
      expect(res.status).not.toBe(401);
    });

    it('バッチ JSON-RPC で1件でも保護対象が含まれていれば 401', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send([
          { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} },
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'list_templates', arguments: {} },
          },
        ])
        .expect(401);
      expect(res.body.error).toBe('invalid_token');
    });
  });

  describe('POST / (ルート) も MCP ハンドラとして応答する', () => {
    it('保護対象メソッドを Bearer 無しで叩くと 401 (ルートでも /mcp と同じガード)', async () => {
      const res = await request(app)
        .post('/')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'list_templates', arguments: {} },
        })
        .expect(401);
      expect(res.body.error).toBe('invalid_token');
    });

    it('非保護メソッド (initialize) は 401 にも 404 にもしない', async () => {
      const res = await request(app)
        .post('/')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0.0.0' },
          },
        });
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(404);
    });

    it('SSE でない GET / は (サーバ生成前に) 404 で弾く', async () => {
      const res = await request(app).get('/').expect(404);
      expect(res.body).toEqual({ error: 'not_found' });
    });
  });

  describe('MCP エンドポイントの Host / Origin 検証 (MCP spec §Security)', () => {
    const initializeBody = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'test', version: '0.0.0' },
      },
    };

    it('不正 Host の POST /mcp は 403 + JSON-RPC エラー (MCP 処理に到達しない)', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Host', 'evil.example')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody)
        .expect(403);
      expect(res.body.jsonrpc).toBe('2.0');
      expect(res.body.error.code).toBe(-32000);
      expect(res.body.error.message).toContain('evil.example');
      expect(res.body.id).toBeNull();
    });

    it('ルート / も同一ポリシーで不正 Host を 403 にする', async () => {
      const res = await request(app)
        .post('/')
        .set('Host', 'evil.example')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody)
        .expect(403);
      expect(res.body.error.code).toBe(-32000);
    });

    it('SSE 用 GET も不正 Host なら 403 (405 より前に弾く)', async () => {
      await request(app)
        .get('/mcp')
        .set('Host', 'evil.example')
        .set('Accept', 'text/event-stream')
        .expect(403);
    });

    it('正規 Host (mcp.re-port-flow.com) は 403 にならない', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Host', 'mcp.re-port-flow.com')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody);
      expect(res.status).not.toBe(403);
    });

    it('ポート付きの正規 Host (mcp.re-port-flow.com:443) も許可する (境界の固定)', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Host', 'mcp.re-port-flow.com:443')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody);
      expect(res.status).not.toBe(403);
    });

    it('localhost 系 Host (supertest 既定 = 127.0.0.1:port) は従来どおり処理される', async () => {
      // 既存テスト全件のグリーンがそのまま localhost 許可の検証になるが、
      // ここでも明示的に 1 件ピン止めする。
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody);
      expect(res.status).not.toBe(403);
    });

    it('パース不能な Origin は 403', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Origin', 'http://[invalid')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody)
        .expect(403);
      expect(res.body.error.code).toBe(-32000);
      expect(res.body.error.message).toContain('Origin');
    });

    it('serialized origin の形でない Origin (path 付き) も 403', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Origin', 'https://example.com/path')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody)
        .expect(403);
      expect(res.body.error.code).toBe(-32000);
    });

    it('CORS preflight (OPTIONS) も不正 Host なら 403 (204 より前に検証)', async () => {
      // guard は CORS middleware より前に置いているため、preflight も検証対象。
      const res = await request(app)
        .options('/mcp')
        .set('Host', 'evil.example')
        .set('Origin', 'https://claude.ai')
        .set('Access-Control-Request-Method', 'POST')
        .expect(403);
      expect(res.body.error.code).toBe(-32000);
    });

    it('不正 Host は body パースより前に 403 (malformed JSON でも 400 にならない)', async () => {
      // guard は express.json より前に置いているため、body の状態に依らず 403。
      const res = await request(app)
        .post('/mcp')
        .set('Host', 'evil.example')
        .set('Accept', 'application/json, text/event-stream')
        .set('Content-Type', 'application/json')
        .send('{invalid-json')
        .expect(403);
      expect(res.body.error.code).toBe(-32000);
    });

    it('正常な Origin (https://claude.ai) は従来どおり処理される', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Origin', 'https://claude.ai')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody);
      expect(res.status).not.toBe(403);
    });

    it('Origin: null (opaque origin) は 403 にしない (PRJ-3-1115 の許容判断を固定)', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Origin', 'null')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody);
      expect(res.status).not.toBe(403);
    });

    it('Origin ヘッダー無し (ネイティブクライアント) は従来どおり処理される', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .send(initializeBody);
      expect(res.status).not.toBe(403);
    });

    it('/healthz は Host 不問で 200 (ヘルスチェックの回帰防止)', async () => {
      // Container/プロキシのヘルスチェックは Host にターゲット IP:port を載せてくるため、
      // /healthz に Host 検証を適用するとヘルスチェックが即落ちする。
      const res = await request(app)
        .get('/healthz')
        .set('Host', '10.0.0.1:3000')
        .expect(200);
      expect(res.body).toEqual({ status: 'ok' });
    });

    it('well-known (PRM) は Host 検証の適用外 (公開メタデータ)', async () => {
      await request(app)
        .get('/.well-known/oauth-protected-resource')
        .set('Host', '10.0.0.1:3000')
        .expect(200);
    });

    it('favicon は Host 検証の適用外', async () => {
      await request(app)
        .get('/favicon.ico')
        .set('Host', '10.0.0.1:3000')
        .expect(200);
    });
  });

  describe('全 Origin 許可ポリシーのガードレール (PRJ-3-1116)', () => {
    // 以下の 2 前提が「全 Origin 許可 (cors origin: true) + Host 検証」を安全に
    // している (親タスク PRJ-3-1114 の脅威モデル / docs/security.md 参照):
    //   (1) CORS が credential を許可しない (credentials: false)
    //   (2) サーバーが Set-Cookie を発行しない (ambient credential が存在しない)
    // このどちらかが崩れたら全 Origin 許可の前提が崩れる。壊す変更が入ったら
    // このテストが落ちることで、Origin ポリシーの再設計が必要だと気付けるように
    // ピン止めする (テストの期待値を変えて通すのは禁止。ポリシー再設計が先)。
    it('CORS preflight は Access-Control-Allow-Credentials を返さない', async () => {
      const res = await request(app)
        .options('/mcp')
        .set('Origin', 'https://claude.ai')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type');
      expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    });

    it('MCP 応答 (旧仕様 initialize) に Set-Cookie が無い', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Origin', 'https://claude.ai')
        .set('Accept', 'application/json, text/event-stream')
        .send({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'test', version: '0.0.0' },
          },
        });
      expect(res.headers['set-cookie']).toBeUndefined();
    });

    it('MCP 応答 (新仕様 tools/list) に Set-Cookie が無い', async () => {
      const res = await request(app)
        .post('/mcp')
        .set('Origin', 'https://claude.ai')
        .set('Accept', 'application/json, text/event-stream')
        .set('MCP-Protocol-Version', '2026-07-28')
        .set('Mcp-Method', 'tools/list')
        .send({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/list',
          params: {
            _meta: {
              [PROTOCOL_VERSION_META_KEY]: '2026-07-28',
              [CLIENT_CAPABILITIES_META_KEY]: {},
            },
          },
        })
        .expect(200);
      expect(res.headers['set-cookie']).toBeUndefined();
    });
  });

  describe('CORS', () => {
    it('OPTIONS で許可ヘッダが返る', async () => {
      const res = await request(app)
        .options('/mcp')
        .set('Origin', 'https://claude.ai')
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'authorization,content-type');
      expect(res.headers['access-control-allow-origin']).toBe(
        'https://claude.ai',
      );
      expect(
        (res.headers['access-control-allow-headers'] ?? '').toLowerCase(),
      ).toContain('authorization');
    });
  });

  describe('未定義パス', () => {
    it('GET /foo は 404 + not_found', async () => {
      const res = await request(app).get('/foo').expect(404);
      expect(res.body).toEqual({ error: 'not_found' });
    });
  });
});

describe('MCP HTTP rate limit (PRJ-3-2258)', () => {
  const buildLimited = (): ReturnType<typeof buildHttpApp> =>
    buildHttpApp({
      mcpRateLimit: { windowMs: 60_000, limit: 2, ipLimit: 2 },
      trustConnectingIpHeaders: true,
    });

  it('本番の窓は 60 秒、Bearer 上限は 300、IP 上限は 3000', () => {
    expect(MCP_HTTP_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(MCP_HTTP_RATE_LIMIT_MAX).toBe(300);
    expect(MCP_HTTP_IP_RATE_LIMIT_MAX).toBe(3_000);
  });

  it('/ と /mcp は同じ IP でカウンタを共有し、超過は JSON-RPC 429', async () => {
    const app = buildLimited();
    const ip = '203.0.113.10';
    await request(app).get('/').set('CF-Connecting-IP', ip).expect(404);
    await request(app).get('/mcp').set('CF-Connecting-IP', ip).expect(404);
    const blocked = await request(app)
      .get('/')
      .set('CF-Connecting-IP', ip)
      .expect(429);
    expect(blocked.body).toEqual({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Too many requests' },
      id: null,
    });
    expect(blocked.headers['content-type']).toMatch(/application\/json/);
    expect(blocked.headers['retry-after']).toMatch(/^\d+$/);
    expect(blocked.headers['ratelimit']).toBeDefined();
    expect(blocked.headers['x-ratelimit-limit']).toBeUndefined();

    const other = await request(app)
      .get('/mcp')
      .set('CF-Connecting-IP', '203.0.113.11')
      .expect(404);
    expect(other.body).toEqual({ error: 'not_found' });

    const health = await request(app)
      .get('/healthz')
      .set('CF-Connecting-IP', ip)
      .expect(200);
    expect(health.body).toEqual({ status: 'ok' });
    await request(app).get('/healthz').expect(200);

    const otherPath = await request(app)
      .get('/foo')
      .set('CF-Connecting-IP', ip)
      .expect(404);
    expect(otherPath.body).toEqual({ error: 'not_found' });
  });

  it('CF-Connecting-IP が空・IP でないときは req.ip のバケットを使い、X-Forwarded-For では分けない', async () => {
    const app = buildLimited();
    await request(app)
      .get('/')
      .set('X-Forwarded-For', '198.51.100.8')
      .expect(404);
    await request(app)
      .get('/mcp')
      .set('CF-Connecting-IP', '   ')
      .set('X-Forwarded-For', '198.51.100.9')
      .expect(404);
    const blocked = await request(app)
      .get('/')
      .set('CF-Connecting-IP', 'not-an-ip')
      .set('X-Forwarded-For', '198.51.100.10')
      .expect(429);
    expect(blocked.body.error).toEqual({
      code: -32000,
      message: 'Too many requests',
    });
  });

  it('同じ /56 の IPv6 は 1 つのキー、別の /56 は別キー', async () => {
    const app = buildLimited();
    await request(app)
      .get('/')
      .set('CF-Connecting-IP', '2001:db8:85a3::1')
      .expect(404);
    await request(app)
      .get('/mcp')
      .set('CF-Connecting-IP', '2001:db8:85a3::2')
      .expect(404);
    await request(app)
      .get('/')
      .set('CF-Connecting-IP', '2001:db8:85a3::3')
      .expect(429);
    await request(app)
      .get('/mcp')
      .set('CF-Connecting-IP', '2001:db8:85a3:0100::1')
      .expect(404);
  });

  it('同じ Bearer は IP が違っても 1 つの枠、別トークンと未認証は別枠', async () => {
    const app = buildHttpApp({
      mcpRateLimit: { windowMs: 60_000, limit: 2, ipLimit: 10 },
      trustConnectingIpHeaders: true,
    });
    await request(app)
      .get('/')
      .set('Authorization', 'Bearer secret-a')
      .set('CF-Connecting-IP', '203.0.113.20')
      .expect(404);
    await request(app)
      .get('/mcp')
      .set('Authorization', 'Bearer secret-a')
      .set('CF-Connecting-IP', '203.0.113.20')
      .expect(404);
    await request(app)
      .get('/')
      .set('Authorization', 'Bearer secret-a')
      .set('CF-Connecting-IP', '203.0.113.21')
      .expect(429);
    await request(app)
      .get('/mcp')
      .set('Authorization', 'Bearer secret-b')
      .set('CF-Connecting-IP', '203.0.113.20')
      .expect(404);
    await request(app)
      .get('/')
      .set('CF-Connecting-IP', '203.0.113.20')
      .expect(404);
  });

  it('同じ IP から Bearer を変えても IP の上限で 429 になる', async () => {
    const app = buildLimited();
    const ip = '203.0.113.30';
    await request(app)
      .get('/')
      .set('Authorization', 'Bearer rotate-a')
      .set('CF-Connecting-IP', ip)
      .expect(404);
    await request(app)
      .get('/mcp')
      .set('Authorization', 'Bearer rotate-b')
      .set('CF-Connecting-IP', ip)
      .expect(404);
    const blocked = await request(app)
      .get('/')
      .set('Authorization', 'Bearer rotate-c')
      .set('CF-Connecting-IP', ip)
      .expect(429);
    expect(blocked.body.error).toEqual({
      code: -32000,
      message: 'Too many requests',
    });
  });

  it('Worker が写した接続元は CF-Connecting-IP より先に使い、IP でなければ捨てる', async () => {
    const app = buildLimited();
    await request(app)
      .get('/')
      .set('x-reportflow-connecting-ip', '203.0.113.60')
      .set('CF-Connecting-IP', '203.0.113.61')
      .expect(404);
    await request(app)
      .get('/mcp')
      .set('x-reportflow-connecting-ip', '203.0.113.60')
      .set('CF-Connecting-IP', '203.0.113.62')
      .expect(404);
    await request(app)
      .get('/')
      .set('x-reportflow-connecting-ip', '203.0.113.60')
      .set('CF-Connecting-IP', '203.0.113.63')
      .expect(429);
    await request(app)
      .get('/mcp')
      .set('x-reportflow-connecting-ip', 'not-an-ip')
      .set('CF-Connecting-IP', '203.0.113.64')
      .expect(404);
  });

  it('壊れた JSON も IP の枠に入り、上限の次は 429 になる', async () => {
    const app = buildHttpApp({
      mcpRateLimit: { windowMs: 60_000, limit: 1, ipLimit: 1 },
      trustConnectingIpHeaders: true,
    });
    const ip = '203.0.113.70';
    const first = await request(app)
      .post('/mcp')
      .set('CF-Connecting-IP', ip)
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(first.status).toBe(400);
    const blocked = await request(app)
      .post('/')
      .set('CF-Connecting-IP', ip)
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(blocked.status).toBe(429);
    expect(blocked.body.error).toEqual({
      code: -32000,
      message: 'Too many requests',
    });
  });

  it('末尾スラッシュと大文字の /mcp も壊れた JSON を枠に入れる', async () => {
    const app = buildHttpApp({
      mcpRateLimit: { windowMs: 60_000, limit: 1, ipLimit: 1 },
      trustConnectingIpHeaders: true,
    });
    const slash = await request(app)
      .post('/mcp/')
      .set('CF-Connecting-IP', '203.0.113.71')
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(slash.status).toBe(400);
    const slashBlocked = await request(app)
      .post('/mcp/')
      .set('CF-Connecting-IP', '203.0.113.71')
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(slashBlocked.status).toBe(429);

    const upper = await request(app)
      .post('/MCP')
      .set('CF-Connecting-IP', '203.0.113.72')
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(upper.status).toBe(400);
    const upperBlocked = await request(app)
      .post('/MCP')
      .set('CF-Connecting-IP', '203.0.113.72')
      .set('Content-Type', 'application/json')
      .send('{bad');
    expect(upperBlocked.status).toBe(429);
  });

  it('接続元ヘッダを信用しないときは、ヘッダを変えても req.ip の枠に入る', async () => {
    const app = buildHttpApp({
      mcpRateLimit: { windowMs: 60_000, limit: 10, ipLimit: 2 },
      trustConnectingIpHeaders: false,
    });
    await request(app)
      .get('/')
      .set('x-reportflow-connecting-ip', '203.0.113.81')
      .set('CF-Connecting-IP', '203.0.113.82')
      .expect(404);
    await request(app)
      .get('/mcp')
      .set('x-reportflow-connecting-ip', '203.0.113.83')
      .set('CF-Connecting-IP', '203.0.113.84')
      .expect(404);
    const blocked = await request(app)
      .get('/')
      .set('x-reportflow-connecting-ip', '203.0.113.85')
      .set('CF-Connecting-IP', '203.0.113.86')
      .expect(429);
    expect(blocked.body.error).toEqual({
      code: -32000,
      message: 'Too many requests',
    });
  });

  it('CORS が終端する OPTIONS は、同じ IP が上限超過の後も 429 にならない', async () => {
    const app = buildLimited();
    const ip = '203.0.113.40';
    await request(app).get('/').set('CF-Connecting-IP', ip).expect(404);
    await request(app).get('/mcp').set('CF-Connecting-IP', ip).expect(404);
    await request(app).get('/').set('CF-Connecting-IP', ip).expect(429);
    const preflight = await request(app)
      .options('/mcp')
      .set('Origin', 'https://claude.ai')
      .set('Access-Control-Request-Method', 'POST')
      .set('CF-Connecting-IP', ip);
    expect(preflight.status).toBe(204);
    const plain = await request(app).options('/').set('CF-Connecting-IP', ip);
    expect(plain.status).toBe(204);
  });
});

const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });

describe('startHttpServer timeouts', () => {
  let server: Server | undefined;

  afterEach(async () => {
    if (server) {
      await closeServer(server);
      server = undefined;
    }
  });

  it('default-timeouts: applies explicit Node defaults', async () => {
    server = await startHttpServer({ port: 0 });
    expect(server.requestTimeout).toBe(300_000);
    expect(server.keepAliveTimeout).toBe(65_000);
    expect(server.headersTimeout).toBe(70_000);
  });

  it('override-request: requestTimeoutMs overrides the default', async () => {
    server = await startHttpServer({ port: 0, requestTimeoutMs: 120_000 });
    expect(server.requestTimeout).toBe(120_000);
  });

  it('override-keepalive: keepAlive/headers overrides apply', async () => {
    server = await startHttpServer({
      port: 0,
      keepAliveTimeoutMs: 30_000,
      headersTimeoutMs: 40_000,
    });
    expect(server.keepAliveTimeout).toBe(30_000);
    expect(server.headersTimeout).toBe(40_000);
  });

  it('invalid-relation: equal keepAlive/headers rejects before listen', async () => {
    await expect(
      startHttpServer({
        port: 0,
        keepAliveTimeoutMs: 70_000,
        headersTimeoutMs: 70_000,
      }),
    ).rejects.toThrow(/keepAliveTimeout/);
    expect(server).toBeUndefined();
  });

  it('invalid-relation-gt: inverted keepAlive/headers rejects', async () => {
    await expect(
      startHttpServer({
        port: 0,
        keepAliveTimeoutMs: 80_000,
        headersTimeoutMs: 70_000,
      }),
    ).rejects.toThrow(/keepAliveTimeout/);
  });

  it('invalid-negative-timeout: rejects before listen', async () => {
    await expect(
      startHttpServer({ port: 0, requestTimeoutMs: -1 }),
    ).rejects.toThrow(/requestTimeoutMs/);
    expect(server).toBeUndefined();
  });

  it('invalid-nan-timeout: rejects non-finite values before listen', async () => {
    await expect(
      startHttpServer({ port: 0, headersTimeoutMs: Number.NaN }),
    ).rejects.toThrow(/headersTimeoutMs/);
  });

  it('startup-log: logs the three timeout values', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      server = await startHttpServer({ port: 0 });
      const startup = logSpy.mock.calls
        .map((args) => String(args[0]))
        .find((line) => line.includes('Streamable HTTP server listening'));
      expect(startup).toBeDefined();
      expect(startup).toContain('requestTimeout=300000');
      expect(startup).toContain('keepAliveTimeout=65000');
      expect(startup).toContain('headersTimeout=70000');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('bind-error: rejects with EADDRINUSE on a busy port', async () => {
    // Hold the port with the same listen path as production so IPv4/IPv6
    // family differences on macOS do not mask the collision.
    const holder = await startHttpServer({ port: 0 });
    const address = holder.address();
    if (!address || typeof address === 'string') {
      await closeServer(holder);
      throw new Error('expected TCP address');
    }

    try {
      await expect(
        startHttpServer({ port: address.port }),
      ).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await closeServer(holder);
    }
  });
});

// PRJ-3-2449: ロール解決のキャッシュを 5 分へ延ばしたので、昇格 (READ → WRITE 等) の
// 反映が遅れないよう、tools/call の対象がキャッシュ上のロールで足りないときだけ
// factory より前に 1 回引き直す。SDK は無効化したツールへの tools/call を call
// ガードより前に拒否するため、引き直しはここでしか効かない。
describe('requiredCapabilitiesOf', () => {
  it('単発 / batch の tools/call と resources/read が要求する capability を列挙する', () => {
    expect(
      requiredCapabilitiesOf({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'copy_gallery_template' },
      }),
    ).toEqual(['workspace.write']);
    expect(
      requiredCapabilitiesOf([
        { method: 'tools/list', params: {} },
        { method: 'tools/call', params: { name: 'list_templates' } },
        { method: 'resources/read', params: { uri: 'reportflow://designs' } },
        {
          method: 'resources/read',
          params: { uri: 'reportflow://designs/d1/parameters' },
        },
        { method: 'resources/read', params: { uri: 'reportflow://errors' } },
        { method: 'tools/call', params: { name: 'no_such_tool' } },
        { method: 'tools/call', params: {} },
        null,
      ]),
    ).toEqual(['workspace.read', 'workspace.read', 'workspace.read']);
    expect(requiredCapabilitiesOf(undefined)).toEqual([]);
  });
});

describe('refreshRoleForCalls', () => {
  const callBody = (name: string) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: {} },
  });
  const resolverReturning = (auth: WorkspaceAuthorization) =>
    jest
      .fn<Promise<WorkspaceAuthorization>, [{ fresh?: boolean }?]>()
      .mockResolvedValue(auth);

  it('キャッシュ上の READ で足りないツールなら fresh で引き直す', async () => {
    const resolve = resolverReturning(fixedAuthorization('READ'));
    await refreshRoleForCalls(callBody('copy_gallery_template'), resolve);
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(resolve).toHaveBeenLastCalledWith({ fresh: true });
  });

  it('キャッシュ上のロールで足りるなら引き直さない', async () => {
    const resolve = resolverReturning(fixedAuthorization('READ'));
    await refreshRoleForCalls(callBody('list_templates'), resolve);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('resources/read でもキャッシュ上の UNREAD で足りなければ引き直す', async () => {
    const resolve = resolverReturning(fixedAuthorization('UNREAD'));
    await refreshRoleForCalls(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'resources/read',
        params: { uri: 'reportflow://designs' },
      },
      resolve,
    );
    expect(resolve).toHaveBeenLastCalledWith({ fresh: true });
  });

  it('tools/call・resources/read 以外は解決自体をしない', async () => {
    const resolve = resolverReturning(fixedAuthorization('READ'));
    await refreshRoleForCalls({ method: 'tools/list' }, resolve);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('resolved 以外 (未認証など) は引き直さない', async () => {
    const resolve = resolverReturning({
      capabilities: new Set(['public']),
      resolution: { status: 'unauthenticated', reason: 'no-token' },
    } as WorkspaceAuthorization);
    await refreshRoleForCalls(callBody('copy_gallery_template'), resolve);
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('未知のツール名では引き直さない', async () => {
    const resolve = resolverReturning(fixedAuthorization('READ'));
    await refreshRoleForCalls(callBody('no_such_tool'), resolve);
    // 要求する capability が決まらないので、解決自体をしない (not found は SDK が返す)。
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('POST /mcp: キャッシュ上は READ でも、昇格済みなら copy_gallery_template が handler まで届く', () => {
  // キャッシュの振る舞いを模した resolver: 通常はキャッシュ上のロール、fresh: true で
  // 上流の現在のロールを引き直し、以降の通常解決もそれを返す。
  const cachingResolver = (
    cached: 'READ' | 'WRITE',
    upstream: 'READ' | 'WRITE',
  ) => {
    let current = cached;
    return jest.fn((options?: { fresh?: boolean }) => {
      if (options?.fresh === true) current = upstream;
      return Promise.resolve(fixedAuthorization(current));
    });
  };
  const callCopy = (app: ReturnType<typeof buildHttpApp>) =>
    request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', 'Bearer dummy-token')
      .send({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'copy_gallery_template',
          arguments: { slug: 'invoice' },
        },
      })
      .expect(200);

  it('上流で WRITE に昇格済み: SDK の disabled で弾かれず、ツールの結果が返る', async () => {
    const resolve = cachingResolver('READ', 'WRITE');
    const res = await callCopy(buildHttpApp({ resolveAuthorization: resolve }));
    const message = parseLastSseMessage(res.text) as {
      result?: unknown;
      error?: unknown;
    };

    expect(resolve).toHaveBeenCalledWith({ fresh: true });
    expect(message.error).toBeUndefined();
    expect(message.result).toBeDefined();
    // SDK の disabled 拒否が isError の結果で返る場合も区別できるように、拒否の文言が
    // 無いことまで確かめる (修正を外すとここで落ちる)。
    expect(JSON.stringify(message)).not.toContain('disabled');
  });

  it('上流でも READ のまま: 従来どおり SDK が disabled で拒否する', async () => {
    const resolve = cachingResolver('READ', 'READ');
    const res = await callCopy(buildHttpApp({ resolveAuthorization: resolve }));
    const message = parseLastSseMessage(res.text) as {
      result?: { isError?: boolean };
      error?: { message?: string };
    };

    expect(resolve).toHaveBeenCalledWith({ fresh: true });
    const rejected =
      message.error !== undefined || message.result?.isError === true;
    expect(rejected).toBe(true);
    expect(JSON.stringify(message)).toContain('disabled');
  });
});

describe('POST /mcp: キャッシュ上は UNREAD でも、READ に昇格済みなら workspace リソースを読める (PRJ-3-2449)', () => {
  it('resources/read reportflow://designs が SDK の disabled で弾かれず、上流の一覧が返る', async () => {
    let current: 'UNREAD' | 'READ' = 'UNREAD';
    const resolve = jest.fn((options?: { fresh?: boolean }) => {
      if (options?.fresh === true) current = 'READ';
      return Promise.resolve(fixedAuthorization(current));
    });
    const app = buildHttpApp({ resolveAuthorization: resolve });
    const realFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          designs: [
            {
              id: 'd1',
              label: 'Invoice',
              latestVersion: 1,
              thumbnail: '',
              updatedAt: '2026-01-01T00:00:00Z',
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    ) as unknown as typeof fetch;
    try {
      const res = await request(app)
        .post('/mcp')
        .set('Accept', 'application/json, text/event-stream')
        .set('Authorization', 'Bearer dummy-token')
        .send({
          jsonrpc: '2.0',
          id: 12,
          method: 'resources/read',
          params: { uri: 'reportflow://designs' },
        })
        .expect(200);
      const message = parseLastSseMessage(res.text) as {
        result?: unknown;
        error?: unknown;
      };

      expect(resolve).toHaveBeenCalledWith({ fresh: true });
      expect(message.error).toBeUndefined();
      expect(JSON.stringify(message.result)).toContain('Invoice');
    } finally {
      global.fetch = realFetch;
    }
  });
});

describe('POST /mcp: 1 リクエストの中ではロールを 1 回だけ解決する (PRJ-3-2449)', () => {
  // resolved 以外 (unavailable 等) はキャッシュされないので、引き直しの判定と
  // factory がそれぞれ解決すると上流への問い合わせが直列に増える。
  const unavailable = {
    capabilities: new Set(['public']),
    resolution: { status: 'unavailable', reason: 'upstream-503' },
  } as WorkspaceAuthorization;

  it('解決結果が unavailable でも、tools/call 1 回につき resolver は 1 回', async () => {
    const resolve = jest.fn(() => Promise.resolve(unavailable));
    const res = await request(buildHttpApp({ resolveAuthorization: resolve }))
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', 'Bearer dummy-token')
      .send({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'copy_gallery_template', arguments: { slug: 'x' } },
      })
      .expect(200);

    expect(parseLastSseMessage(res.text)).toBeDefined();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('公開ツールの tools/call では引き直しの判定で解決しない', async () => {
    const resolve = jest.fn(() => Promise.resolve(fixedAuthorization('READ')));
    await refreshRoleForCalls(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_gallery_templates', arguments: {} },
      },
      resolve,
    );
    expect(resolve).not.toHaveBeenCalled();
  });
});

describe('POST /mcp: 期限切れ・上流で拒否されたトークンは 401 + WWW-Authenticate（PRJ-3-3360）', () => {
  const rejected = (reason: string): WorkspaceAuthorization =>
    ({
      capabilities: new Set(['public']),
      resolution: { status: 'unauthenticated', reason },
    }) as WorkspaceAuthorization;

  // tools/list は保護対象メソッドではない。以前は期限切れのトークンでも公開ツールの
  // 一覧で 200 を返していたため、クライアントがトークンを更新しなかった。
  const listTools = (app: ReturnType<typeof buildHttpApp>, bearer?: string) => {
    const req = request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream');
    if (bearer !== undefined) req.set('Authorization', `Bearer ${bearer}`);
    return req.send({ jsonrpc: '2.0', id: 21, method: 'tools/list' });
  };

  it.each(['token-expired', 'upstream-401'])(
    '解決結果が unauthenticated (%s) → 401 + WWW-Authenticate、解決は 1 回だけ',
    async (reason) => {
      const resolve = jest.fn(() => Promise.resolve(rejected(reason)));
      const res = await listTools(
        buildHttpApp({ resolveAuthorization: resolve }),
        'expired-token',
      ).expect(401);

      expect(res.headers['www-authenticate']).toContain('resource_metadata=');
      expect(res.body.error).toBe('invalid_token');
      expect(resolve).toHaveBeenCalledTimes(1);
    },
  );

  it('tools/call でも 401 (handler へ流さない)', async () => {
    const resolve = jest.fn(() => Promise.resolve(rejected('token-expired')));
    await request(buildHttpApp({ resolveAuthorization: resolve }))
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', 'Bearer expired-token')
      .send({
        jsonrpc: '2.0',
        id: 22,
        method: 'tools/call',
        params: { name: 'copy_gallery_template', arguments: { slug: 'x' } },
      })
      .expect(401);
  });

  it('上流が拒否したとは限らない unauthenticated (no-workspace-claim) は従来どおり 200', async () => {
    const resolve = jest.fn(() =>
      Promise.resolve(rejected('no-workspace-claim')),
    );
    await listTools(
      buildHttpApp({ resolveAuthorization: resolve }),
      'claimless-token',
    ).expect(200);
  });

  it('上流障害 (unavailable) は 401 にしない（再認証では直らない）', async () => {
    const resolve = jest.fn(() =>
      Promise.resolve({
        capabilities: new Set(['public']),
        resolution: { status: 'unavailable', reason: 'upstream-503' },
      } as WorkspaceAuthorization),
    );
    await listTools(
      buildHttpApp({ resolveAuthorization: resolve }),
      'valid-token',
    ).expect(200);
  });

  it('POST 以外 (DELETE) では事前に解決しない（405 を返すだけの経路で上流を叩かない）', async () => {
    const resolve = jest.fn(() => Promise.resolve(rejected('token-expired')));
    const res = await request(buildHttpApp({ resolveAuthorization: resolve }))
      .delete('/mcp')
      .set('Authorization', 'Bearer expired-token');

    expect(res.status).not.toBe(401);
    expect(resolve).not.toHaveBeenCalled();
  });

  it('通知だけの POST でも解決は 1 回（事前の確認で上流への問い合わせが増えない）', async () => {
    const resolve = jest.fn(() => Promise.resolve(fixedAuthorization('READ')));
    await request(buildHttpApp({ resolveAuthorization: resolve }))
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream')
      .set('Authorization', 'Bearer valid-token')
      .send({ jsonrpc: '2.0', method: 'notifications/initialized' });

    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('Bearer が無い tools/list は従来どおり 200（公開ツールの一覧）', async () => {
    const resolve = jest.fn(() => Promise.resolve(rejected('no-bearer')));
    await listTools(buildHttpApp({ resolveAuthorization: resolve })).expect(200);
  });
});

describe('ロールを確定できなかった理由のログ (workspace_role_unresolved)', () => {
  const unresolvedEvents = (
    logSpy: jest.SpyInstance,
  ): Record<string, unknown>[] =>
    logSpy.mock.calls
      .map(([line]) => {
        try {
          return JSON.parse(String(line)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .filter(
        (e): e is Record<string, unknown> =>
          e?.event === 'workspace_role_unresolved',
      );

  const postToolsList = (
    app: ReturnType<typeof buildHttpApp>,
    bearer?: string,
  ) => {
    const req = request(app)
      .post('/mcp')
      .set('Accept', 'application/json, text/event-stream');
    if (bearer) req.set('Authorization', `Bearer ${bearer}`);
    return req
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      .expect(200);
  };

  it('Bearer 付きで forbidden なら status と reason だけを 1 行出す', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const forbidden = {
        capabilities: new Set(['public']),
        resolution: { status: 'forbidden', reason: 'workspace-not-in-list' },
      } as WorkspaceAuthorization;
      await postToolsList(
        buildHttpApp({
          resolveAuthorization: () => Promise.resolve(forbidden),
        }),
        'secret-token-value',
      );
      const events = unresolvedEvents(logSpy);
      expect(events).toEqual([
        {
          event: 'workspace_role_unresolved',
          status: 'forbidden',
          reason: 'workspace-not-in-list',
        },
      ]);
      // トークンはログに載せない
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(
        'secret-token-value',
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('解決できたときは出さない', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await postToolsList(
        buildHttpApp({
          resolveAuthorization: () =>
            Promise.resolve(fixedAuthorization('READ')),
        }),
        'dummy-token',
      );
      expect(unresolvedEvents(logSpy)).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('Bearer の無い HTTP の tools/list では出さない', async () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const unauthenticated = {
        capabilities: new Set(['public']),
        resolution: { status: 'unauthenticated', reason: 'no-bearer' },
      } as WorkspaceAuthorization;
      await postToolsList(
        buildHttpApp({
          resolveAuthorization: () => Promise.resolve(unauthenticated),
        }),
      );
      expect(unresolvedEvents(logSpy)).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });

  it('Bearer が無い未認証の一覧取得では出さない', () => {
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      logUnresolvedWorkspaceRole(
        { status: 'unauthenticated', reason: 'no-bearer' },
        false,
      );
      expect(unresolvedEvents(logSpy)).toEqual([]);
    } finally {
      logSpy.mockRestore();
    }
  });
});
