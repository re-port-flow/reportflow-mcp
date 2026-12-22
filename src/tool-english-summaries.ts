/**
 * HTTP で公開する汎用 14 ツールの英語の要約 (PRJ-3-3342)。
 *
 * ツール説明の本文は日本語だけで、外部の AI サービスのディレクトリ (Meta Muse・Grok・
 * Cursor 等) の審査者や英語圏の利用者には、用途と副作用が読めなかった。各説明の先頭に
 * 1〜2 文の英語を足す。書くのは 3 点: 何をするか / 読み取りか書き込みか /
 * 出力ページを消費するか。既存の日本語の注意書きは消さない (server.ts が前に足すだけ)。
 *
 * 対象は ChatGPT 専用ツール (widget・デザイン編集) を除く、HTTP の全経路に出るツール。
 * 表に無いツールは説明を変えない。stdio には付けない (server.ts の registerTool ラッパーの HTTP 分岐)。
 * 読み取り・書き込みの記述は各ツールの `annotations.readOnlyHint` と揃える
 * (server.spec.ts で照合する)。
 */
export const TOOL_ENGLISH_SUMMARIES: Readonly<Record<string, string>> = {
  list_templates:
    'Lists the PDF templates (designs) in your Re:port Flow workspace. Read-only; uses no output pages.',
  get_design_parameters:
    'Returns the input parameters (variable names and types) of one template, so the values to fill in are known before generating. Read-only; uses no output pages.',
  generate_pdf_sync:
    'Generates one PDF from a template and the given parameter values, and returns a link to its page in the Re:port Flow web app output history (sign-in required; not a direct file download). Writes: creates a PDF file in your workspace and uses output pages from the monthly plan allowance.',
  generate_pdfs_async:
    'Starts generating many PDFs from one template in the background and returns a request id and the output-history page URL in the Re:port Flow web app; check progress with get_generation_status. Writes: creates PDF files in your workspace and uses output pages from the monthly plan allowance.',
  get_generation_status:
    'Checks the progress and result of a background generation request by its requestId. Read-only; uses no output pages.',
  suggest_params:
    "Turns a natural-language description into a parameter JSON for a template, using the client's own model (MCP sampling). Read-only; generates no PDF and uses no output pages.",
  search:
    'Finds templates in your workspace by name (search tool for connectors that expect search/fetch). Read-only; uses no output pages.',
  fetch:
    "Returns one workspace template's parameter schema by id (fetch tool for connectors that expect search/fetch). Read-only; uses no output pages.",
  search_gallery_templates:
    "Searches Re:port Flow's public template gallery by keyword for templates not yet in your workspace. Read-only; uses no output pages.",
  get_gallery_template:
    'Returns the details of one public gallery template by slug. Read-only; uses no output pages.',
  copy_gallery_template:
    'Copies a public gallery template into your workspace so it can be used for PDF generation. Writes: every call creates a new template in your workspace; uses no output pages.',
  get_public_form:
    'Reads the input fields of a public form shared as a /forms/# URL, and returns a blank params object to fill in. Needs a signed-in Re:port Flow account of any workspace role. Read-only; uses no output pages.',
  generate_pdf_from_public_form:
    "Generates one PDF from a public form URL and the given values, and returns a download link valid for one hour. Writes: the PDF and the entered values stay in the form publisher's workspace, and each call uses one of the form's attempts. Uses the publisher's output pages, not yours.",
  list_public_form_pdfs:
    'Lists the PDFs you generated from public forms, with fresh download links valid for one hour. Read-only; uses no output pages.',
};

/** 英語の要約があれば日本語の説明の前に足す。無ければ説明をそのまま返す。 */
export const withEnglishSummary = (
  name: string,
  description: string | undefined,
): string | undefined => {
  const summary = TOOL_ENGLISH_SUMMARIES[name];
  if (summary === undefined || description === undefined) return description;
  return `${summary}\n\n${description}`;
};
