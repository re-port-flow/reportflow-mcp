import { existsSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';
import jpeg from 'jpeg-js';
import { PNG } from 'pngjs';
import type { DesignOpsPngPage } from '../design-ops-client.js';

/**
 * ツール結果に載せるプレビュー画像を小さくする（PRJ-3-3211）。
 *
 * API のプレビューは content-service が 200DPI の PNG で返す（A4 で 1654x2339px）。帳票の
 * 背景画像があると 1 ページで base64 が約 1MB になり、同じ画像をモデル向けの content と
 * ウィジェット向けの _meta の 2 か所に載せていたので、結果は 2MB を超えた。ChatGPT は
 * 大きすぎるツール結果を `{"structuredContent":{"truncated":true,...}}` に置き換えて捨てる
 * （2026-12-06 本番の会話で確認）ので、ウィジェットに view も画像も変更案も届かず、
 * 「現在のテンプレート / プレビュー画像はありません」だけが出て「適用」が出なかった。
 *
 * 長辺を縮めた JPEG に作り直して載せる。読めない PNG は作り直さずに元のまま返し、
 * 載せるかどうかは呼び出し側の予算で決める。
 */

/** 縮小後の長辺（px）。A4 で約 105DPI 相当。文字の位置・揃え・重なりを見分けられる大きさ */
export const PREVIEW_MAX_EDGE_PX = 1200;
/** JPEG の品質（0〜100） */
export const PREVIEW_JPEG_QUALITY = 75;

/** プレビュー画像の作り直し方（長辺の px と JPEG の品質） */
export type PreviewCompactOptions = { maxEdgePx: number; quality: number };

export const DEFAULT_PREVIEW_COMPACT: PreviewCompactOptions = {
  maxEdgePx: PREVIEW_MAX_EDGE_PX,
  quality: PREVIEW_JPEG_QUALITY,
};

/**
 * Claude 向けの作り直し方（PRJ-3-3452）。Claude は結果が約 15 万字を超えると UI を描画しないので、
 * A4 1 ページを画面向けの予算（約 10 万字）に収める。既定（1200px・75）では帳票 1 ページが
 * base64 で約 24 万字になった（罫線と文字の多い A4 の合成画像。2026-12-20 に手元で測定）。
 * 800px は A4 で約 70DPI 相当で、配置・揃え・重なりは見分けられる
 */
export const CLAUDE_PREVIEW_COMPACT: PreviewCompactOptions = {
  maxEdgePx: 800,
  quality: 60,
};

export type PreviewImageMimeType = 'image/png' | 'image/jpeg';

/**
 * ツール結果に載せるプレビュー画像。キー名 `pngBase64` は以前の版のウィジェット
 * （ホストがキャッシュした HTML）でも読めるよう変えない。中身の形式は `mimeType` で示す。
 */
export type PreviewImagePage = DesignOpsPngPage & {
  mimeType: PreviewImageMimeType;
};

/**
 * RGBA を白地に重ねて、面積平均で縮小した RGBA を返す（帳票の透明部分は紙の白にする）。
 */
export const downscaleOnWhite = (
  src: Buffer,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number,
): Buffer => {
  const out = Buffer.alloc(targetWidth * targetHeight * 4);
  const sx = width / targetWidth;
  const sy = height / targetHeight;
  for (let ty = 0; ty < targetHeight; ty++) {
    const y0 = Math.floor(ty * sy);
    const y1 = Math.max(y0 + 1, Math.min(height, Math.floor((ty + 1) * sy)));
    for (let tx = 0; tx < targetWidth; tx++) {
      const x0 = Math.floor(tx * sx);
      const x1 = Math.max(x0 + 1, Math.min(width, Math.floor((tx + 1) * sx)));
      let r = 0;
      let g = 0;
      let b = 0;
      let n = 0;
      for (let y = y0; y < y1; y++) {
        let i = (y * width + x0) * 4;
        for (let x = x0; x < x1; x++, i += 4) {
          const a = src[i + 3] / 255;
          const white = 255 * (1 - a);
          r += src[i] * a + white;
          g += src[i + 1] * a + white;
          b += src[i + 2] * a + white;
          n++;
        }
      }
      const o = (ty * targetWidth + tx) * 4;
      out[o] = Math.round(r / n);
      out[o + 1] = Math.round(g / n);
      out[o + 2] = Math.round(b / n);
      out[o + 3] = 255;
    }
  }
  return out;
};

/**
 * 展開してよい画素数の上限。展開は幅×高さ×4 バイトの RGBA を一度に確保する（inflate の分も
 * 別に持つ）ので、大きな用紙（A0 を 200DPI で描くと 6622x9361px・RGBA だけで約 248MB）は
 * 展開しない。A3（2339x3307px）は収まる。
 */
export const PREVIEW_MAX_DECODE_PIXELS = 12_000_000;

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

/** 展開する前に PNG のヘッダ（IHDR）から幅・高さを読む。PNG でなければ null */
const pngSizeOf = (buf: Buffer): { width: number; height: number } | null => {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return null;
  if (buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
};

/** IHDR が 8bit・インターレース無しの RGB / RGBA か（decodeScaledOnWhite が扱う形式か） */
const isRowDecodable = (buf: Buffer): boolean => {
  if (
    !(
      buf.length >= 33 &&
      buf.toString('ascii', 12, 16) === 'IHDR' &&
      buf[24] === 8 &&
      (buf[25] === 2 || buf[25] === 6) &&
      buf[28] === 0
    )
  )
    return false;
  // 透過色の指定（tRNS。IDAT より前に置かれる）があれば pngjs に任せる
  for (let offset = 8; offset + 8 <= buf.length; ) {
    const type = buf.toString('ascii', offset + 4, offset + 8);
    if (type === 'tRNS') return false;
    if (type === 'IDAT' || type === 'IEND') return true;
    offset += 12 + buf.readUInt32BE(offset);
  }
  return true;
};

/** 縮小先の 1 画素が受け持つ元の範囲 [start, end) を、元の座標ごとの縮小先の番号にする（範囲外は -1） */
const targetIndexOf = (source: number, target: number): Int32Array => {
  const map = new Int32Array(source).fill(-1);
  const step = source / target;
  for (let t = 0; t < target; t++) {
    const start = Math.floor(t * step);
    const end = Math.max(
      start + 1,
      Math.min(source, Math.floor((t + 1) * step)),
    );
    for (let i = start; i < end; i++) map[i] = t;
  }
  return map;
};

const paeth = (a: number, b: number, c: number): number => {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
};

/**
 * 8bit・インターレース無しの RGB / RGBA の PNG を、行ごとにフィルタを戻しながら白地に重ねて
 * 縮小する（downscaleOnWhite と同じ結果）。画像全体の RGBA を作らないので、展開に使うのは
 * inflate した分（幅×高さ×3〜4 バイト）と縮小後の分だけで済む。本番のコンテナはメモリ 256MiB で、
 * pngjs で全体を展開すると A4 1 ページで RSS が約 105MB 増えた（2026-12-07 の手元の計測）。
 * それ以外の形式は null（呼び出し側が pngjs で読む）
 */
export const decodeScaledOnWhite = (
  buf: Buffer,
  targetWidth: number,
  targetHeight: number,
): Buffer | null => {
  let offset = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Buffer[] = [];
  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString('ascii', offset + 4, offset + 8);
    const body = buf.subarray(offset + 8, offset + 8 + length);
    if (body.length !== length) return null;
    if (type === 'IHDR') {
      if (length < 13) return null;
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const [depth, color, compression, filter, interlace] = body.subarray(
        8,
        13,
      );
      if (depth !== 8 || compression !== 0 || filter !== 0 || interlace !== 0)
        return null;
      if (color === 2) channels = 3;
      else if (color === 6) channels = 4;
      else return null;
    } else if (type === 'tRNS') {
      // 透過色の指定は pngjs に任せる（その色を透明として白地に重ねる結果を pngjs と揃える）
      return null;
    } else if (type === 'IDAT') {
      idat.push(body);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (!(width > 0 && height > 0 && channels > 0 && idat.length > 0))
    return null;
  const stride = width * channels;
  let data: Buffer;
  try {
    // 展開後の大きさは IHDR から決まる。それを超える（余分なデータ・圧縮爆弾）なら展開しない。
    // Buffer はワーカーのヒープ上限（resourceLimits）の外に確保されるので、ここで抑える
    data = zlib.inflateSync(Buffer.concat(idat), {
      maxOutputLength: (stride + 1) * height,
    });
  } catch {
    return null;
  }
  if (data.length < (stride + 1) * height) return null;

  const tx = targetIndexOf(width, targetWidth);
  const ty = targetIndexOf(height, targetHeight);
  const out = Buffer.alloc(targetWidth * targetHeight * 4);
  const acc = new Float64Array(targetWidth * 3);
  const count = new Float64Array(targetWidth);
  let prev = -1;
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1) + 1;
    const filterType = data[row - 1];
    // フィルタを戻す（data の中で書き換える。前の行は既に戻してある）
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? data[row + i - channels] : 0;
      const up = prev >= 0 ? data[prev + i] : 0;
      const upLeft = prev >= 0 && i >= channels ? data[prev + i - channels] : 0;
      const raw = data[row + i];
      let value: number;
      switch (filterType) {
        case 0:
          value = raw;
          break;
        case 1:
          value = raw + left;
          break;
        case 2:
          value = raw + up;
          break;
        case 3:
          value = raw + ((left + up) >> 1);
          break;
        case 4:
          value = raw + paeth(left, up, upLeft);
          break;
        default:
          return null;
      }
      data[row + i] = value & 0xff;
    }
    prev = row;
    const t = ty[y];
    if (t < 0) continue;
    for (let x = 0; x < width; x++) {
      const c = tx[x];
      if (c < 0) continue;
      const i = row + x * channels;
      const a = channels === 4 ? data[i + 3] / 255 : 1;
      const white = 255 * (1 - a);
      acc[c * 3] += data[i] * a + white;
      acc[c * 3 + 1] += data[i + 1] * a + white;
      acc[c * 3 + 2] += data[i + 2] * a + white;
      count[c]++;
    }
    // 縮小先の行が受け持つ最後の元の行なら書き出す
    if (y + 1 >= height || ty[y + 1] !== t) {
      for (let c = 0; c < targetWidth; c++) {
        const o = (t * targetWidth + c) * 4;
        const n = count[c] || 1;
        out[o] = Math.round(acc[c * 3] / n);
        out[o + 1] = Math.round(acc[c * 3 + 1] / n);
        out[o + 2] = Math.round(acc[c * 3 + 2] / n);
        out[o + 3] = 255;
      }
      acc.fill(0);
      count.fill(0);
    }
  }
  return out;
};

