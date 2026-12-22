import jpeg from 'jpeg-js';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { PNG } from 'pngjs';
import ts from 'typescript';
import {
  compactPreviewPage,
  compactPreviewPages,
  decodeScaledOnWhite,
  downscaleOnWhite,
  PREVIEW_MAX_DECODE_PIXELS,
  PREVIEW_WORKER_PATH,
  runPreviewWorker,
  PREVIEW_MAX_EDGE_PX,
  WIDGET_PREVIEW_MAX_BASE64_CHARS,
  widgetPreviewPages,
  CLAUDE_PREVIEW_COMPACT,
} from './preview-image';

/**
 * プレビュー画像の縮小（PRJ-3-3211）。200DPI の PNG をそのまま結果に載せると ChatGPT の
 * 上限（約 1MiB）を超えて結果ごと捨てられたので、縮小した JPEG にする。
 */

/**
 * テスト用の PNG（RGBA・フィルタなし）を zlib で直接組み立てる。pngjs の sync.write は
 * jest の中だと A4 1 枚に 70 秒以上かかった（2026-12-07 の手元の計測）ため使わない。
 */
const encodeTestPng = (
  width: number,
  height: number,
  rgba: Buffer,
  {
    channels = 4,
    filterOf = (_y: number): number => 0,
  }: { channels?: number; filterOf?: (y: number) => number } = {},
): Buffer => {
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
  ihdr[9] = channels === 4 ? 6 : 2; // RGBA / RGB
  const stride = width * channels;
  const raw = Buffer.alloc((stride + 1) * height);
  const at = (y: number, i: number) =>
    y >= 0 && i >= 0 ? rgba[y * stride + i] : 0;
  for (let y = 0; y < height; y++) {
    const f = filterOf(y);
    raw[y * (stride + 1)] = f;
    for (let i = 0; i < stride; i++) {
      const left = at(y, i - channels);
      const up = at(y - 1, i);
      const upLeft = at(y - 1, i - channels);
      const p = left + up - upLeft;
      const pa = Math.abs(p - left);
      const pb = Math.abs(p - up);
      const pc = Math.abs(p - upLeft);
      const predictor = [
        0,
        left,
        up,
        (left + up) >> 1,
        pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft,
      ][f];
      raw[y * (stride + 1) + 1 + i] = (at(y, i) - predictor) & 0xff;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
};

/** 幅・高さと、各画素の RGBA を返す関数から PNG の base64 を作る */
const pngBase64Of = (
  width: number,
  height: number,
  pixel: (x: number, y: number) => [number, number, number, number],
): string => {
  const rgba = Buffer.alloc(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      rgba.set(pixel(x, y), (y * width + x) * 4);
    }
  }
  return encodeTestPng(width, height, rgba).toString('base64');
};

const decodeJpeg = (base64: string) =>
  jpeg.decode(Buffer.from(base64, 'base64'));

describe('compactPreviewPage', () => {
  it('A4 200DPI（1654x2339）の PNG を、長辺 PREVIEW_MAX_EDGE_PX の JPEG にする', () => {
    const page = {
      page: 2,
      pngBase64: pngBase64Of(1654, 2339, () => [0, 0, 0, 255]),
    };
    const result = compactPreviewPage(page);
    expect(result).not.toBeNull();
    expect(result?.page).toBe(2);
    expect(result?.mimeType).toBe('image/jpeg');
    const decoded = decodeJpeg(result!.pngBase64);
    expect(decoded.height).toBe(PREVIEW_MAX_EDGE_PX);
    expect(decoded.width).toBe(Math.round((1654 * PREVIEW_MAX_EDGE_PX) / 2339));
    // 黒は黒のまま（JPEG の誤差の範囲）
    expect(decoded.data[0]).toBeLessThan(16);
  });

  it('透明な部分は紙の白にする（JPEG は透明を持てない）', () => {
    const result = compactPreviewPage({
      page: 1,
      pngBase64: pngBase64Of(40, 40, () => [0, 0, 0, 0]),
    });
    const decoded = decodeJpeg(result!.pngBase64);
    expect(decoded.data[0]).toBeGreaterThan(240);
    expect(decoded.data[1]).toBeGreaterThan(240);
    expect(decoded.data[2]).toBeGreaterThan(240);
  });

  it('長辺が上限以下の画像は拡大しない', () => {
    const result = compactPreviewPage({
      page: 1,
      pngBase64: pngBase64Of(30, 20, () => [255, 0, 0, 255]),
    });
    const decoded = decodeJpeg(result!.pngBase64);
    expect([decoded.width, decoded.height]).toEqual([30, 20]);
  });

  it('展開するには大きすぎる PNG は、展開せずに null（ヘッダの幅・高さで判定する）', () => {
    // 画素のデータは 1 行分も無いが、ヘッダだけで判定するので展開しない（展開すれば失敗する）
    const header = encodeTestPng(1, 1, Buffer.alloc(4));
    // IHDR の幅・高さを A0 200DPI 相当に書き換える（CRC は合わないが読む前に判定する）
    header.writeUInt32BE(6622, 16);
    header.writeUInt32BE(9361, 20);
    expect(6622 * 9361).toBeGreaterThan(PREVIEW_MAX_DECODE_PIXELS);
    // 壊れた PNG は展開しても null になるので、展開を呼ばないことを直接確かめる
    const read = jest.spyOn(PNG.sync, 'read');
    try {
      expect(
        compactPreviewPage({ page: 1, pngBase64: header.toString('base64') }),
      ).toBeNull();
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  it('上限以下の画素数なら展開する（A3 200DPI の画素数は上限に収まる）', () => {
    expect(2339 * 3307).toBeLessThanOrEqual(PREVIEW_MAX_DECODE_PIXELS);
    const result = compactPreviewPage({
      page: 1,
      pngBase64: pngBase64Of(100, 50, () => [0, 0, 255, 255]),
    });
    expect(result?.mimeType).toBe('image/jpeg');
  });

  it('PNG として読めないものは null', () => {
    expect(
      compactPreviewPage({ page: 1, pngBase64: 'iVBORw0KGgo=' }),
    ).toBeNull();
    expect(compactPreviewPage({ page: 1, pngBase64: '' })).toBeNull();
  });
});

// 行ごとの展開（decodeScaledOnWhite）が、pngjs で全体を展開して縮小した結果と一致すること
describe('decodeScaledOnWhite', () => {
  it.each([
    ['RGB', 3],
    ['RGBA', 4],
  ])('%s・フィルタ 0〜4 で pngjs の結果と一致する', (_label, channels) => {
    const width = 37;
    const height = 23;
    let seed = channels;
    const random = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed & 0xff;
    };
    const pixels = Buffer.alloc(width * height * channels);
    for (let i = 0; i < pixels.length; i++) pixels[i] = random();
    const png = encodeTestPng(width, height, pixels, {
      channels,
      filterOf: (y) => y % 5,
    });
    const [tw, th] = [11, 7];
    const decoded = PNG.sync.read(png);
    expect(decodeScaledOnWhite(png, tw, th)).toEqual(
      downscaleOnWhite(decoded.data, width, height, tw, th),
    );
    // 縮小しないとき（1:1）も一致する
    expect(decodeScaledOnWhite(png, width, height)).toEqual(
      downscaleOnWhite(decoded.data, width, height, width, height),
    );
  });

  it('IHDR から決まる大きさを超えて展開される PNG は展開せず、pngjs でも読まない', () => {
    const width = 4;
    const height = 4;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const chunk = (type: string, data: Buffer) => {
      const head = Buffer.alloc(8);
      head.writeUInt32BE(data.length, 0);
      head.write(type, 4, 'ascii');
      return Buffer.concat([head, data, Buffer.alloc(4)]);
    };
    // 必要な (4*4+1)*4 = 68 バイトより大きく展開される IDAT
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(Buffer.alloc(1_000_000))),
      chunk('IEND', Buffer.alloc(0)),
    ]);
    const read = jest.spyOn(PNG.sync, 'read');
    expect(decodeScaledOnWhite(png, 2, 2)).toBeNull();
    expect(
      compactPreviewPage({ page: 1, pngBase64: png.toString('base64') }),
    ).toBeNull();
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });

  it('RGB に透過色（tRNS）があれば null にし、compactPreviewPage は pngjs の結果（透過色は白）にする', () => {
    const width = 4;
    const height = 4;
    const png = encodeTestPng(width, height, Buffer.alloc(width * height * 3), {
      channels: 3,
    });
    // IHDR の直後に tRNS（黒を透過色にする）を差し込む
    const trns = Buffer.alloc(18);
    trns.writeUInt32BE(6, 0);
    trns.write('tRNS', 4, 'ascii');
    trns.writeUInt32BE(zlib.crc32(trns.subarray(4, 14)) >>> 0, 14);
    const withTrns = Buffer.concat([
      png.subarray(0, 33),
      trns,
      png.subarray(33),
    ]);
    expect(decodeScaledOnWhite(withTrns, width, height)).toBeNull();
    const out = compactPreviewPage({
      page: 1,
      pngBase64: withTrns.toString('base64'),
    });
    expect(out?.mimeType).toBe('image/jpeg');
    const decoded = jpeg.decode(Buffer.from(out!.pngBase64, 'base64'));
    // 黒は透過色なので、白地に重ねて白になる
    expect(decoded.data[0]).toBeGreaterThan(240);
  });

  it('8bit の RGB / RGBA 以外は null（pngjs で読む）', () => {
    const png = encodeTestPng(2, 2, Buffer.alloc(16));
    png[24] = 16; // ビット深度を 16 にする（CRC は見ない）
    expect(decodeScaledOnWhite(png, 1, 1)).toBeNull();
  });
});

