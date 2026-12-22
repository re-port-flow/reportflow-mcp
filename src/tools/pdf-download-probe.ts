import { z } from 'zod';

/**
 * ChatGPT へ PDF を「ファイル」として渡す形式を、実機で確かめるための検証ツール（PRJ-3-3210）。
 *
 * 親タスク PRJ-3-3208 は、生成した PDF を ChatGPT 上でファイルとして保存できるようにする。
 * 公開資料では、ChatGPT がどの形式を受け取ってファイルとして扱うかを確認できなかった
 * （Notion ST1「調査結果」節）。そのため、生成 API を呼ばない**固定のダミー PDF** を、
 * 候補の形式すべてでいっぺんに返し、ChatGPT 実機でどれが効くかを確かめる。
 *
 * 候補（どれも一次資料あり）:
 * 1. ツール結果の埋め込みリソース `{ type: 'resource', resource: { blob } }`（MCP 2026-07-28 Tools）
 * 2. ツール結果の `resource_link`（同上）
 * 3. MCP Files 拡張 `_meta["io.modelcontextprotocol/files"].downloads[]`（2026-11-10 時点で実験段階）
 * 4. ウィジェットから `ui/download-file`（MCP Apps。ホストが `hostCapabilities.downloadFile` を返す場合）
 * 5. ウィジェットから `window.openai.uploadFile` → `getFileDownloadUrl`（Apps SDK）
 *
 * 1〜3 はツール結果で、4・5 は検証用ウィジェット（`widgets/pdf-download-probe.ts`）で試す。
 * 検証が済んだら、効いた形式だけを generate_pdf_sync に組み込み、このツールは外す。
 *
 * **登録は staging（`NODE_ENV=staging`）か、`REPORTFLOW_PDF_DOWNLOAD_PROBE=1` を明示した
 * ときだけ**（{@link isPdfDownloadProbeEnabled}）。本番の ChatGPT には見せない。
 * 返すのは固定のダミー PDF だけで、ワークスペースのデータ・生成・課金に触れない。
 */

export const PDF_DOWNLOAD_PROBE_TOOL_NAME = 'pdf_download_probe';
export const PDF_DOWNLOAD_PROBE_REPORT_TOOL_NAME = 'pdf_download_probe_report';

/** ダミー PDF の配信パス（HTTP。`/probe/pdf-download/<パス名>`。パス名は {@link probePathName}） */
export const PDF_DOWNLOAD_PROBE_HTTP_PREFIX = '/probe/pdf-download/';

/** ASCII 名と日本語名の両方で、ファイル名がどう扱われるかを見る */
export const PDF_DOWNLOAD_PROBE_FILE_NAMES = [
  'reportflow-probe-invoice.pdf',
  'ReportFlow検証_請求書.pdf',
] as const;

export type PdfDownloadProbeFileName =
  (typeof PDF_DOWNLOAD_PROBE_FILE_NAMES)[number];

/**
 * 保存されたファイル名から、ホストがどの欄の名前を使ったかを見分けるため、4 つの欄に
 * 別々の名前を入れる（日本語名のファイルの場合）:
 * - resource_link / Files 拡張の `name` → {@link probeLinkName}（末尾に `-name`）
 * - URL のパスの最後のセグメント → {@link probePathName}（末尾に `-path`）
 * - `Content-Disposition` の `filename*` → ファイル名そのもの
 * - `Content-Disposition` の `filename`（ASCII 側）→ この関数の値
 * 英数字名では `filename` と `filename*` が同じ値になる（ほかの 2 つとは見分けられる）。
 */
export const probeAsciiFallbackName = (
  name: PdfDownloadProbeFileName,
): string =>
  /^[\x20-\x7e]+$/.test(name) ? name : 'reportflow-probe-ja-fallback.pdf';

/** resource_link / Files 拡張の `name`。配信時のファイル名と別にする（上の説明） */
export const probeLinkName = (name: PdfDownloadProbeFileName): string =>
  name.replace(/\.pdf$/, '-name.pdf');