/**
 * 1 ページの PNG を縮小した JPEG にする。PNG として読めない・展開するには大きすぎるときは
 * null（呼び出し側は元の PNG のまま扱い、結果の予算で載らなければ案内に回す）
 */
export const compactPreviewPage = (
  page: DesignOpsPngPage,
  options: PreviewCompactOptions = DEFAULT_PREVIEW_COMPACT,
): PreviewImagePage | null => {
  const buf = Buffer.from(page.pngBase64, 'base64');
  const size = pngSizeOf(buf);
  if (!size || size.width * size.height > PREVIEW_MAX_DECODE_PIXELS)
    return null;
  const { width, height } = size;
  if (!(width > 0 && height > 0)) return null;
  const scale = Math.min(1, options.maxEdgePx / Math.max(width, height));
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));
  let data = decodeScaledOnWhite(buf, targetWidth, targetHeight);
  // 行ごとに展開できる形式で失敗したもの（壊れている・展開すると大きすぎる）は pngjs でも読まない
  if (!data && isRowDecodable(buf)) return null;
  if (!data) {
    // パレット・16bit・インターレースなど。全体を展開して縮小する
    let png: PNG;
    try {
      png = PNG.sync.read(buf);
    } catch {
      return null;
    }
    if (png.width !== width || png.height !== height) return null;
    data = downscaleOnWhite(png.data, width, height, targetWidth, targetHeight);
  }
  const encoded = jpeg.encode(
    { data, width: targetWidth, height: targetHeight },
    options.quality,
  );
  return {
    page: page.page,
    pngBase64: Buffer.from(encoded.data).toString('base64'),
    mimeType: 'image/jpeg',
  };
};

