/**
 * generate_pdf_sync の結果に、生成した PDF を「ウィジェットから保存できるファイル」として
 * 添える（PRJ-3-3210。親 PRJ-3-3208）。
 *
 * ChatGPT（Web）での実測（Notion ST1「PC版ChatGPT（Web）での実測」）:
 * - ツール結果の `_meta` に載せた base64 は、ウィジェットへ欠けずに届く（2MB まで確認）
 * - ウィジェットから MCP Apps の `ui/download-file` に埋め込みリソース（blob）を渡すと、
 *   ホストが確認のダイアログを出して保存する（1,049,291 バイト・日本語名まで確認）
 * - 2MB 前後では会話が上限に当たり、ウィジェットが消えた
 * - iPhone の ChatGPT アプリは `ui/download-file` に「Method not found」を返し、
 *   届いた base64 も途中が「…」に置き換わっていた → 出力履歴のリンクに戻す
 *
 * そのため、**ChatGPT App 経路（ウィジェット有効）の HTTP モードで、1MB 以下の PDF だけ**を
 * `_meta` に載せる（上限はユーザーの決定。2026-12-10）。`_meta` はモデルに渡らない
 * （content / structuredContent には PDF の本体を入れない）。上限を超えるとき・本文を受け取れ
 * なかったときは、本体を載せずに理由（omitted）と出力履歴のリンクだけを `_meta` に載せる。
 * 生成に失敗したときは、従来の応答だけを返す（`_meta` を付けない）。
 */

/** `_meta` のキー（ウィジェットだけが読む。モデルには渡らない） */
export const PDF_FILE_META_KEY = 'reportflow/pdfFile';

/** 埋め込む PDF の上限（この値ちょうどは埋め込む）。ユーザーの決定（2026-12-10）: 1MB */
export const PDF_EMBED_MAX_BYTES = 1024 * 1024;

export type PdfFileMeta = {
  /** 保存するときのファイル名（拡張子 .pdf 付き） */
  name: string;
  mimeType: 'application/pdf';
  /** 元の PDF のバイト数 */
  size: number;
  /** PDF の base64。載せなかったときは無く、理由を `omitted` に入れる（ウィジェットは出力履歴のリンクを出す） */
  blob?: string;
  /** 本体を載せなかった理由。`too_large` = 上限超過、`unavailable` = 受け取れなかった */
  omitted?: 'too_large' | 'unavailable';
  /** 出力履歴画面の URL（ログインが要る Web アプリの画面。署名付き URL ではない） */
  fileUrl?: string;
};

/**
 * 保存名を作る。パスの区切り・制御文字・Windows で使えない文字を `_` にし、
 * 末尾に `.pdf` が無ければ付ける。空なら `report.pdf`。
 */
export const pdfDownloadFileName = (raw: string | undefined): string => {
  const cleaned = (raw ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .trim()
    .slice(0, 200);
  if (!cleaned || /^\.+$/.test(cleaned)) return 'report.pdf';
  return /\.pdf$/i.test(cleaned) ? cleaned : `${cleaned}.pdf`;
};

/**
 * ウィジェットに渡す `_meta` を作る。PDF が上限以下なら本体（base64）も入れる。
 * 載せないとき（上限超過・本文を受け取れなかった・空）は本体なしで理由を `omitted` に入れ、
 * ウィジェットはリンクだけを出す。
 */
export const buildPdfFileMeta = (opts: {
  data?: ArrayBuffer;
  fileName?: string;
  fallbackName?: string;
  fileUrl?: string;
  maxBytes?: number;
  /** 本文を受け取らなかった理由（`client.ts` の bodyOmitted） */
  omitted?: 'too_large' | 'unavailable';
}): Record<string, PdfFileMeta> => {
  const max = opts.maxBytes ?? PDF_EMBED_MAX_BYTES;
  const bytes = opts.data ? Buffer.from(opts.data) : undefined;
  const omitted: PdfFileMeta['omitted'] =
    bytes === undefined || bytes.length === 0
      ? (opts.omitted ?? 'unavailable')
      : bytes.length > max
        ? 'too_large'
        : undefined;
  const embed = bytes !== undefined && omitted === undefined;
  return {
    [PDF_FILE_META_KEY]: {
      name: pdfDownloadFileName(opts.fileName ?? opts.fallbackName),
      mimeType: 'application/pdf',
      size: bytes?.length ?? 0,
      ...(embed ? { blob: bytes.toString('base64') } : { omitted }),
      ...(opts.fileUrl ? { fileUrl: opts.fileUrl } : {}),
    },
  };
};
