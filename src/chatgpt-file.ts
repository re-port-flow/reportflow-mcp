import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { cancelQuietly, discardBody } from './discard-body.js';

/**
 * ChatGPT がツールへ渡したファイルを受け取る（PRJ-3-3371）。
 *
 * ChatGPT は、`_meta["openai/fileParams"]` に挙げた引数へ「一時的なダウンロード URL と file_id」を
 * 入れて呼ぶ（一次資料: OpenAI Plugins reference の fileParams）。ここではその URL から画像を 1 枚だけ
 * 読み、PNG / JPEG であることを中身で確かめる。
 *
 * - 取得先は ChatGPT の配信ホスト（{@link allowedFileHosts}）だけ。任意の URL は読まない
 * - リダイレクトは追わない（許可したホストから別の場所へ飛ばされないように）
 * - 大きさと時間に上限を置く
 * - URL・画像の中身・ファイル名は、ログにもモデル向けの結果にも出さない
 */

export const CHATGPT_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const CHATGPT_FILE_TIMEOUT_MS = 20_000;

/**
 * 取得を許すホスト（サブドメインを含む）の既定。公式資料に配信ホストの記載は無い。staging では
 * この既定のまま画像の登録が成功している（2026-12-15、API のログで 10 件）。配信ホストが変わって
 * `host_not_allowed` が出たら `REPORTFLOW_CHATGPT_FILE_HOSTS` で変える。
 */
const DEFAULT_FILE_HOSTS = ['oaiusercontent.com'];

export const allowedFileHosts = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): string[] => {
  const configured = (env.REPORTFLOW_CHATGPT_FILE_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim().toLowerCase())
    // 「com」や「*」のような広すぎる指定は捨てる（ドット区切りで 2 つ以上のラベルだけ）
    .filter((host) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host));
  return configured.length > 0 ? configured : DEFAULT_FILE_HOSTS;
};

/** fileParams の引数の形。公式資料の 4 項目をすべて宣言し、必須は 2 つ */
export const chatGptFileInputSchema = z
  .object({
    download_url: z
      .string()
      .min(1)
      .max(8192)
      .describe('ChatGPT が入れる一時的なダウンロード URL'),
    file_id: z.string().min(1).max(512).describe('ChatGPT のファイル ID'),
    mime_type: z.string().max(255).optional().describe('ファイルの形式'),
    file_name: z.string().max(1024).optional().describe('ファイル名'),
  })
  .describe(
    '会話の中の画像ファイル（PNG / JPEG）。ChatGPT がファイルを渡す。URL を自分で書かない',
  );

export type ChatGptFile = z.infer<typeof chatGptFileInputSchema>;

export type ImageMimeType = 'image/png' | 'image/jpeg';

export type ReceivedImage = {
  bytes: Buffer;
  mimeType: ImageMimeType;
  sha256: string;
};

export type ChatGptFileErrorCode =
  | 'host_not_allowed'
  | 'redirected'
  | 'expired'
  | 'fetch_failed'
  | 'timeout'
  | 'empty'
  | 'too_large'
  | 'document_not_image'
  | 'unsupported_type';

const ERROR_MESSAGES: Readonly<Record<ChatGptFileErrorCode, string>> = {
  host_not_allowed:
    'ChatGPT のファイル以外の URL は受け付けません。会話に画像を添付するか、ChatGPT で作った画像を渡してください。',
  redirected:
    'ファイルの取得先が別の場所へ転送されたため、取得しませんでした。画像を会話に添付し直してください。',
  expired:
    'ファイルの取得期限が切れているか、見つかりません。画像を会話に添付し直すか、もう一度画像化してください。',
  fetch_failed:
    'ChatGPT からファイルを取得できませんでした。時間を置いてもう一度試してください。',
  timeout:
    'ファイルの取得が時間内に終わりませんでした。時間を置いてもう一度試してください。',
  empty: 'ファイルの中身が空です。画像を作り直してください。',
  too_large: `画像は ${CHATGPT_IMAGE_MAX_BYTES / 1024 / 1024}MB までです。解像度を下げるか JPEG にして、もう一度渡してください。`,
  document_not_image:
    'PDF・Word・Excel・PowerPoint などの文書はそのままでは使えません。使うページを ChatGPT で PNG の画像にしてから、その画像を渡してください。',
  unsupported_type:
    'PNG か JPEG の画像だけを受け付けます。PNG に変換してから渡してください。',
};

export class ChatGptFileError extends Error {
  constructor(
    public readonly code: ChatGptFileErrorCode,
    /** host_not_allowed のときの、許可していないホスト名（パスやクエリは持たない） */
    public readonly host?: string,
  ) {
    super(ERROR_MESSAGES[code]);
    this.name = 'ChatGptFileError';
  }
}

