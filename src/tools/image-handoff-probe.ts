import {
  ChatGptFileError,
  chatGptFileInputSchema,
  logImageHandoff,
  newCorrelationId,
  receiveChatGptImage,
  type ChatGptFile,
} from '../chatgpt-file.js';

/**
 * ChatGPT の添付・変換画像が MCP まで届くかを実機で確かめる検証ツール（PRJ-3-3376）。
 * staging の ChatGPT App 経路だけに出す。**何も保存しない**。返すのは実体の形式・バイト数・
 * SHA-256・相関 ID だけ（取得先が許可外だったときは、許可リストを直すためにホスト名だけを加える）。
 * 実機の確認（PRJ-3-3372）が済んだら外す。
 */
export const imageHandoffProbeTool = {
  name: 'image_handoff_probe',
  description:
    '【検証用】会話に添付された画像、または ChatGPT が作った画像を 1 枚受け取れるかだけを確かめます。画像は保存せず、テンプレートも変えません。受け取った画像の形式・バイト数・SHA-256 を返します。ユーザーが受け渡しの検証を頼んだときだけ呼んでください。',
};

export const imageHandoffProbeInputSchema = { file: chatGptFileInputSchema };

type ProbeResult = {
  content: [{ type: 'text'; text: string }];
  structuredContent: Record<string, unknown>;
  isError?: true;
};

export const handleImageHandoffProbe = async (input: {
  file: ChatGptFile;
}): Promise<ProbeResult> => {
  const correlationId = newCorrelationId();
  try {
    const image = await receiveChatGptImage(input.file);
    const structuredContent = {
      received: true,
      mimeType: image.mimeType,
      byteLength: image.bytes.length,
      sha256: image.sha256,
      correlationId,
    };
    logImageHandoff('image_handoff_probe', {
      correlationId,
      outcome: 'received',
      bytes: image.bytes.length,
    });
    return {
      content: [
        {
          type: 'text',
          text: `画像を受け取れました（保存はしていません）。\n${JSON.stringify(structuredContent, null, 2)}`,
        },
      ],
      structuredContent,
    };
  } catch (err) {
    const known = err instanceof ChatGptFileError ? err : null;
    const code = known?.code ?? 'internal_error';
    logImageHandoff('image_handoff_probe', { correlationId, outcome: code });
    const structuredContent = {
      received: false,
      error: code,
      ...(known?.host !== undefined ? { host: known.host } : {}),
      correlationId,
    };
    return {
      content: [
        {
          type: 'text',
          text: `エラー: ${known?.message ?? '画像の受け取りに失敗しました。'}\n${JSON.stringify(structuredContent, null, 2)}`,
        },
      ],
      structuredContent,
      isError: true,
    };
  }
};