/** 次のイベントループの周回まで待つ（同期の変換の間に、ほかのリクエストを処理させる） */
const yieldToEventLoop = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

/** 変換用のワーカーのファイル（ビルド後の dist にだけある。ts のまま動かすテストには無い） */
export const PREVIEW_WORKER_PATH = path.join(
  __dirname,
  'preview-image-worker.js',
);

/**
 * ワーカーでの変換を待つ上限。本番のコンテナは 1/16 vCPU（`wrangler containers info` で
 * vcpu 0.0625 を確認。2026-12-07）で、手元で 1 ページ 0.3〜0.6 秒の変換が 1 ページ数秒〜10 秒に
 * なりうる。3 ページでも収まり、API の確認用描画（最大 200 秒）より十分短い値にする
 */
export const PREVIEW_WORKER_TIMEOUT_MS = 60_000;

/**
 * ワーカーの V8 ヒープの上限。jpeg-js のエンコードは JS の配列を多く使い、上限が無いと GC が
 * 遅れて RSS が積み上がる（手元の計測で、同時 3 回 × 3 ページの RSS のピークが +179MB → +87MB）。
 * 16MB では A4 1 ページで out of memory になったので、余裕を取って 48MB にする。超えたときは
 * ワーカーだけが止まり、元の PNG を返す
 */