describe('compactPreviewPage の pngjs の経路', () => {
  it('行ごとに展開できない形式（16bit）は pngjs で読んで JPEG にする', () => {
    const width = 6;
    const height = 4;
    const png = new PNG({ width, height, bitDepth: 16, colorType: 6 });
    for (let i = 0; i < width * height; i++) {
      png.data.set([255, 0, 128, 255], i * 4);
    }
    const buf = PNG.sync.write(png, { bitDepth: 16, colorType: 6 });
    expect(buf[24]).toBe(16);
    expect(decodeScaledOnWhite(buf, width, height)).toBeNull();
    const out = compactPreviewPage({
      page: 1,
      pngBase64: buf.toString('base64'),
    });
    expect(out?.mimeType).toBe('image/jpeg');
    const decoded = jpeg.decode(Buffer.from(out!.pngBase64, 'base64'));
    expect([decoded.width, decoded.height]).toEqual([width, height]);
    // pngjs で読んで縮小した色と同じ（JPEG の誤差を許す）
    const expected = downscaleOnWhite(
      PNG.sync.read(buf).data,
      width,
      height,
      width,
      height,
    );
    for (let c = 0; c < 3; c++) {
      expect(Math.abs(decoded.data[c] - expected[c])).toBeLessThan(16);
    }
  });
});

