import { z } from 'zod';
import {
  applyDesignOps,
  type DesignOpsApplyResponse,
  type DesignOpsBatch,
  type DesignOpsFailure,
  type DesignOpsPageSizeMm,
} from '../design-ops-client.js';
import {
  applyBatchInputSchema,
  describeApplyError,
  designIdInputSchema,
  errorResult,
  isRequestedPageSize,
  pageSizeInputSchema,
  resolveWorkspaceId,
  type DesignEditorToolResult,
} from './design-editor-common.js';
import {
  proposalBasePageSize,
  verifyProposal,
} from './design-proposal-token.js';

/**
 * プレビューした変更案を反映する書き込みツール（PRJ-3-2679）。
 *
 * 仕様の判断 Q2「プレビュー後にユーザーが適用」に従い、**ウィジェットの「適用」ボタンから
 * 呼ぶ**ためのツール。モデルには見せない（`_meta.ui.visibility: ['app']`。server.ts）。
 * ホストがこの指定を解釈しない場合でも、`expectedRevision` がプレビュー以降の編集と
 * 食い違えば API が拒否し、書き込み系ツールとしてホストの確認 UI の対象にもなる。
 *
 * - 結び付け: `proposalToken`（preview の署名）が designId・version・expectedRevision・batch・
 *   用紙の大きさと一致しなければ API を呼ばない。ホストが非表示指定を解釈しなくても、プレビューした
 *   batch 以外は書かない（reportflow-mcp#208。`design-proposal-token.ts`）
 * - 冪等: `executionId` が同じで batch も同じ再送は、二重に適用されず前回の結果が返る
 * - 競合: `expectedRevision` が適用直前の state と違えば `revision_mismatch` で何も書かない。
 *   用紙の大きさがプレビューのときと違えば `page_size_mismatch` で何も書かない（PRJ-3-3379）
 */
export const applyDesignChangesTool = {
  name: 'apply_design_changes',
  description:
    'preview_design_changes で確認した変更案をテンプレートに反映します（要ワークスペースの編集者以上）。編集画面の「適用」ボタンから呼ばれます。expectedRevision にはプレビューの baseRevision を、proposalToken にはプレビューの proposalToken を渡します（プレビューした変更案と同じものしか反映できません）。プレビューの後に別の編集が入っていた場合は反映せずに競合を返します。',
};

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export const applyDesignChangesInputSchema = {
  designId: designIdInputSchema,
  version: z
    .number()
    .int()
    .min(1)
    .describe('プレビューの version（テンプレートの最新版）'),
  expectedRevision: z
    .string()
    .min(1)
    .max(128)
    .describe('プレビューの baseRevision'),
  executionId: z
    .string()
    .regex(UUID)
    .describe(
      '冪等キー（UUID）。変更案ごとに新しく作り、同じ変更案の再送には同じ値を使う',
    ),
  batch: applyBatchInputSchema,
  pageSize: pageSizeInputSchema.optional(),
  proposalToken: z
    .string()
    .min(1)
    .max(200)
    .describe('プレビューの proposalToken（プレビューした変更案への署名）'),
};

export type ApplyDesignChangesInput = {
  designId: string;
  version: number;
  expectedRevision: string;
  executionId: string;
  batch: DesignOpsBatch;
  pageSize?: DesignOpsPageSizeMm;
  proposalToken: string;
};

/** 失敗コードごとの次の一手（書き込みは起きていない） */
const conflictGuide: Readonly<Record<string, string>> = {
  revision_mismatch:
    'プレビューの後に、別の画面やユーザーがこのテンプレートを編集しました。open_design_editor で最新の状態を読み直し、変更案を作り直してください（相手の編集は保たれています）。',
  page_size_mismatch:
    'プレビューの後に、用紙の大きさが変更されました。open_design_editor で最新の状態を読み直し、変更案を作り直してください。',
  stale_version:
    'プレビューの後にテンプレートの新しい版が作られました。open_design_editor で最新版を開き直してください。',
  execution_id_reused:
    '同じ executionId が別の変更案に使われています。新しい executionId で送ってください。',
  concurrent_write:
    '保存が他の書き込みと競合しました。open_design_editor で読み直してからもう一度プレビューしてください。',
  run_reverted:
    'この変更は取り消し済みです。open_design_editor で読み直してください。',
  // 登録した画像は、プレビューの後でも期限が過ぎると消える（PRJ-3-3371）
  image_asset_expired:
    'プレビューの後に、登録した画像の期限が切れました。register_design_image で同じ画像を登録し直し、返った imageKey で変更案を作り直してください。',
};

