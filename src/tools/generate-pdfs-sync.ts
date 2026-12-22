import { generatePdfsSync, ContentDto } from '../client.js';
import {
  attachPlanNotice,
  type PlanNoticeResolver,
} from '../workspace-usage.js';
import {
  isSyncGenerationTimeout,
  SYNC_TIMEOUT_GUIDANCE,
} from './sync-timeout.js';
import { PARAMS_VALUE_NOTE } from './sample-policy.js';

export const generatePdfsSyncTool = {
  name: 'generate_pdfs_sync',
  description:
    '複数のパラメータセットでPDFを一括で同期出力し、ZIPファイルとして返します。出力完了後にZIPファイルのローカルパスを返します。outputDir を指定するとそのディレクトリに、未指定の場合はクライアントのワークスペース (Roots) または OS 一時ディレクトリに保存します。zipFileName で出力 ZIP のファイル名を指定可能 (デフォルト download.zip)。生成が 60 秒を超えると API がタイムアウト (504) し、ZIP を受け取れません (サーバー側では生成が続き、ページが消費されることがあります)。件数が多いなど 60 秒を超えうる生成には generate_pdfs_async が向いています。\n\nparams のキーと型は get_design_parameters が返すパラメータ構造に対応します。' +
    PARAMS_VALUE_NOTE +
    '\n\n【passthrough のプライバシー注意】contents[].passthrough のトップレベルの文字列/数値の値は出力した PDF の XMP メタデータに埋め込まれ、PDF 受領者や OS のファイル検索 (Spotlight / Windows Search) から閲覧可能になるため、個人情報・機微情報の受け渡しには向きません。',
};

export type GeneratePdfsSyncInput = {
  designId: string;
  version: number;
  contents: ContentDto[];
  outputDir?: string;
  zipFileName?: string;
};

export type GeneratePdfsSyncDeps = {
  resolveOutputDir?: () => Promise<string | undefined>;
  /**
   * 明示 `outputDir` 指定時の許可ルート集合解決。詳細は generate-pdf-sync.ts を参照。
   */
  resolveAllowedRoots?: () => Promise<string[]>;
  /**
   * 生成成功時に応答へ添えるプラン / 使用量ブロックの解決関数
   * (既定: `workspace-usage.ts` の `resolvePlanNotice`)。テストからの差し替え用。
   */
  resolvePlanNotice?: PlanNoticeResolver;
};

export type GeneratePdfsSyncResult = {
  content: [{ type: 'text'; text: string }];
  isError?: true;
};

export const handleGeneratePdfsSync = async (
  input: GeneratePdfsSyncInput,
  deps: GeneratePdfsSyncDeps = {},
): Promise<GeneratePdfsSyncResult> => {
  try {
    const outputDir = input.outputDir ?? (await deps.resolveOutputDir?.());
    const allowedRoots =
      input.outputDir != null && deps.resolveAllowedRoots
        ? await deps.resolveAllowedRoots()
        : undefined;
    const filePath = await generatePdfsSync({
      ...input,
      outputDir,
      allowedRoots,
    });
    // プラン / 使用量 (取得できたときだけ `plan` が生える。失敗は黙って省く)。
    // text は JSON そのものなので、後ろに文章を足さずキーとして載せる。
    const payload = await attachPlanNotice(
      { filePath },
      deps.resolvePlanNotice,
    );
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [
        {
          type: 'text',
          text: isSyncGenerationTimeout(err)
            ? `エラー: ${message}\n${SYNC_TIMEOUT_GUIDANCE}`
            : `エラー: ${message}`,
        },
      ],
      isError: true,
    };
  }
};