const PREVIEW_WORKER_RESOURCE_LIMITS = {
  maxOldGenerationSizeMb: 48,
  maxYoungGenerationSizeMb: 8,
};

/** ワーカーへ渡すもの（preview-image-worker.ts） */
export type PreviewWorkerInput = {
  pages: DesignOpsPngPage[];
  options: PreviewCompactOptions;
};

const asPng = (pages: DesignOpsPngPage[]): PreviewImagePage[] =>
  pages.map((page) => ({ ...page, mimeType: 'image/png' as const }));

/**
 * ワーカーで変換する。失敗・時間切れのときは null（ワーカーは止める）
 */
export const runPreviewWorker = (
  pages: DesignOpsPngPage[],
  workerPath: string = PREVIEW_WORKER_PATH,
  timeoutMs: number = PREVIEW_WORKER_TIMEOUT_MS,
  options: PreviewCompactOptions = DEFAULT_PREVIEW_COMPACT,
): Promise<PreviewImagePage[] | null> =>
  new Promise((resolve) => {
    let worker: Worker;
    try {
      worker = new Worker(workerPath, {
        workerData: { pages, options } satisfies PreviewWorkerInput,
        resourceLimits: PREVIEW_WORKER_RESOURCE_LIMITS,
      });
    } catch {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (result: PreviewImagePage[] | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      void worker.terminate().catch(() => undefined);
      resolve(result);
    };
    // 失敗すると画像が予算に収まらず、プレビューが出ない状態に黙って戻るので、ログに残す
    const fail = (why: string) => {
      if (!done) console.error(`[reportflow-mcp] preview worker: ${why}`);
      finish(null);
    };
    const timer = setTimeout(() => fail(`timeout ${timeoutMs}ms`), timeoutMs);
    worker.once('message', (result: unknown) =>
      Array.isArray(result)
        ? finish(result as PreviewImagePage[])
        : fail('unexpected message'),
    );
    worker.once('error', (err) => fail(`error ${err.message}`));
    worker.once('exit', (code) => fail(`exit ${code} without result`));
  });

/**
 * 同時に動かすワーカーは 1 つにする。本番は 1/16 vCPU なので並べても速くならず、ワーカーごとの
 * isolate と展開した画像（A3 で約 31MB）のメモリだけが積み上がる。締め切りは順番待ちも含めて
 * 数える（compactPreviewPages）
 */
let workerQueue: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(task: () => Promise<T>): Promise<T> => {
  const run = workerQueue.then(task, task);
  workerQueue = run.catch(() => undefined);
  return run;
};

/**
 * プレビューの全ページを縮小した JPEG にする。作り直せなかったページは元の PNG のまま返す
 * （大きすぎれば呼び出し側の予算で載らない）。
 *
 * 変換は純 JS の同期処理（A4 200DPI の背景画像付き 1 ページで手元 0.3〜0.6 秒。2026-12-07）で、
 * 本番の 1/16 vCPU では 1 ページで数秒かかりうる。メインスレッドで行うと、その間ほかの
 * セッションのリクエストも止まるので、ワーカーで行う。ワーカーが失敗・時間切れのときは
 * 作り直さずに元の PNG を返す（同じ変換をメインスレッドでやり直さない）。ワーカーのファイルが
 * 無い（ts のまま動かす開発・テスト）ときだけ、ページごとにイベントループへ返しながらここで行う。
 */
export const compactPreviewPages = async (
  pages: DesignOpsPngPage[],
  workerPath: string = PREVIEW_WORKER_PATH,
  timeoutMs: number = PREVIEW_WORKER_TIMEOUT_MS,
  options: PreviewCompactOptions = DEFAULT_PREVIEW_COMPACT,
): Promise<PreviewImagePage[]> => {
  if (pages.length === 0) return [];
  if (existsSync(workerPath)) {
    // 締め切りは呼ばれた時刻から数える。前のワーカーを待つ間に過ぎたら変換しない
    const deadline = Date.now() + timeoutMs;
    const converted = await oneAtATime(() => {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        console.error('[reportflow-mcp] preview worker: queue timeout');
        return Promise.resolve(null);
      }
      return runPreviewWorker(pages, workerPath, remaining, options);
    });
    return converted ?? asPng(pages);
  }
  return compactPreviewPagesInline(pages, options);
};

