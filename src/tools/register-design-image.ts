import { z } from 'zod';
import { AuthRequiredError } from '../auth.js';
import {
  ChatGptFileError,
  chatGptFileInputSchema,
  logImageHandoff,
  newCorrelationId,
  receiveChatGptImage,
  type ChatGptFile,
  type ReceivedImage,
} from '../chatgpt-file.js';
import {
  registerDesignAsset,
  type RegisteredDesignAsset,
} from '../design-ops-client.js';
import { HttpError, WRITE_REJECTED_STATUSES } from '../http.js';
import { PLAN_REQUIRED_MESSAGE } from '../tool-guard.js';
import {
  errorResult,
  resolveWorkspaceId,
  type DesignEditorToolResult,
} from './design-editor-common.js';

/**
 * 会話の中の画像（添付、または ChatGPT が資料から作った画像）を 1 枚登録し、テンプレートの
 * ページ背景に使えるキーを返す（PRJ-3-3373。親 PRJ-3-3371）。
 *
 * 資料の画像化は ChatGPT が行い、ここは PNG / JPEG だけを受け取る。**テンプレートは変えない**:
 * 返したキーを既存の preview_design_changes の batch に入れ、ユーザーが「適用」を押したときに
 * 初めて背景になる（適用の経路を別に作らない）。適用しなかった画像は API 側で期限切れになる。
 *
 * 複数ページは 1 枚ずつ呼ぶ。どの画像をどのページに使うかは呼び出しごとの `pageId` で受け、そのまま
 * 次の操作に入れて返すので、登録の順番が前後しても割り当ては変わらない。
 */
export const registerDesignImageTool = {
  name: 'register_design_image',
  description:
    '会話に添付された画像、または ChatGPT が資料から作った画像（PNG / JPEG、10MB まで）を 1 枚登録し、テンプレートのページの背景に使う imageKey を返します（要認証・ワークスペースの編集者以上）。登録しただけではテンプレートは変わりません。' +
    'PDF・Word・Excel・PowerPoint・Google ドキュメントなどの文書はそのまま渡せません。先に ChatGPT で、使うページだけを PNG の画像にしてください。どの資料・どのページを使うか、どのページの背景にするかがはっきりしないときは、呼ぶ前にユーザーに確認してください。' +
    '先に open_design_editor でページ ID を取得し、背景にするページの ID を pageId に入れてください。複数ページのときは画像 1 枚につき 1 回呼び、画像とページの対応をユーザーの指定どおりに保ってください。' +
    '登録できたら、結果の operation（複数ページなら全部を 1 つの batch にまとめて）を preview_design_changes に渡してプレビューを見せてください。背景が変わるのは、ユーザーが画面の「適用」を押したときだけです。',
};

export const registerDesignImageInputSchema = {
  file: chatGptFileInputSchema,
  pageId: z
    .string()
    .min(1)
    .max(128)
    .describe(
      'この画像を背景にするページの ID（open_design_editor の pages[].id）',
    ),
};

export type RegisterDesignImageInput = { file: ChatGptFile; pageId: string };

const NOT_CHANGED = 'テンプレートは変わっていません。';

const isRegisteredAsset = (value: unknown): value is RegisteredDesignAsset => {
  if (value === null || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['imageKey'] === 'string' &&
    v['imageKey'] !== '' &&
    typeof v['width'] === 'number' &&
    typeof v['height'] === 'number' &&
    typeof v['expiresAt'] === 'string'
  );
};

/** 登録の失敗の説明。同じ画像の再送は重複しないので、結果が不明なら呼び直してよい */
const describeRegisterError = (
  err: unknown,
): { outcome: string; text: string } => {
  if (err instanceof AuthRequiredError) {
    return { outcome: 'auth_required', text: err.message };
  }
  if (err instanceof HttpError) {
    if (err.code === 'DESIGN_AGENT_OPS_PLAN_REQUIRED') {
      return { outcome: 'plan_required', text: PLAN_REQUIRED_MESSAGE };
    }
    if (err.status === 403) {
      return {
        outcome: 'permission_denied',
        text: `画像を登録する権限がありません: ${err.message} ワークスペースの編集者以上が必要です。`,
      };
    }
    if (
      err.status === 400 ||
      err.status === 413 ||
      WRITE_REJECTED_STATUSES.has(err.status)
    ) {
      return {
        outcome: err.code ?? `http_${err.status}`,
        text: `画像を登録できませんでした: ${err.message}`,
      };
    }
  }
  return {
    outcome: 'unknown',
    text: '画像を登録できたか確認できませんでした。同じ画像でもう一度呼び直してください（同じ画像は重複して登録されません）。',
  };
};

export const handleRegisterDesignImage = async (
  input: RegisterDesignImageInput,
): Promise<DesignEditorToolResult> => {
  const correlationId = newCorrelationId();
  const fail = (
    outcome: string,
    text: string,
    bytes?: number,
  ): DesignEditorToolResult => {
    logImageHandoff('register_design_image', {
      correlationId,
      outcome,
      bytes,
    });
    const failed = errorResult(`${text} ${NOT_CHANGED}`);
    return {
      ...failed,
      structuredContent: {
        ...failed.structuredContent,
        error: outcome,
        correlationId,
      },
    };
  };

  const resolved = await resolveWorkspaceId();
  if ('error' in resolved) return resolved.error;

  let image: ReceivedImage;
  try {
    image = await receiveChatGptImage(input.file);
  } catch (err) {
    return err instanceof ChatGptFileError
      ? fail(err.code, err.message)
      : fail('internal_error', '画像を受け取れませんでした。');
  }

  let asset: RegisteredDesignAsset;
  try {
    const response: unknown = await registerDesignAsset(resolved.workspaceId, {
      mimeType: image.mimeType,
      contentBase64: image.bytes.toString('base64'),
    });
    // 2xx なのにキーが読めない。登録済みと言い切らず、呼び直しを案内する
    if (!isRegisteredAsset(response)) throw new Error('invalid response');
    asset = response;
  } catch (err) {
    const { outcome, text } = describeRegisterError(err);
    return fail(outcome, text, image.bytes.length);
  }

  logImageHandoff('register_design_image', {
    correlationId,
    outcome: 'registered',
    bytes: image.bytes.length,
  });
  const structuredContent = {
    registered: true,
    imageKey: asset.imageKey,
    mimeType: image.mimeType,
    width: asset.width,
    height: asset.height,
    expiresAt: asset.expiresAt,
    // そのまま preview_design_changes の batch.operations に入れられる形
    operation: {
      kind: 'update_page',
      pageId: input.pageId,
      patch: { image: asset.imageKey },
    },
    applied: false,
    correlationId,
  };
  return {
    content: [
      {
        type: 'text',
        text: `画像を登録しました。${NOT_CHANGED}続けて operation を preview_design_changes の batch に入れてプレビューを見せてください（複数ページのときは、全部の画像を登録してから 1 つの batch にまとめる）。背景が変わるのは、ユーザーが「適用」を押したときだけです。適用しなければ、登録した画像は期限（expiresAt）の後に消えます。\n${JSON.stringify(structuredContent, null, 2)}`,
      },
    ],
    structuredContent,
  };
};