describe('compactPreviewPages', () => {
  it('作り直せたページは JPEG、作り直せなかったページは元の PNG のまま（mimeType で区別）', async () => {
    const ok = pngBase64Of(10, 10, () => [255, 255, 255, 255]);
    const pages = await compactPreviewPages([
      { page: 1, pngBase64: ok },
      { page: 2, pngBase64: 'iVBORw0KGgo=' },
    ]);
    expect(pages.map((p) => [p.page, p.mimeType])).toEqual([
      [1, 'image/jpeg'],
      [2, 'image/png'],
    ]);
    expect(pages[1].pngBase64).toBe('iVBORw0KGgo=');
  });
});

// 本番の 1/16 vCPU で変換がイベントループを数秒止めないよう、ワーカーで行う（PR #245 の指摘）
describe('ワーカーでの変換', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'preview-worker-'));
  const workerFile = (name: string, body: string) => {
    const file = path.join(dir, name);
    writeFileSync(file, body);
    return file;
  };
  const pages = [{ page: 1, pngBase64: 'iVBORw0KGgo=' }];

  it('ts のまま動かすとき（ワーカーのファイルが無い）は、この場で変換する', async () => {
    expect(PREVIEW_WORKER_PATH).toMatch(/preview-image-worker\.js$/);
    const ok = pngBase64Of(4, 4, () => [0, 0, 0, 255]);
    const out = await compactPreviewPages(
      [{ page: 1, pngBase64: ok }],
      path.join(dir, 'missing.js'),
    );
    expect(out[0].mimeType).toBe('image/jpeg');
  });

  // 本番で動くワーカー（dist/tools/preview-image-worker.js）と同じ形に変換したものを動かす。
  // jest は ts のまま動くので、PREVIEW_WORKER_PATH には何も無い（セルフレビューの指摘）
  it('本物のワーカーで JPEG に変換する', async () => {
    const out = path.join(
      __dirname,
      '..',
      '..',
      'node_modules',
      '.cache',
      'preview-worker-spec',
    );
    mkdirSync(out, { recursive: true });
    const options = {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    };
    for (const name of ['preview-image', 'preview-image-worker']) {
      const source = readFileSync(path.join(__dirname, `${name}.ts`), 'utf8');
      writeFileSync(
        path.join(out, `${name}.js`),
        ts.transpileModule(source, { compilerOptions: options }).outputText,
      );
    }
    const ok = pngBase64Of(40, 20, () => [0, 0, 0, 255]);
    const pages = await runPreviewWorker(
      [{ page: 1, pngBase64: ok }],
      path.join(out, 'preview-image-worker.js'),
    );
    expect(pages?.map((p) => [p.page, p.mimeType])).toEqual([
      [1, 'image/jpeg'],
    ]);
    const decoded = jpeg.decode(Buffer.from(pages![0].pngBase64, 'base64'));
    expect([decoded.width, decoded.height]).toEqual([40, 20]);

    // Claude 向けの作り直し方（PRJ-3-3452）もワーカーへ届く（落とすと 1200px のままになり、
    // A4 1 ページが Claude の予算に収まらず画面に画像が出なくなる）
    // 長辺が 800px を超え 1200px 以下（Claude 向けだけ縮み、既定では縮まない）。小さく保つのは、
    // CI でワーカーの起動と変換に時間がかかるため（5 秒の既定で時間切れになった）
    const wide = pngBase64Of(1000, 100, () => [0, 0, 0, 255]);
    const forClaude = await runPreviewWorker(
      [{ page: 1, pngBase64: wide }],
      path.join(out, 'preview-image-worker.js'),
      undefined,
      CLAUDE_PREVIEW_COMPACT,
    );
    const claudeDecoded = jpeg.decode(
      Buffer.from(forClaude![0].pngBase64, 'base64'),
    );
    expect([claudeDecoded.width, claudeDecoded.height]).toEqual([800, 80]);
    const byDefault = await runPreviewWorker(
      [{ page: 1, pngBase64: wide }],
      path.join(out, 'preview-image-worker.js'),
    );
    const defaultDecoded = jpeg.decode(
      Buffer.from(byDefault![0].pngBase64, 'base64'),
    );
    expect([defaultDecoded.width, defaultDecoded.height]).toEqual([1000, 100]);
  }, 30_000);

  it('ワーカーの結果を使う', async () => {
    const file = workerFile(
      'ok.js',
      "const { parentPort, workerData } = require('node:worker_threads');" +
        "parentPort.postMessage(workerData.pages.map((p) => ({ ...p, pngBase64: 'X', mimeType: 'image/jpeg' })));",
    );
    await expect(compactPreviewPages(pages, file)).resolves.toEqual([
      { page: 1, pngBase64: 'X', mimeType: 'image/jpeg' },
    ]);
  });

  it('ワーカーが落ちたら、この場でやり直さず元の PNG のまま返す', async () => {
    const file = workerFile('throw.js', "throw new Error('boom');");
    await expect(compactPreviewPages(pages, file)).resolves.toEqual([
      { page: 1, pngBase64: 'iVBORw0KGgo=', mimeType: 'image/png' },
    ]);
  });

  it('ワーカーは同時に 1 つだけ動かす', async () => {
    const log = path.join(dir, 'concurrency.log');
    writeFileSync(log, '');
    const file = workerFile(
      'slow.js',
      "const { parentPort, workerData } = require('node:worker_threads');" +
        "const fs = require('node:fs');" +
        `fs.appendFileSync(${JSON.stringify(log)}, 'start ');` +
        'setTimeout(() => {' +
        `fs.appendFileSync(${JSON.stringify(log)}, 'end ');` +
        "parentPort.postMessage(workerData.pages.map((p) => ({ ...p, mimeType: 'image/jpeg' })));" +
        '}, 100);',
    );
    await Promise.all([
      compactPreviewPages(pages, file),
      compactPreviewPages(pages, file),
    ]);
    expect(readFileSync(log, 'utf8')).toBe('start end start end ');
  });

  it('締め切りは順番待ちも含めて数え、過ぎたら変換せず元の PNG を返す', async () => {
    const file = workerFile('hang2.js', 'setInterval(() => {}, 1000);');
    const ok = workerFile(
      'ok2.js',
      "const { parentPort, workerData } = require('node:worker_threads');" +
        "parentPort.postMessage(workerData.pages.map((p) => ({ ...p, mimeType: 'image/jpeg' })));",
    );
    const started = Date.now();
    const [first, second] = await Promise.all([
      compactPreviewPages(pages, file, 200),
      compactPreviewPages(pages, ok, 100),
    ]);
    expect(first[0].mimeType).toBe('image/png');
    // 2 つ目は 1 つ目（200ms）を待つ間に締め切り（100ms）を過ぎたので、ワーカーを動かさない
    expect(second[0].mimeType).toBe('image/png');
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it('ワーカーが何も返さずに終わったら null', async () => {
    const file = workerFile('exit.js', '');
    await expect(runPreviewWorker(pages, file)).resolves.toBeNull();
  });

  it('時間切れならワーカーを止めて null', async () => {
    const file = workerFile('hang.js', 'setInterval(() => {}, 1000);');
    await expect(runPreviewWorker(pages, file, 50)).resolves.toBeNull();
  });
});

describe('widgetPreviewPages', () => {
  const page = (n: number, chars: number) => ({
    page: n,
    pngBase64: 'A'.repeat(chars),
    mimeType: 'image/jpeg' as const,
  });

  it('先頭から、base64 の合計が上限に収まる分だけ載せる', () => {
    const half = Math.floor(WIDGET_PREVIEW_MAX_BASE64_CHARS / 2);
    expect(
      widgetPreviewPages([page(1, half), page(2, half), page(3, 8)]).map(
        (p) => p.page,
      ),
    ).toEqual([1, 2]);
  });

  it('1 枚目だけで上限を超えるときは何も載せない', () => {
    expect(
      widgetPreviewPages([page(1, WIDGET_PREVIEW_MAX_BASE64_CHARS + 1)]),
    ).toEqual([]);
  });

  it('空なら空', () => {
    expect(widgetPreviewPages([])).toEqual([]);
  });
});
