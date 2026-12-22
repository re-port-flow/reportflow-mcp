import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AuthRequiredError } from '../auth.js';
import { HttpError, WRITE_REJECTED_STATUSES } from '../http.js';
import { PLAN_REQUIRED_MESSAGE, type ToolContentBlock } from '../tool-guard.js';
import {
  BLANK_DESIGN_PAGE_SIZES,
  createBlankDesign,
  type BlankDesignPageSize,
  type CreateBlankDesignResponse,
} from '../design-ops-client.js';
import {
  errorResult,
  resolveWorkspaceId,
  type DesignEditorToolResult,
  type DesignEditorResultOptions,
} from './design-editor-common.js';
import { handleOpenDesignEditor } from './open-design-editor.js';

/**
 * ChatGPT で帳票のデザインを白紙から新しく作る書き込みツール（PRJ-3-3145）。
 *
 * 一次仕様: Notion「ChatGPT内デザイン編集（MCP Apps ウィジェット）一次仕様案」と
 * 親タスク PRJ-3-3144 の決定（2026-12-06 kobori）: 専用の一括生成は作らず、白紙を一度作って
 * 保存し、そのデザインを既存の編集（open → preview → ユーザーの適用）で仕上げる。白紙の作成と
 * 変更の適用は別の操作。
 *
 * - 作る先はアクセストークンの `workspace_id` に固定（引数で受けない。copy_gallery_template と同じ）
 * - 作成は reposts-api の `POST /:ws/design/agent-ops/blank`（PRJ-3-3146）。同じ `requestId` の
 *   再送は新しく作らず同じ designId を返す。ツールの再呼び出しで白紙を増やさないため、
 *   **結果が分からない失敗では同じ requestId での再呼び出しを案内する**
 * - 作成に成功したら、同じ designId で既存の open_design_editor の処理を呼び、編集画面
 *   （ウィジェット）を開いて返す。開く処理だけが失敗したら、作成済みの designId と
 *   open_design_editor での開き直しを案内し、作成を繰り返させない
 */
export const createBlankDesignTool = {
  name: 'create_blank_design',
  description:
    'ユーザーが帳票・テンプレートを「新規で作って」「一から作って」のように明示的に新しく作るよう頼んだときに、白紙のテンプレートを 1 件作り、そのまま ChatGPT 内の編集画面（プレビュー付き）で開きます（要認証・ワークスペースの編集者以上）。ギャラリーの複製や既存テンプレートの designId は不要です。作る先のワークスペースは接続時の認可で決まっており、引数で変更できません。' +
    '既存のテンプレートを編集したい・PDF を出したいだけのときは呼ばないでください（既存の編集は open_design_editor、PDF は list_templates から）。' +
    '結果は open_design_editor と同じ（ページ・オブジェクト・用紙の大きさ・revision）なので、続けて preview_design_changes で依頼どおりの要素（タイトル・明細欄・合計欄など）を足す変更案を作ってください。変更はユーザーが画面の「適用」を押すまで保存されません（白紙のテンプレートは作成時点で保存されています）。' +
    '1 回の依頼で呼ぶのは 1 回だけです。結果が分からない失敗（タイムアウトなど）で再試行するときは、結果に出た requestId と同じ名前・用紙・向きで呼び直してください（同じ requestId なら 2 件目は作られません）。編集画面を開けなかったときは、作成済みの designId で open_design_editor を呼んでください（このツールを呼び直さない）。',
};

export const createBlankDesignInputSchema = {
  label: z
    .string()
    .trim()
    .min(1)
    .max(80)
    .describe('テンプレート名（例: 「請求書」）。ユーザーの依頼から決める'),
  size: z
    .enum(BLANK_DESIGN_PAGE_SIZES)
    .optional()
    .describe('用紙サイズ。省略すると A4'),
  isHorizontal: z.boolean().optional().describe('横向き。省略すると縦'),
  requestId: z
    .string()
    .uuid()
    .optional()
    .describe(
      '再試行のときだけ指定する。前回の結果に出た requestId をそのまま渡す（新しい依頼では省略する）',
    ),
};

export type CreateBlankDesignInput = {
  label: string;
  size?: BlankDesignPageSize;
  isHorizontal?: boolean;
  requestId?: string;
};

const CREATE_ERROR_CODES = {
  inProgress: 'DESIGN_CREATE_IN_PROGRESS',
  requestReused: 'DESIGN_CREATE_REQUEST_REUSED',
  previousAttemptFailed: 'DESIGN_CREATE_PREVIOUS_ATTEMPT_FAILED',
  resultDeleted: 'DESIGN_CREATE_RESULT_DELETED',
  planRequired: 'DESIGN_AGENT_OPS_PLAN_REQUIRED',
} as const;

