import { z } from 'zod';
import { TEMPLATE_SELECTION_INSTRUCTION } from './template-selection.js';

export const generatePdfPromptDef = {
  name: 'generate_pdf',
  description:
    'PDF を 1 件出力するためのレシピプロンプト。テンプレート選択 → パラメータ確認 → 出力のステップを Claude に提示します。',
  argsSchema: {
    designId: z
      .string()
      .optional()
      .describe(
        'designId（テンプレートのID。list_templates の id。16 文字の英数字で UUID ではない。例: 0eUDdgAjNXrrItA2）。未指定の場合は list_templates から選ぶ手順を含めます。',
      ),
    description: z
      .string()
      .optional()
      .describe(
        '出力する PDF の内容を自然文で記述（例: "請求書、宛先A社、合計1万円"）',
      ),
    outputDir: z
      .string()
      .optional()
      .describe(
        '保存先ディレクトリ。未指定時はクライアントのワークスペース直下。',
      ),
  },
};

export type GeneratePdfPromptInput = {
  designId?: string;
  description?: string;
  outputDir?: string;
};

export type PromptResult = {
  messages: Array<{
    role: 'user' | 'assistant';
    content: { type: 'text'; text: string };
  }>;
};

/**
 * 値を尋ねるときにサンプルという選択肢を添える文 (PRJ-3-2717)。利用者の選択なしにはサンプルを作らない。要件 (description) の有無どちらの分岐にも
 * 同じ文を入れる。片方にだけ入れると、ツール説明の SAMPLE_GENERATION_POLICY と逆向きの
 * 指示が同じ LLM に届く (PR #216 のレビュー指摘)。利用者に見える本文なので、チケット番号は
 * 文字列に入れない (同 PR のレビュー指摘)。
 */
export const TRIAL_SAMPLE_EXCEPTION =
  'ユーザーに値を尋ねるときは、同じ返答の中で、実データが手元に無ければサンプルと分かる値（例:「サンプル株式会社」）で先に PDF を 1 件だけ作ることもできると選択肢として添え、聞き返しを 1 回にまとめること。サンプルはユーザーが選んだときに限り作り、その場合は、サンプルであること、サンプルの出力も出力ページを消費したこと（テンプレートによっては複数ページになり、その分を消費する）を明記し、実データを教えてもらえれば作り直すと伝えること。';

export const handleGeneratePdfPrompt = (
  input: GeneratePdfPromptInput,
): PromptResult => {
  const lines = [
    'Re:port Flow で PDF を 1 件出力します。次の手順で進めてください。',
    '',
    input.designId
      ? `1. designId は \`${input.designId}\` を使用します。\`list_templates\` を呼んで該当テンプレートの \`latestVersion\` を確認し、続けて \`get_design_parameters\` でパラメータ構造を取得してください。`
      : TEMPLATE_SELECTION_INSTRUCTION,
    input.description
      ? `2. 以下の要件に基づき、必要な \`params\` を組み立てます: ${input.description}\n   - スキーマの各フィールドに \`description\` があれば、その意味・入力ガイドに沿って値を解釈すること。\n   - スキーマに該当する値が要件にない場合は、ユーザーに具体値を必ず質問すること（プレースホルダー文字列禁止）。${TRIAL_SAMPLE_EXCEPTION}`
      : '2. ユーザーから PDF に入れる内容（金額・日付・宛先など）を聞き出し、`get_design_parameters` のスキーマに沿って `params` を組み立ててください。各フィールドに `description` があればその意味・入力ガイドに従い、判断できない値はユーザーに必ず確認すること。' +
        TRIAL_SAMPLE_EXCEPTION,
    `3. \`generate_pdf_sync\` を呼んで PDF を出力します（\`version\` は手順 1 で確認した \`latestVersion\` を渡すこと）。${
      input.outputDir
        ? `outputDir は \`${input.outputDir}\` を使用してください。`
        : 'outputDir はユーザーが明示した場合のみ指定し、未指定なら省略してください（クライアントのワークスペース直下に保存されます）。'
    }`,
    '4. 出力した PDF のローカルパスをユーザーに伝えてください。',
    '',
    'もし途中で「再認証が必要です」を含むエラーが出た場合は、最初に `authenticate` ツールを呼び直してください。',
  ];
  return {
    messages: [
      {
        role: 'user',
        content: { type: 'text', text: lines.join('\n') },
      },
    ],
  };
};
