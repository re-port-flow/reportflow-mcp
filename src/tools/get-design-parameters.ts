import { getDesignParameters } from '../client.js';
import { PARAMS_VALUE_NOTE } from './sample-policy.js';

export const getDesignParametersTool = {
  name: 'get_design_parameters',
  description:
    '指定 designId（テンプレートのID）のパラメータ構造（各フィールドの name・type・label、および作成者が設定した場合は意味・入力ガイドを表す description）を取得します。label は画面に出す表示名（例: 請求書番号）で、generate_pdf_sync / generate_pdfs_async の params のキーになるのは name です（label はキーになりません）。PDF の出力に必要な値を調べるときに使います。Sampling に対応していないクライアントでも使えます。' +
    PARAMS_VALUE_NOTE,
};

export type GetDesignParametersInput = {
  designId: string;
  version?: number;
};

export type GetDesignParametersResult = {
  content: [{ type: 'text'; text: string }];
  isError?: true;
};

export const handleGetDesignParameters = async (
  input: GetDesignParametersInput,
): Promise<GetDesignParametersResult> => {
  try {
    const result = await getDesignParameters(input.designId, input.version);
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      content: [{ type: 'text', text: `エラー: ${message}` }],
      isError: true,
    };
  }
};