/** 作成 API が 2xx を返したのに、応答から designId を読めなかった */
export class InvalidCreateResponseError extends Error {
  constructor() {
    super(
      'Re:port Flow API の作成の応答の形が想定と違いました（designId・version・replayed のどれかが読めません）',
    );
    this.name = 'InvalidCreateResponseError';
  }
}

/** requestId を渡した再試行が拒否されたときに、モデルへ以前の呼び出しの確認を促す文 */
const earlierCallNotice = (requestId: string): string =>
  `同じ requestId（${requestId}）の以前の呼び出しでテンプレートが作られている可能性があります。list_templates で確かめてから、必要なときだけ requestId を省略して新しく作ってください。`;

/** 以前の同じ依頼で作られている可能性があるときに widget へ出す利用者向けの文 */
const EARLIER_MAY_EXIST_MESSAGE =
  '前回の同じ依頼でテンプレートが作成済みの可能性があります。作り直す前に、テンプレート一覧でご確認ください。';

/**
 * 作成 API に送る前に拒否された結果（ワークスペース解決の失敗・呼び出しガードの拒否）に
 * `createOutcome: 'not_created'` を付ける。requestId を渡した再試行なら、この呼び出しでは
 * 作られていないことしか言えないので、以前の呼び出しの確認を content と widget の文に足す
 * （describeCreateError を通る拒否と同じ扱い。PRJ-3-3145 のレビュー指摘）
 */
const markNotCreatedBeforeSend = <
  R extends {
    content: ToolContentBlock[];
    structuredContent?: Record<string, unknown>;
  },
>(
  result: R,
  requestId: string | undefined,
): R & { structuredContent: Record<string, unknown> } => {
  const reason = result.content
    .flatMap((part) => (part.type === 'text' ? [part.text] : []))
    .join('\n');
  const base = {
    view: 'error',
    message: reason.replace(/^エラー:\s*/, ''),
    ...result.structuredContent,
    createOutcome: 'not_created',
  };
  if (requestId === undefined) return { ...result, structuredContent: base };
  return {
    ...result,
    content: [
      {
        type: 'text',
        text: `${reason} この呼び出しではテンプレートは作成されていません。${earlierCallNotice(requestId)}`,
      },
    ],
    structuredContent: {
      ...base,
      message: EARLIER_MAY_EXIST_MESSAGE,
      earlierMayExist: true,
    },
  };
};