const parseAllowedUrl = (raw: string, hosts: readonly string[]): URL => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ChatGptFileError('host_not_allowed');
  }
  const host = url.hostname.toLowerCase();
  const allowed =
    url.protocol === 'https:' &&
    url.port === '' &&
    url.username === '' &&
    url.password === '' &&
    hosts.some((h) => host === h || host.endsWith(`.${h}`));
  if (!allowed) throw new ChatGptFileError('host_not_allowed', host);
  return url;
};

const isDocumentMimeType = (mimeType: string | undefined): boolean =>
  /^(application\/(pdf|msword|rtf|vnd\.)|text\/)/i.test(mimeType ?? '');

/** 中身の先頭から形式を決める（申告された形式やファイル名は信用しない） */
const sniffImageType = (bytes: Buffer): ImageMimeType => {
  if (
    bytes
      .subarray(0, 8)
      .equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return 'image/png';
  }
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return 'image/jpeg';
  }
  const head = bytes.subarray(0, 8).toString('latin1');
  // PDF・ZIP（docx / xlsx / pptx）・OLE2（doc / xls / ppt）
  const isDocument =
    head.startsWith('%PDF') ||
    head.startsWith('PK\u0003\u0004') ||
    head.startsWith('\u00d0\u00cf\u0011\u00e0');
  throw new ChatGptFileError(
    isDocument ? 'document_not_image' : 'unsupported_type',
  );
};

const readUpTo = async (res: Response, maxBytes: number): Promise<Buffer> => {
  const declared = Number(res.headers.get('Content-Length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await discardBody(res);
    throw new ChatGptFileError('too_large');
  }
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await cancelQuietly(reader);
      throw new ChatGptFileError('too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
};

/**
 * ファイルを取得して画像として確かめる。受け付けられなければ {@link ChatGptFileError}。
 * 通信の例外はそのまま投げない（メッセージに URL が入りうるため、分類だけを返す）。
 */
export const receiveChatGptImage = async (
  file: ChatGptFile,
  options: { hosts?: readonly string[]; timeoutMs?: number } = {},
): Promise<ReceivedImage> => {
  // 申告だけで文書と分かるものは取りに行かない（原本を ReportFlow 側に持ち込まない）
  if (isDocumentMimeType(file.mime_type)) {
    throw new ChatGptFileError('document_not_image');
  }
  const url = parseAllowedUrl(
    file.download_url,
    options.hosts ?? allowedFileHosts(),
  );
  // 本文を読み終わるまでを時間の上限に含める
  const signal = AbortSignal.timeout(
    options.timeoutMs ?? CHATGPT_FILE_TIMEOUT_MS,
  );
  let bytes: Buffer;
  try {
    const res = await fetch(url, { redirect: 'manual', signal });
    if (res.status >= 300 && res.status < 400) {
      await discardBody(res);
      throw new ChatGptFileError('redirected');
    }
    if (!res.ok) {
      await discardBody(res);
      throw new ChatGptFileError(
        [401, 403, 404, 410].includes(res.status) ? 'expired' : 'fetch_failed',
      );
    }
    bytes = await readUpTo(res, CHATGPT_IMAGE_MAX_BYTES);
  } catch (err) {
    if (err instanceof ChatGptFileError) throw err;
    throw new ChatGptFileError(signal.aborted ? 'timeout' : 'fetch_failed');
  }
  if (bytes.length === 0) throw new ChatGptFileError('empty');
  return {
    mimeType: sniffImageType(bytes),
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes,
  };
};

const sizeBucket = (bytes: number | undefined): string => {
  if (bytes === undefined) return 'unknown';
  if (bytes <= 1024 * 1024) return '<=1MB';
  if (bytes <= 5 * 1024 * 1024) return '<=5MB';
  return '<=10MB';
};

/** 受け取り 1 回分のログ。相関 ID・結果・容量の区分だけを残す */
export const logImageHandoff = (
  event: string,
  entry: { correlationId: string; outcome: string; bytes?: number },
): void => {
  console.log(
    JSON.stringify({
      event,
      correlationId: entry.correlationId,
      outcome: entry.outcome,
      size: sizeBucket(entry.bytes),
    }),
  );
};

export const newCorrelationId = (): string => randomUUID();

/** 検証ツール（PRJ-3-3376）は staging だけ。`=0` で止まる */
export const isImageHandoffProbeEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean =>
  env.NODE_ENV === 'staging' && env.REPORTFLOW_IMAGE_HANDOFF_PROBE !== '0';

/**
 * 画像の登録（PRJ-3-3373）は staging と、`=1` を明示した環境だけ。`=0` で止まる。本番は wrangler.jsonc の
 * vars で `1` にしている。問題が出たときは、API を変えずにその値を `0` にして入口だけを止める。
 */
export const isDesignImageImportEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean =>
  env.REPORTFLOW_DESIGN_IMAGE_IMPORT === '1' ||
  (env.REPORTFLOW_DESIGN_IMAGE_IMPORT !== '0' && env.NODE_ENV === 'staging');