const failureResult = (
  input: ApplyDesignChangesInput,
  response: Exclude<DesignOpsApplyResponse, { outcome: 'success' }>,
): DesignEditorToolResult => {
  const error = response.error ?? { code: 'unknown', message: '' };
  const guide =
    response.outcome === 'permission_denied'
      ? 'このテンプレートを編集する権限がありません（ワークスペースの編集者以上が必要です）。'
      : (conflictGuide[error.code] ?? '');
  return {
    structuredContent: {
      view: 'apply_failed',
      designId: input.designId,
      outcome: response.outcome,
      error,
      ...(typeof response.currentRevision === 'string'
        ? { currentRevision: response.currentRevision }
        : {}),
    },
    content: [
      {
        type: 'text',
        text: `エラー: 変更を反映できませんでした（${response.outcome} / ${error.code}）。変更は反映されていません。${guide}${error.message ? ` 詳細: ${error.message}` : ''}`,
      },
    ],
    isError: true,
  };
};

/** API（usecase）が返す失敗の outcome。どれも書き込みは起きていない */
const KNOWN_FAILURE_OUTCOMES: ReadonlySet<string> = new Set<
  DesignOpsFailure['outcome']
>([
  'validation_failed',
  'conflict',
  'permission_denied',
  'unsupported',
  'external_failure',
]);

const isKnownFailure = (
  response: DesignOpsApplyResponse,
): response is DesignOpsFailure => KNOWN_FAILURE_OUTCOMES.has(response.outcome);

/** 反映されたかを断定できない結果。同じ executionId で再送すれば二重には適用されない */
const unknownOutcomeResult = (
  input: ApplyDesignChangesInput,
): DesignEditorToolResult => ({
  ...errorResult(
    `Re:port Flow API が契約外の応答を返しました。反映されたかは不明です。同じ executionId（${input.executionId}）と同じ batch で再送すれば、二重に適用されることはありません。`,
  ),
  structuredContent: {
    view: 'apply_failed',
    designId: input.designId,
    outcomeUnknown: true,
  },
});

export const handleApplyDesignChanges = async (
  input: ApplyDesignChangesInput,
): Promise<DesignEditorToolResult> => {
  const resolved = await resolveWorkspaceId();
  if ('error' in resolved) return resolved.error;
  const { workspaceId } = resolved;

  // プレビューした変更案と同じか。違えば API を呼ばない（書き込みは起きない）
  if (
    !verifyProposal(input.proposalToken, {
      workspaceId,
      designId: input.designId,
      version: input.version,
      baseRevision: input.expectedRevision,
      batch: input.batch,
      ...(input.pageSize ? { pageSize: input.pageSize } : {}),
    })
  ) {
    return {
      ...errorResult(
        'プレビューした変更案と一致しないため、反映していません（変更は反映されていません）。preview_design_changes で変更案をプレビューし直し、画面の「適用」から反映してください。',
      ),
      structuredContent: {
        view: 'apply_failed',
        designId: input.designId,
        outcome: 'proposal_mismatch',
      },
    };
  }

  const expectedPageSize = proposalBasePageSize(input.proposalToken);
  let response: DesignOpsApplyResponse;
  try {
    response = await applyDesignOps(workspaceId, input.designId, {
      version: input.version,
      executionId: input.executionId,
      expectedRevision: input.expectedRevision,
      ...(input.batch.operations.length > 0 ? { batch: input.batch } : {}),
      ...(input.pageSize ? { pageSize: input.pageSize } : {}),
      ...(expectedPageSize ? { expectedPageSize } : {}),
    });
  } catch (err) {
    const { text, outcomeUnknown } = describeApplyError(err, input.executionId);
    return {
      ...errorResult(text),
      structuredContent: {
        view: 'apply_failed',
        designId: input.designId,
        outcomeUnknown,
      },
    };
  }

  // 2xx だが契約外（形が違う・知らない outcome・成功なのに revision が無い）は、書き込みが
  // 起きたかを断定できない。「反映されていない」と言い切ると widget が executionId を捨て、
  // 次の適用が新しい ID になって冪等による二重適用の防止が効かなくなる（reportflow-mcp#208）
  if (
    response === null ||
    typeof response !== 'object' ||
    typeof response.outcome !== 'string'
  ) {
    return unknownOutcomeResult(input);
  }
  if (response.outcome !== 'success') {
    return isKnownFailure(response)
      ? failureResult(input, response)
      : unknownOutcomeResult(input);
  }
  if (typeof response.revision !== 'string') return unknownOutcomeResult(input);
  // 用紙の大きさが変わったと確かめられないのに「反映しました」と出さない（PRJ-3-3379）
  if (
    input.pageSize &&
    !isRequestedPageSize(response.pageSize, input.pageSize)
  ) {
    return unknownOutcomeResult(input);
  }

  const structured = {
    view: 'applied',
    designId: input.designId,
    revision: response.revision,
    replayed: response.replayed === true,
    touchedPageIds: Array.isArray(response.touchedPageIds)
      ? response.touchedPageIds
      : [],
    ...(input.pageSize ? { pageSize: response.pageSize } : {}),
  };
  return {
    structuredContent: structured,
    content: [
      {
        type: 'text',
        text: `${structured.replayed ? '同じ変更は既に反映済みでした（二重には適用していません）。' : '変更を反映しました。'}新しい revision: ${structured.revision}`,
      },
    ],
  };
};