/** URL のパスに使う名前（英数字だけ。ほかの欄と別にする。上の説明） */
const PROBE_PATH_NAMES: Readonly<Record<PdfDownloadProbeFileName, string>> = {
  'reportflow-probe-invoice.pdf': 'reportflow-probe-invoice-path.pdf',
  'ReportFlow検証_請求書.pdf': 'reportflow-probe-ja-path.pdf',
};

export const probePathName = (name: PdfDownloadProbeFileName): string =>
  PROBE_PATH_NAMES[name];

/** パスの名前から元のファイル名を引く。知らない名前は null（配信しない） */
export const probeFileNameFromPath = (
  pathName: string,
): PdfDownloadProbeFileName | null =>
  PDF_DOWNLOAD_PROBE_FILE_NAMES.find((n) => PROBE_PATH_NAMES[n] === pathName) ??
  null;

export const isPdfDownloadProbeEnabled = (
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean =>
  env.REPORTFLOW_PDF_DOWNLOAD_PROBE === '1' ||
  (env.REPORTFLOW_PDF_DOWNLOAD_PROBE !== '0' && env.NODE_ENV === 'staging');

/**
 * サイズの上限を確かめるために足せる詰め物の最大（KB）。実際の帳票 PDF は数百 KB〜数 MB
 * なので、その数倍まで試せる値にする（base64 にすると約 1.33 倍になる）。
 */
export const PDF_DOWNLOAD_PROBE_MAX_PADDING_KB = 20480;

/**
 * 圧縮で縮まない詰め物（印字可能な ASCII の疑似乱数。毎回同じ並び）。
 * 同じ文字の繰り返しだと、途中の経路で gzip されたときにサイズの検証にならない。
 */
const generatePadding = (bytes: number): Buffer => {
  // 文字列の連結ではなくバイト列に直接書く（20MB でも数十 ms で終わるように）
  const out = Buffer.allocUnsafe(bytes);
  let x = 0x2545f491;
  for (let i = 0; i < bytes; i++) {
    if (i % 101 === 100) {
      out[i] = 0x0a;
      continue;
    }
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = 0x21 + ((x >>> 0) % 94);
  }
  return out;
};

/**
 * 詰め物は毎回同じ並びなので、小さい詰め物は大きい詰め物の先頭と同じになる。初めて要るときに
 * 上限 {@link PDF_DOWNLOAD_PROBE_MAX_PADDING_KB} KB 分を 1 回だけ作り、あとはそこから切り出す
 * （配信ルートは認証が無く `?kb=` を変えながら取得されうるので、作り直しは 1 回きりにする）
 */
let paddingMaster: Buffer | null = null;
const probePadding = (bytes: number): Buffer => {
  paddingMaster ??= generatePadding(PDF_DOWNLOAD_PROBE_MAX_PADDING_KB * 1024);
  return paddingMaster.subarray(0, bytes);
};

/**
 * 1 ページに 1 行の文字だけを描く、最小の正しい PDF を作る（xref のバイト位置を計算する）。
 * 文字は Helvetica の ASCII だけにする（日本語フォントを埋め込まない）。
 * `paddingBytes` を指定すると、どこからも参照しない詰め物のストリームを足して大きくする
 * （ファイルのサイズの上限を確かめるため。表示される内容は変わらない）。
 */
export const buildProbePdf = (label: string, paddingBytes = 0): Buffer => {
  const safe = label.replace(/[^\x20-\x7e]/g, '?').replace(/[()\\]/g, '');
  const stream = `BT /F1 18 Tf 56 760 Td (${safe}) Tj ET`;
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  const objects: Buffer[][] = [
    [latin1('<< /Type /Catalog /Pages 2 0 R >>')],
    [latin1('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')],
    [
      latin1(
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
      ),
    ],
    [latin1('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')],
    [
      latin1(
        `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
      ),
    ],
  ];
  if (paddingBytes > 0) {
    objects.push([
      latin1(`<< /Length ${paddingBytes} >>\nstream\n`),
      probePadding(paddingBytes),
      latin1('\nendstream'),
    ]);
  }
  const parts: Buffer[] = [latin1('%PDF-1.4\n')];
  let size = parts[0].length;
  const push = (b: Buffer) => {
    parts.push(b);
    size += b.length;
  };
  const offsets: number[] = [];
  objects.forEach((obj, i) => {
    offsets.push(size);
    push(latin1(`${i + 1} 0 obj\n`));
    obj.forEach(push);
    push(latin1('\nendobj\n'));
  });
  const xrefOffset = size;
  let tail = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    tail += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  tail += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  push(latin1(tail));
  return Buffer.concat(parts, size);
};

/**
 * 検証で配る PDF。中身は固定（ファイル名と詰め物の量ごとに 1 つ）。
 * 詰め物は {@link probePadding} から切り出すので、作るたびの処理はバイト列の連結だけになる。
 * ファイル名ごとに直前に作った 1 個（合わせて 2 個まで）を覚えておき、ツールの呼び出しのあと
 * ホストが同じ大きさで取りに来たとき（GET と HEAD、再試行を含む）には作り直さない
 */
const lastProbePdfs = new Map<
  PdfDownloadProbeFileName,
  { paddingKb: number; pdf: Buffer }
>();
export const probePdfFor = (
  name: PdfDownloadProbeFileName,
  paddingKb = 0,
): Buffer => {
  const last = lastProbePdfs.get(name);
  if (last?.paddingKb === paddingKb) return last.pdf;
  const pdf = buildProbePdf(
    `Re:port Flow PDF download probe - ${name.startsWith('Report') ? 'ja-name' : 'ascii-name'}` +
      (paddingKb > 0 ? ` - padding ${paddingKb}KB` : ''),
    paddingKb * 1024,
  );
  lastProbePdfs.set(name, { paddingKb, pdf });
  return pdf;
};

export const probePdfUrl = (
  baseUrl: string,
  name: PdfDownloadProbeFileName,
  paddingKb = 0,
): string =>
  `${baseUrl.replace(/\/$/, '')}${PDF_DOWNLOAD_PROBE_HTTP_PREFIX}${probePathName(name)}` +
  (paddingKb > 0 ? `?kb=${paddingKb}` : '');

/**
 * 詰め物つきの PDF（paddingKb > 0）を同時に返す数の上限。配信ルートは認証が無く、
 * 1 回の応答ごとに PDF 全体のバッファを作って送り終わるまで持つので、並列の取得で
 * メモリが要求数に比例して増えないようにする（超えたら 503）。詰め物の無い PDF は 1KB 未満なので数えない
 */
export const PDF_DOWNLOAD_PROBE_MAX_CONCURRENT_PADDED = 2;

/**
 * 詰め物つきの PDF を送り終えるまでの期限 (ms)。本文を読まずに接続を保つクライアントが
 * 上の枠を持ち続けて、ほかの取得をすべて 503 にできないよう、過ぎたら接続を切って枠を戻す。
 * 20MB を 60 秒で送るには 1 秒あたり約 340KB あれば足りる
 */
export const PDF_DOWNLOAD_PROBE_PADDED_SEND_TIMEOUT_MS = 60_000;

/** 配信 URL を同じ IP から 1 分あたり取得できる回数（認証の無いルートの負荷を抑える） */
export const PDF_DOWNLOAD_PROBE_IP_RATE_LIMIT_PER_MINUTE = 60;

/**
 * 配信 URL の `?kb=` を読む。省略は 0、数字だけで上限以下なら KB 数、それ以外は null（400 にする）
 */
export const parseProbePaddingKb = (raw: unknown): number | null => {
  if (raw === undefined) return 0;
  if (typeof raw !== 'string' || !/^\d{1,6}$/.test(raw)) return null;
  const kb = Number(raw);
  return kb <= PDF_DOWNLOAD_PROBE_MAX_PADDING_KB ? kb : null;
};

/**
 * 配信 URL が取得された記録（ホストが resource_link / Files 拡張の URL を取りに来たかを、
 * サーバーのログを読めない環境でも確かめるため）。プロセスのメモリに直近
 * {@link PDF_DOWNLOAD_PROBE_FETCH_LOG_LIMIT} 件だけ持つ。コンテナが複数あると、
 * 問い合わせを受けたコンテナの分しか見えない。記録は利用者で分けない（staging 専用の検証で、
 * 中身は固定のダミー PDF の取得時刻・UA・Origin だけ）。
 */
export type PdfDownloadProbeFetch = {
  at: string;
  method: string;
  name: PdfDownloadProbeFileName;
  paddingKb: number;
  /** 返したステータス（200、同時に返す数の上限を超えたときの 503、IP ごとの回数の上限を超えたときの 429。429 は IP ごとに、その IP の 1 分の窓で最初の 1 件だけ記録する）。504 は送信の期限で接続を切ったことを表す追加の記録で、同じ取得の 200 の記録のあとに残る（応答そのものは 200 で送り始めている） */
  status: number;
  userAgent: string;
  origin: string;
};

export const PDF_DOWNLOAD_PROBE_FETCH_LOG_LIMIT = 50;
const probeFetches: PdfDownloadProbeFetch[] = [];

/**
 * 記録する User-Agent / Origin を 1 行の ASCII に収める（改行・非 ASCII を `?` にする）。
 * 英語の文はそのまま残りうるので、モデルに渡す fetch_log の結果には生の値を入れず、
 * {@link classifyProbeUserAgent} / {@link classifyProbeOrigin} で分類した値だけを使う
 */
export const sanitizeProbeHeader = (value: string, max: number): string =>
  value
    .replace(/[^A-Za-z0-9 ._/:;()+,=-]/g, '?')
    .replace(/ +/g, ' ')
    .slice(0, max);

/** モデルに渡してよい UA の分類（誰でも決められる UA の文をモデルへ渡さない） */
export const classifyProbeUserAgent = (userAgent: string): string => {
  if (!userAgent) return 'none';
  const known: [RegExp, string][] = [
    [/ChatGPT-User/i, 'ChatGPT-User'],
    [/OAI-SearchBot/i, 'OAI-SearchBot'],
    [/GPTBot/i, 'GPTBot'],
    [/OpenAI/i, 'OpenAI(other)'],
    [/curl\//i, 'curl'],
    [/python-requests|aiohttp|httpx/i, 'python-http'],
    [/node-fetch|undici|axios/i, 'node-http'],
    [/Mozilla\//, 'browser'],
  ];
  return known.find(([re]) => re.test(userAgent))?.[1] ?? 'other';
};

/**
 * モデルに渡してよい Origin の分類。返すのは決まったラベルだけで、送り手が決めたホスト名の
 * 文字列は返さない（サブドメインは誰でも名乗れるので、`*.chatgpt.com` のような固定のラベルにする）
 */
export const classifyProbeOrigin = (origin: string): string => {
  if (!origin) return 'none';
  const m = /^https:\/\/([a-z0-9.-]{1,253})(:\d{1,5})?$/i.exec(origin);
  if (!m) return 'other';
  const host = m[1].toLowerCase();
  const labels: [string, string][] = [
    ['chatgpt.com', 'chatgpt.com'],
    ['openai.com', 'openai.com'],
    ['oaiusercontent.com', 'oaiusercontent.com'],
  ];
  for (const [domain, label] of labels) {
    if (host === domain) return label;
    if (host.endsWith(`.${domain}`)) return `*.${label}`;
  }
  return 'other';
};

export const recordProbeFetch = (fetch: PdfDownloadProbeFetch): void => {
  probeFetches.push({
    ...fetch,
    userAgent: sanitizeProbeHeader(fetch.userAgent, 160),
    origin: sanitizeProbeHeader(fetch.origin, 120),
  });
  if (probeFetches.length > PDF_DOWNLOAD_PROBE_FETCH_LOG_LIMIT) {
    probeFetches.splice(
      0,
      probeFetches.length - PDF_DOWNLOAD_PROBE_FETCH_LOG_LIMIT,
    );
  }
};

export const recentProbeFetches = (): PdfDownloadProbeFetch[] => [
  ...probeFetches,
];

/** テスト用: 記録を空にする */
export const clearProbeFetches = (): void => {
  probeFetches.length = 0;
};

export const PDF_DOWNLOAD_PROBE_VARIANTS = [
  'all',
  'embedded',
  'resource_link',
  'files_meta',
  'widget_only',
  'fetch_log',
] as const;
export type PdfDownloadProbeVariant =
  (typeof PDF_DOWNLOAD_PROBE_VARIANTS)[number];

export const pdfDownloadProbeTool = {
  name: PDF_DOWNLOAD_PROBE_TOOL_NAME,
  description:
    '【検証用・staging 専用】ChatGPT が PDF をファイルとして扱う返し方を確かめるため、固定のダミー PDF（帳票の生成はしない）を返します。variant で返し方を選べます（all=全部、embedded=埋め込みリソース、resource_link=リンク、files_meta=MCP Files 拡張、widget_only=ウィジェットのボタンだけ、fetch_log=配信 URL が取得された記録を返す）。paddingKb を指定すると、その KB 数だけ大きくしたダミー PDF を返します（サイズの上限の確認用。variant を embedded / resource_link / files_meta / widget_only のどれかに絞ったときだけ指定できる）。ユーザーが「PDF ダウンロードの検証」を頼んだときだけ使ってください。',
};

export const pdfDownloadProbeInputSchema = {
  variant: z
    .enum(PDF_DOWNLOAD_PROBE_VARIANTS)
    .optional()
    .describe('返し方。省略時は all'),
  paddingKb: z
    .number()
    .int()
    .min(0)
    .max(PDF_DOWNLOAD_PROBE_MAX_PADDING_KB)
    .optional()
    .describe(
      `ダミー PDF に足す詰め物の KB 数（0〜${PDF_DOWNLOAD_PROBE_MAX_PADDING_KB}）。サイズの上限を確かめるときだけ指定する`,
    ),
};

export const pdfDownloadProbeReportTool = {
  name: PDF_DOWNLOAD_PROBE_REPORT_TOOL_NAME,
  description:
    '【検証用・staging 専用】検証用ウィジェットが、各ボタンの結果（成功・失敗の種別・短いエラー文・ホストの機能名と名前）をサーバーのログに残すために呼びます。エラー文の URL は伏せて記録します。モデルからは呼びません。',
};

/**
 * ウィジェットが送る結果。種別・短いエラー文（300 字まで）・ホストの機能名と名前だけで、
 * PDF の本体は送らない。エラー文に入った URL はログに出す前に伏せる（{@link redactUrls}）
 */
export const pdfDownloadProbeReportInputSchema = {
  results: z
    .array(
      z.object({
        method: z.string().max(64),
        outcome: z.string().max(32),
        detail: z.string().max(300).optional(),
      }),
    )
    .max(20),
  hostCapabilities: z.array(z.string().max(64)).max(40).optional(),
  openaiKeys: z.array(z.string().max(64)).max(60).optional(),
  hostInfo: z.string().max(120).optional(),
};

export type PdfDownloadProbeReportInput = {
  results: { method: string; outcome: string; detail?: string }[];
  hostCapabilities?: string[];
  openaiKeys?: string[];
  hostInfo?: string;
};

/** クライアントが申告した機能のうち、キー名だけを取り出す（値は出さない） */
const keyNames = (value: unknown): string[] =>
  value && typeof value === 'object' ? Object.keys(value).slice(0, 40) : [];

export type PdfDownloadProbeRequestInfo = {
  /** 2026-07-28 の per-request envelope（`ctx.mcpReq.envelope`） */
  envelope?: Record<string, unknown>;
  /** envelope を除いた request `_meta`（`ctx.mcpReq._meta`） */
  requestMeta?: Record<string, unknown>;
  /** 旧来の initialize で申告された機能（stateless では取れないことがある） */
  initializeCapabilities?: unknown;
  /** 旧来の initialize で申告されたクライアント名 */
  clientInfo?: { name?: string; version?: string };
};

/**
 * クライアントが申告したものを、検証の記録に使える形にする。**キー名だけ**を残す
 * （トークン・利用者 ID などの値は持たない）。MCP Files 拡張の download 対応は
 * キーがあるかだけを見る。
 */
export const summarizeProbeRequest = (info: PdfDownloadProbeRequestInfo) => {
  const envelopeCaps =
    info.envelope?.['io.modelcontextprotocol/clientCapabilities'];
  const extensions =
    envelopeCaps && typeof envelopeCaps === 'object'
      ? (envelopeCaps as Record<string, unknown>).extensions
      : undefined;
  const filesExt =
    extensions && typeof extensions === 'object'
      ? (extensions as Record<string, unknown>)['io.modelcontextprotocol/files']
      : undefined;
  return {
    envelopeKeys: keyNames(info.envelope),
    envelopeClientCapabilityKeys: keyNames(envelopeCaps),
    envelopeExtensionKeys: keyNames(extensions),
    filesExtensionKeys: keyNames(filesExt),
    requestMetaKeys: keyNames(info.requestMeta),
    initializeCapabilityKeys: keyNames(info.initializeCapabilities),
    clientName:
      typeof info.clientInfo?.name === 'string'
        ? info.clientInfo.name.slice(0, 64)
        : null,
  };
};

type ProbeContent =
  | { type: 'text'; text: string }
  | {
      type: 'resource';
      resource: { uri: string; mimeType: string; blob: string };
    }
  | {
      type: 'resource_link';
      uri: string;
      name: string;
      mimeType: string;
      size: number;
      description?: string;
    };

export type PdfDownloadProbeResult = {
  isError?: boolean;
  content: ProbeContent[];
  structuredContent: Record<string, unknown>;
  _meta: Record<string, unknown>;
};

/** ウィジェットへ渡す `_meta` のキー（モデルには見せない） */
export const PDF_DOWNLOAD_PROBE_META_KEY = 'reportflow/pdfDownloadProbe';

export const handlePdfDownloadProbe = (
  input: { variant?: PdfDownloadProbeVariant; paddingKb?: number },
  opts: {
    baseUrl: string;
    request: PdfDownloadProbeRequestInfo;
    now?: Date;
    fetches?: PdfDownloadProbeFetch[];
  },
): PdfDownloadProbeResult => {
  const variant = input.variant ?? 'all';
  // all で詰め物を足すと、埋め込み・ウィジェット用の本体が同時に載り（20MB なら合わせて約 80MB）、
  // ホストがどの形式で落ちたのか切り分けられない。サイズの確認は形式を 1 つに絞って行う
  if (
    (variant === 'all' || variant === 'fetch_log') &&
    (input.paddingKb ?? 0) > 0
  ) {
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text:
            variant === 'fetch_log'
              ? 'paddingKb は fetch_log では指定できません（fetch_log は PDF を返さず、取得の記録だけを返すため）。サイズを確かめるときは variant を embedded / resource_link / files_meta / widget_only のどれかにしてください。'
              : 'paddingKb は variant を embedded / resource_link / files_meta / widget_only のどれかに絞ったときだけ指定できます（all では複数の形式に大きい PDF が同時に載り、どの形式が上限に当たったか分からないため）。',
        },
      ],
      structuredContent: {
        probe: 'pdf-download',
        variant,
        error: 'padding_requires_single_variant',
      },
      // ウィジェットが「結果が届いていない」と取り違えないよう、ボタン用の PDF が無いことを伝える
      _meta: {
        [PDF_DOWNLOAD_PROBE_META_KEY]: {
          variant,
          files: [],
          error: 'padding_requires_single_variant',
        },
      },
    };
  }
  const requestSummary = summarizeProbeRequest(opts.request);
  if (variant === 'fetch_log') {
    const fetches = opts.fetches ?? recentProbeFetches();
    // 取得記録の UA・Origin は認証の無いルートで誰でも決められるので、分類した値だけを返す
    const summaries = fetches.map((f) => ({
      at: f.at,
      method: f.method,
      name: f.name,
      paddingKb: f.paddingKb,
      status: f.status,
      userAgentKind: classifyProbeUserAgent(f.userAgent),
      userAgentLength: f.userAgent.length,
      origin: classifyProbeOrigin(f.origin),
    }));
    return {
      content: [
        {
          type: 'text',
          text: [
            `配信 URL（/probe/pdf-download/）が取得された記録: ${fetches.length} 件（このコンテナのメモリにある直近 ${PDF_DOWNLOAD_PROBE_FETCH_LOG_LIMIT} 件まで）。`,
            'UA・Origin は種類だけを出す（生の値はサーバーのログ pdf_download_probe_fetched にある）。503 は同時に返す数の上限、429 は IP ごとの回数の上限で断った取得。504 は詰め物つきの PDF を送信の期限（60 秒）までに送り終えず、サーバーが接続を切った取得（同じ取得の 200 の記録のあとに追加で残る。ホストが大きさで断ったのとは別）。429 は IP ごとに、その IP の最初の取得から 1 分の窓で最初の 1 件だけを記録する（同じ IP からの 2 件目以降は記録にもログにも残らない。共有の IP では、ほかの利用者の取得が先に記録されることがある）。',
            ...summaries.map(
              (f) =>
                `${f.at} ${f.method} ${f.name}${f.paddingKb > 0 ? ` +${f.paddingKb}KB` : ''} → ${f.status} UA=${f.userAgentKind} UA長=${f.userAgentLength} Origin=${f.origin}`,
            ),
          ].join('\n'),
        },
      ],
      structuredContent: {
        probe: 'pdf-download',
        variant,
        fetches: summaries,
        request: requestSummary,
      },
      _meta: { [PDF_DOWNLOAD_PROBE_META_KEY]: { variant, files: [] } },
    };
  }
  const paddingKb = input.paddingKb ?? 0;
  const [asciiName, jaName] = PDF_DOWNLOAD_PROBE_FILE_NAMES;
  const ascii = probePdfFor(asciiName, paddingKb);
  const ja = probePdfFor(jaName, paddingKb);
  const want = (v: PdfDownloadProbeVariant) =>
    variant === 'all' || variant === v;
  const now = opts.now ?? new Date();
  const files = PDF_DOWNLOAD_PROBE_FILE_NAMES.map((name) => {
    const bytes = name === asciiName ? ascii : ja;
    return {
      name,
      linkName: probeLinkName(name),
      mimeType: 'application/pdf',
      size: bytes.length,
      url: probePdfUrl(opts.baseUrl, name, paddingKb),
    };
  });
  // ウィジェットのボタン用の本体（blob）は、ボタンを試す variant（all / widget_only）だけに載せる。
  // embedded などで、結果の大きさを「その形式の分だけ」にしてサイズの上限を確かめるため。
  // ファイルの情報（url・linkName・mimeType）は常に載せ、resource_link のボタンはどの variant でも使える
  const widgetBlobs = want('widget_only');

  const content: ProbeContent[] = [
    {
      type: 'text',
      text: [
        `PDF ダウンロード形式の検証（variant=${variant}${paddingKb > 0 ? `、詰め物 ${paddingKb}KB` : ''}）。固定のダミー PDF（${files.map((f) => `${f.name} ${f.size} bytes`).join('、')}）で、帳票の生成・使用量の加算はしていません。`,
        '返した形式: ' +
          [
            want('embedded') ? '埋め込みリソース(blob)' : null,
            want('resource_link') ? 'resource_link' : null,
            want('files_meta') ? 'MCP Files 拡張(_meta)' : null,
            widgetBlobs
              ? 'ウィジェットのボタン(ui/download-file・uploadFile)'
              : 'ウィジェットの resource_link ボタン(ui/download-file)',
          ]
            .filter(Boolean)
            .join(' / '),
        widgetBlobs
          ? 'ユーザーには、PDF がファイルとして表示・保存できたかと、ウィジェットの各ボタンの結果を確かめてもらってください。'
          : 'ユーザーには、PDF がファイルとして表示・保存できたかと、ウィジェットの resource_link ボタンの結果を確かめてもらってください（この variant では PDF 本体を使うボタン用の本体を載せていません）。',
      ].join('\n'),
    },
  ];
  if (want('embedded')) {
    content.push({
      type: 'resource',
      resource: {
        uri: `file:///${encodeURIComponent(asciiName)}`,
        mimeType: 'application/pdf',
        blob: ascii.toString('base64'),
      },
    });
  }
  if (want('resource_link')) {
    // 日本語名も載せる。name は配信時のファイル名と別（probeLinkName）にし、保存された
    // 名前から、ホストが使った欄を見分ける（probeAsciiFallbackName の説明）
    for (const f of files) {
      content.push({
        type: 'resource_link',
        uri: f.url,
        name: f.linkName,
        mimeType: f.mimeType,
        size: f.size,
        description: '検証用ダミー PDF',
      });
    }
  }

  const expiresAt = new Date(now.getTime() + 60 * 60 * 1000).toISOString();
  return {
    content,
    structuredContent: {
      probe: 'pdf-download',
      variant,
      paddingKb,
      files: files.map(({ name, size }) => ({ name, size })),
      request: requestSummary,
    },
    _meta: {
      ...(want('files_meta')
        ? {
            'io.modelcontextprotocol/files': {
              downloads: files.map((f) => ({
                name: f.linkName,
                mimeType: f.mimeType,
                size: f.size,
                url: f.url,
                credentials: 'omit',
                expiresAt,
              })),
            },
          }
        : {}),
      // ウィジェットのボタン用。本体は固定のダミーだけ
      [PDF_DOWNLOAD_PROBE_META_KEY]: {
        variant,
        files: files.map((f) =>
          widgetBlobs
            ? {
                ...f,
                blob: (f.name === asciiName ? ascii : ja).toString('base64'),
              }
            : f,
        ),
        request: requestSummary,
      },
    },
  };
};

/** 文中の URL を伏せる（署名付き URL などをログに残さない） */
export const redactUrls = (text: string): string =>
  text.replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]');

export const handlePdfDownloadProbeReport = (
  input: PdfDownloadProbeReportInput,
  log: (line: string) => void = (line) => console.log(line),
) => {
  // 検証結果を Cloudflare のログで読めるように 1 行の JSON で出す（URL は伏せる）
  log(
    JSON.stringify({
      event: 'pdf_download_probe_report',
      results: input.results.map((r) => ({
        method: r.method,
        outcome: r.outcome,
        ...(r.detail !== undefined ? { detail: redactUrls(r.detail) } : {}),
      })),
      hostCapabilities: input.hostCapabilities ?? [],
      openaiKeys: input.openaiKeys ?? [],
      hostInfo:
        input.hostInfo !== undefined ? redactUrls(input.hostInfo) : null,
    }),
  );
  return {
    content: [
      {
        type: 'text' as const,
        text: `検証結果を記録しました（${input.results.length} 件）。`,
      },
    ],
  };
};
