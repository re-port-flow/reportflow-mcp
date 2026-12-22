import { generatePdfAsync, ContentDto, ExportResponse } from '../client.js';
import {
  attachPlanNotice,
  type PlanNoticeResolver,
} from '../workspace-usage.js';
import { PARAMS_VALUE_NOTE } from './sample-policy.js';

export const generatePdfAsyncTool = {
  name: 'generate_pdf_async',
  description:
    'designId（テンプレートのID）とパラメータを指定してPDFを非同期で出力します。即座にrequestIdとfiles情報を返します。生成の完了・失敗は get_generation_status で確認でき、PDFはdownload_fileツールでダウンロードできます。\n\nparams のキーと型は get_design_parameters が返すパラメータ構造に対応します。' +
    PARAMS_VALUE_NOTE +
    '\n\n【passthrough のプライバシー注意】content.passthrough のトップレベルの文字列/数値の値は出力した PDF の XMP メタデータに埋め込まれ、PDF 受領者や OS のファイル検索 (Spotlight / Windows Search) から閲覧可能になるため、個人情報・機微情報の受け渡しには向きません。',
};

export type GeneratePdfAsyncInput = {
  designId: string;
  version: number;
  content: ContentDto;
};

export type GeneratePdfAsyncResult = {
  content: [{ type: 'text'; text: string }];
  isError?: true;
};

export type GeneratePdfAsyncDeps = {
  /**
   * 生成成功時に応答へ添えるプラン / 使用量ブロックの解決関数
   * (既定: `workspace-usage.ts` の `resolvePlanNotice`)。テストからの差し替え用。
   */
  resolvePlanNotice?: PlanNoticeResolver;
};

export const handleGeneratePdfAsync = async (
  input: GeneratePdfAsyncInput,
  deps: GeneratePdfAsyncDeps = {},
): Promise<GeneratePdfAsyncResult> => {
  try {
    const result: ExportResponse = await generatePdfAsync(input);
    // プラン / 使用量 (取得できたときだけ `plan` が生える。失敗は黙って省く)。
    // text は JSON そのものなので、後ろに文章を足さずキーとして載せる。
    //
    // `excludesPendingJob`: async エンドポイントは requestId を即返し、ページ数の
    // 記録 (`_postFileGeneration`) は応答後に走るため、ここで読む使用量には
    // **いま受理したジョブぶんが入っていない**。現在値として読ませない
    // (PR #123 のレビュー指摘)。
    const payload = await attachPlanNotice(result, deps.resolvePlanNotice, {
      excludesPendingJob: true,
    });
    return {
      content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `エラー: ${message}` }],
      isError: true,
    };
  }
};
