import { listDesigns, DesignListResponse } from '../client.js';
import { COPY_PERMISSION_NOTE } from './copy-gallery-template.js';

export const listTemplatesTool = {
  name: 'list_templates',
  description:
    'ワークスペース内のテンプレート一覧を取得します。各テンプレートのID・名称・最新バージョン・サムネイルURLを返します。取得したidをdesignId（テンプレートのID）としてPDF出力ツールやget_design_parametersに使用します。テンプレートを選ぶ際は、まず label（名称）とユーザーの希望の一致度を最優先に判断し、最も近いものを選んでください。名称だけで絞り込めない場合に限り作業内容から推測してよく、それでも曖昧な場合は候補を提示してユーザーに確認してください。',
};

/**
 * 一覧のあとに進む手順 (PRJ-3-3124)。
 *
 * 2026-11-01〜12-05 の本番で、MCP を使った社外の 13 ワークスペースは全員が
 * 登録時の見本テンプレートを持っていたのに、生成 (`generate_pdf_sync`) まで
 * 進んだところは 0 件だった。うち 4 つは `list_templates` を呼んだだけで
 * 終わっている。`search_gallery_templates` には PRJ-3-2717 で `nextStep` を
 * 載せたが、一覧には次に何をすればよいかが無かった。
 *
 * 値が足りないときの扱い（聞き返す・サンプルは利用者が選んだときだけ）は
 * `get_design_parameters` / 生成ツールの説明 (`sample-policy.ts`) が決めるので、
 * ここでは言い換えない。
 */
export const LIST_TEMPLATES_NEXT_STEP =
  '利用者の依頼に合うテンプレートを label で選び、その id を designId として get_design_parameters で必要な値を確かめてから generate_pdf_sync で PDF を出力してください。依頼に合うテンプレートが無いときは、search_gallery_templates で公開テンプレートを探し、copy_gallery_template で複製してから同じ手順で出力してください。' +
  COPY_PERMISSION_NOTE;

export const EMPTY_LIST_TEMPLATES_NEXT_STEP =
  'このワークスペースにはまだテンプレートがありません（新しいワークスペースでは通常の状態で、エラーではありません）。search_gallery_templates で利用者の依頼に合う公開テンプレートを探し、copy_gallery_template で複製してから、返された designId で get_design_parameters → generate_pdf_sync へ進んでください。' +
  COPY_PERMISSION_NOTE;

export type ListTemplatesInput = Record<string, never>;

export type ListTemplatesResult = {
  content: [{ type: 'text'; text: string }];
  isError?: true;
};

export const handleListTemplates = async (
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  _input: ListTemplatesInput,
): Promise<ListTemplatesResult> => {
  try {
    const result: DesignListResponse = await listDesigns();
    // `designs` が配列でない応答は契約外で、0 件と区別できない。「まだテンプレートが
    // 無い」と言い切ると、テンプレートのあるワークスペースでも不要な複製へ進ませうる。
    // そのときは従来どおり上流の値だけを返し、次の手順は付けない。
    const body = Array.isArray(result?.designs)
      ? {
          ...result,
          nextStep:
            result.designs.length === 0
              ? EMPTY_LIST_TEMPLATES_NEXT_STEP
              : LIST_TEMPLATES_NEXT_STEP,
        }
      : result;
    return {
      content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `エラー: ${message}` }],
      isError: true,
    };
  }
};