/** 作成の失敗を、作られたか不明か（同じ requestId で再送してよいか）と文言に分ける */
export const describeCreateError = (
  err: unknown,
  requestId: string,
  input: CreateBlankDesignInput,
): {
  text: string;
  outcomeUnknown: boolean;
  /**
   * この呼び出しでは作られていないが、同じ requestId の以前の呼び出しで作られた（作りかけを
   * 含む）テンプレートが残っているかもしれない。利用者には「作成されていません」と言い切らない
   */
  earlierMayExist?: boolean;
} => {
  // 用紙・向きは常に書く（API は省略を A4・縦に揃えてから照合するので、省略しても明示しても
  // 同じ依頼になる。PRJ-3-3146）
  const sameInput = `名前「${input.label}」・用紙 ${input.size ?? 'A4'}・${input.isHorizontal === true ? '横向き' : '縦向き'}`;
  const retry = `create_blank_design を同じ requestId（${requestId}）と同じ${sameInput}で呼び直せば、2 件目は作られません。`;
  // requestId を渡した呼び出し（再試行）の拒否は「この呼び出し」が作られなかったことしか示さない。
  // 以前の同じ requestId の呼び出しが保存まで済んでいた可能性がある（PRJ-3-3145 のレビュー指摘）
  const retried = input.requestId !== undefined;
  const earlier = earlierCallNotice(requestId);
  const notCreated = (text: string) =>
    retried
      ? {
          text: `${text}この呼び出しではテンプレートは作成されていません。${earlier}`,
          outcomeUnknown: false,
          earlierMayExist: true,
        }
      : {
          text: `${text}テンプレートは作成されていません。`,
          outcomeUnknown: false,
        };
  if (err instanceof AuthRequiredError) {
    return err.retryAttempted
      ? {
          text: `${err.message} 再認証後の送信が失敗したため、作成されたかは不明です。${retry}`,
          outcomeUnknown: true,
        }
      : notCreated(`${err.message} `);
  }
  if (err instanceof HttpError) {
    if (err.status === 403 && err.code === CREATE_ERROR_CODES.planRequired) {
      return notCreated(`${PLAN_REQUIRED_MESSAGE} `);
    }
    if (err.status === 403) {
      return notCreated(
        `テンプレートを作成する権限がありません: ${err.message} ワークスペースの編集者以上が必要です。接続（認可）に designs:write の許可が含まれていない場合は、接続をやり直してください。`,
      );
    }
    if (err.status === 409 && err.code === CREATE_ERROR_CODES.inProgress) {
      return {
        text: `同じ依頼の作成がまだ終わっていません。少し待ってから、${retry}`,
        outcomeUnknown: true,
      };
    }
    if (err.status === 409 && err.code === CREATE_ERROR_CODES.requestReused) {
      // 別の入力で既に使われた requestId。その依頼でテンプレートが作られている可能性がある
      return {
        text: `requestId（${requestId}）は、名前・用紙・向きが違う依頼で既に使われています。その依頼でテンプレートが作られている可能性があります。前回と同じ名前・用紙・向きで呼び直すか、list_templates で確かめてから、必要なときだけ requestId を省略して新しく作ってください。`,
        outcomeUnknown: false,
        earlierMayExist: true,
      };
    }
    if (
      err.status === 409 &&
      err.code === CREATE_ERROR_CODES.previousAttemptFailed
    ) {
      return {
        text: `同じ依頼の前回の作成が失敗しました: ${err.message} 作りかけのテンプレートが残っている可能性があるので、list_templates で確認してから、必要なら requestId を省略して新しく作ってください。`,
        outcomeUnknown: false,
        // この依頼では作られていないが、前の試行の作りかけが残っているかもしれない
        earlierMayExist: true,
      };
    }
    if (err.status === 409 && err.code === CREATE_ERROR_CODES.resultDeleted) {
      return {
        text: `requestId（${requestId}）で作ったテンプレートは、その後に削除されています。作り直すなら requestId を省略して呼んでください。`,
        outcomeUnknown: false,
      };
    }
    if (err.status === 400) {
      return notCreated(
        `入力が不正なため受け付けられませんでした: ${err.message} `,
      );
    }
    if (WRITE_REJECTED_STATUSES.has(err.status)) {
      return notCreated(
        `Re:port Flow API が要求を拒否しました: ${err.message} `,
      );
    }
    return {
      text: `Re:port Flow API がエラーを返しました: ${err.message} 作成されたかは不明です。${retry}`,
      outcomeUnknown: true,
    };
  }
  if (err instanceof InvalidCreateResponseError) {
    return {
      text: `${err.message}。作成されたかは不明です。${retry}`,
      outcomeUnknown: true,
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return {
    text: `${/timed out/i.test(message) ? '作成の応答がタイムアウトしました' : `Re:port Flow API に到達できませんでした: ${message}`}。作成されたかは不明です。${retry}`,
    outcomeUnknown: true,
  };
};

const isPreviousAttemptFailed = (err: unknown): boolean =>
  err instanceof HttpError &&
  err.status === 409 &&
  err.code === CREATE_ERROR_CODES.previousAttemptFailed;

const createdInfo = (
  created: CreateBlankDesignResponse,
  requestId: string,
) => ({
  designId: created.designId,
  version: created.version,
  replayed: created.replayed,
  requestId,
});

/** 作成 API の応答が使える形か（designId が空でない文字列で、replayed が真偽値） */
const isCreatedResponse = (
  value: unknown,
): value is CreateBlankDesignResponse => {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v['designId'] === 'string' &&
    v['designId'] !== '' &&
    typeof v['replayed'] === 'boolean' &&
    typeof v['version'] === 'number'
  );
};

export const handleCreateBlankDesign = async (
  input: CreateBlankDesignInput,
  deps: {
    open?: typeof handleOpenDesignEditor;
    newRequestId?: () => string;
    /** 作ったあとに開く結果の組み立て方（open_design_editor と同じ。PRJ-3-3452） */
    resultOptions?: DesignEditorResultOptions;
  } = {},
): Promise<DesignEditorToolResult> => {
  const open = deps.open ?? handleOpenDesignEditor;
  const resolved = await resolveWorkspaceId();
  if ('error' in resolved) {
    // 作成 API に要求を送っていないので、この呼び出しでは作られていない
    return markNotCreatedBeforeSend(resolved.error, input.requestId);
  }
  const { workspaceId } = resolved;

  const requestId = input.requestId ?? (deps.newRequestId ?? randomUUID)();
  let created: CreateBlankDesignResponse;
  try {
    const response: unknown = await createBlankDesign(workspaceId, {
      requestId,
      label: input.label,
      ...(input.size !== undefined ? { size: input.size } : {}),
      ...(input.isHorizontal !== undefined
        ? { isHorizontal: input.isHorizontal }
        : {}),
    });
    if (!isCreatedResponse(response)) {
      // 2xx なのに designId が読めない。作られたかは分からないので、同じ requestId で再送させる
      throw new InvalidCreateResponseError();
    }
    created = response;
  } catch (err) {
    const { text, outcomeUnknown, earlierMayExist } = describeCreateError(
      err,
      requestId,
      input,
    );
    const failed = errorResult(text);
    return {
      ...failed,
      structuredContent: {
        ...failed.structuredContent,
        // widget に出る利用者向けの文。再試行の指示（ツール名・requestId）はモデル向けの content にだけ書く
        // 2 件目を防げるのはモデルが同じ requestId を渡し直したときだけなので、利用者には
        // 「重複しない」と言い切らず、一覧での確認を促す
        message: outcomeUnknown
          ? '作成されたかを確認できませんでした。同じ会話のまま、もう一度お試しください。重ねて作られていないか、テンプレート一覧でもご確認ください。'
          : earlierMayExist
            ? isPreviousAttemptFailed(err)
              ? '前回の作成が途中で失敗しました。作りかけのテンプレートが残っていないか、テンプレート一覧でご確認ください。'
              : EARLIER_MAY_EXIST_MESSAGE
            : 'テンプレートは作成されていません。理由はチャットの返答をご覧ください。',
        createOutcome: outcomeUnknown ? 'unknown' : 'not_created',
        // widget が「作成できませんでした」と前置きして、本文の「作成済みの可能性」とぶつけないための印
        ...(earlierMayExist === true ? { earlierMayExist: true } : {}),
        ...(outcomeUnknown ? { requestId } : {}),
      },
    };
  }

  const createdText = created.replayed
    ? `同じ依頼（requestId ${requestId}）で作成済みの白紙テンプレート（designId ${created.designId}）を開きました。新しくは作っていません。`
    : `白紙のテンプレート（designId ${created.designId}）を作成して保存しました。`;

  // 作成は済んでいる。ここから先の失敗で「作成に失敗した」と伝えると、モデルが作り直して白紙が増える
  let opened: DesignEditorToolResult;
  try {
    opened = await open({ designId: created.designId }, deps.resultOptions);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    opened = errorResult(message);
  }

  if (opened.isError !== true) {
    const [first, ...rest] = opened.content;
    return {
      ...opened,
      structuredContent: {
        ...opened.structuredContent,
        created: createdInfo(created, requestId),
      },
      content: [
        {
          type: 'text',
          text: `${createdText} ${first.text} 続けて、ユーザーの依頼どおりの要素を preview_design_changes で足してください（変更はユーザーが「適用」を押すまで保存されません）。`,
        },
        ...rest,
      ],
    };
  }

  // 開く処理だけが失敗した。作成済みの ID で再開させる（isError にしない: 作成は成功している）
  const reason =
    typeof opened.structuredContent?.['message'] === 'string'
      ? opened.structuredContent['message']
      : opened.content[0].text.replace(/^エラー:\s*/, '');
  const resume = `編集画面を開けませんでした（${reason}）。テンプレートは作成済みなので、create_blank_design は呼び直さず、open_design_editor を designId ${created.designId} で呼んで開き直してください。`;
  return {
    content: [{ type: 'text', text: `${createdText} ${resume}` }],
    structuredContent: {
      // ウィジェットは designId のある error 表示に「読み直す」（open_design_editor）を出す
      view: 'error',
      // widget に出る利用者向けの文。ツール名入りの指示はモデル向けの content にだけ書く
      // 開く処理の失敗理由（reason）は入れない（designs:write や list_templates などモデル向けの
      // 指示を含むことがある。理由はモデル向けの content にだけ書く）
      message: `白紙のテンプレート（${created.designId}）は作成・保存済みです。「読み直す」で開き直せます。`,
      designId: created.designId,
      created: createdInfo(created, requestId),
    },
  };
};

/**
 * 呼び出しガード（プラン・権限・scope）の拒否は作成 API に要求を送る前に返るので、
 * `createOutcome: 'not_created'` を付けて widget に「変更は反映されていません」を出させない。
 * ハンドラが投げた例外はここを素通りし、外側の withErrorView が汎用の失敗にする
 * （作成後に投げた可能性を「作られていない」と言い切らないため）。
 */
export const markRejectedAsNotCreated =
  <
    I,
    R extends {
      content: ToolContentBlock[];
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    },
  >(
    handler: (input: I) => Promise<R>,
  ): ((
    input: I,
  ) => Promise<R & { structuredContent?: Record<string, unknown> }>) =>
  async (input) => {
    const result = await handler(input);
    if (result.isError !== true || result.structuredContent !== undefined) {
      return result;
    }
    const requestId = (input as { requestId?: unknown } | undefined)?.requestId;
    return markNotCreatedBeforeSend(
      result,
      typeof requestId === 'string' ? requestId : undefined,
    );
  };