/** 呼び出し元のスレッドで変換する（ワーカーの中と、ワーカーのファイルが無いときに使う） */
export const compactPreviewPagesInline = async (
  pages: DesignOpsPngPage[],
  options: PreviewCompactOptions = DEFAULT_PREVIEW_COMPACT,
): Promise<PreviewImagePage[]> => {
  const out: PreviewImagePage[] = [];
  for (const page of pages) {
    await yieldToEventLoop();
    out.push(
      compactPreviewPage(page, options) ?? {
        ...page,
        mimeType: 'image/png' as const,
      },
    );
  }
  return out;
};

/**
 * 画像 1 種類（ウィジェット向け・モデル向けのそれぞれ）の base64 の合計の上限。同じ画像が
 * 両方に載るので、画像だけで約 2 倍になる。
 */
export const WIDGET_PREVIEW_MAX_BASE64_CHARS = 350_000;

/**
 * ツール結果全体（JSON）の上限。ChatGPT は約 1MiB を超える結果を捨てる（2026-12-06 に
 * `original_bytes` 1048532 で捨てられた。数え方は未確認）ので、十分下に置く。
 */
export const RESULT_MAX_BYTES = 900_000;
/** 本文（content の text）など、予算の計算で数えない部分のための余白 */
const RESULT_RESERVE_BYTES = 16_000;

/**
 * 画像以外の部分（structuredContent は `_meta['reportflow/view']` にも重ねて載るので 2 回、
 * 変更案の batch など）を JSON にしたバイト数を結果の上限から引き、残りを画像の予算にする。
 * 戻り値は画像 1 種類あたりの base64 の文字数（base64 は ASCII なので文字数 = バイト数）。
 */
export const previewImageBudget = (...nonImageParts: unknown[]): number =>
  previewImageBudgetWithin(RESULT_MAX_BYTES, ...nonImageParts);

/**
 * Claude（claude.ai / Desktop）が UI を描画する結果の大きさの上限に合わせた、結果全体の上限。
 * Claude は結果がおよそ 15 万字を超えると UI（編集画面と「適用」ボタン）を描画しない
 * （Claude の MCP Apps troubleshooting）。バイト数は文字数以上になる（日本語は 1 字 3 バイト）
 * ので、バイトで 14 万に抑えれば文字数でも 15 万を下回る（PRJ-3-3452）。
 */
export const CLAUDE_RESULT_MAX_BYTES = 140_000;

/**
 * 画面（ウィジェット）向けとモデル向けの画像の予算。`modelImages: false` のときはモデルに画像を
 * 付けず、2 つ分の予算を画面に回す（Claude 向け。PRJ-3-3452）。
 */
export const previewImageBudgets = (
  options: { resultMaxBytes?: number; modelPreviewImages?: boolean },
  ...nonImageParts: unknown[]
): { widget: number; model: number } => {
  const perSide = previewImageBudgetWithin(
    options.resultMaxBytes ?? RESULT_MAX_BYTES,
    ...nonImageParts,
  );
  return options.modelPreviewImages === false
    ? {
        widget: Math.min(WIDGET_PREVIEW_MAX_BASE64_CHARS, perSide * 2),
        model: 0,
      }
    : { widget: perSide, model: perSide };
};

/** {@link previewImageBudget} の結果全体の上限を指定する版。 */
export const previewImageBudgetWithin = (
  resultMaxBytes: number,
  ...nonImageParts: unknown[]
): number => {
  const used = nonImageParts.reduce<number>(
    (n, part) => n + Buffer.byteLength(JSON.stringify(part) ?? ''),
    RESULT_RESERVE_BYTES,
  );
  return Math.max(
    0,
    Math.min(
      WIDGET_PREVIEW_MAX_BASE64_CHARS,
      Math.floor((resultMaxBytes - used) / 2),
    ),
  );
};

/** ウィジェットへ載せるページ（先頭から、合計が上限に収まる分だけ） */
export const widgetPreviewPages = (
  pages: PreviewImagePage[],
  maxChars: number = WIDGET_PREVIEW_MAX_BASE64_CHARS,
): PreviewImagePage[] => {
  const kept: PreviewImagePage[] = [];
  let total = 0;
  for (const page of pages) {
    if (total + page.pngBase64.length > maxChars) break;
    total += page.pngBase64.length;
    kept.push(page);
  }
  return kept;
};
