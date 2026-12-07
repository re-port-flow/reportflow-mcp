import { fetchJson } from './http.js';
import { requestWithAuth } from './auth.js';
import { getAppKey, getMainApiBaseUrl } from './gallery-client.js';

/**
 * reposts-api のデザイン操作 API（`/:workspaceId/design/:id/agent-ops/*`）のクライアント
 * （PRJ-3-2678 / ChatGPT 内編集。API 側は reposts-api の PRJ-3-2680）。白紙作成だけは
 * 対象のデザインがまだ無いので `/:workspaceId/design/agent-ops/blank`（PRJ-3-3146）。
 *
 * 一次仕様: Notion「ChatGPT内デザイン編集（MCP Apps ウィジェット）一次仕様案」
 * （判断記録 2026-11-07: ネイティブ widget・プレビュー後に適用・`designs:write`）。
 *
 * - 認証は Bearer（`requestWithAuth`）。scope は 4 本（state / preview / apply / blank）とも
 *   `designs:write`（API 側の宣言）
 * - workspaceId は呼び出し側がアクセストークンの `workspace_id` から渡す（ツール引数では受けない）
 * - `app-key` は `@DefaultController` の VerifyVersion ガードの必須ヘッダー（無いと 412）
 * - 操作の結果（`outcome`）は**常に 200 の本文**で返る。HTTP エラーは認証・scope・ロール・
 *   入力検査（DTO）の拒否だけ。例外は白紙作成（blank）で、成功は 201、冪等の衝突などは
 *   409 と `code`（`DESIGN_CREATE_*`）、テンプレート数の上限は 429 で返る
 */

/** 帳票のページ（core の PageScheme。MCP が読むフィールドだけを型付けする） */
export type DesignOpsObject = {
  id?: string;
  objectType?: string;
  label?: string;
  text?: string;
  objectSchemes?: DesignOpsObject[];
  /*
   * 配置（PRJ-3-2678）。API は ObjectScheme をそのまま返すので他のプロパティも来るが、
   * モデルへの要約に使うものだけを型に書く（値は実行時に検査する）
   */
  x?: unknown;
  y?: unknown;
  width?: unknown;
  height?: unknown;
  rotation?: unknown;
  fontSize?: unknown;
  align?: unknown;
  verticalAlign?: unknown;
  alignDirection?: unknown;
  alignmentEnabled?: unknown;
  fontWeight?: unknown;
  lineHeight?: unknown;
  padding?: unknown;
  gap?: unknown;
  groupPadding?: unknown;
  /** パラメータへの参照（式・表・グラフ・QR など。PRJ-3-3125）。中身は実行時に検査する */
  [field: string]: unknown;
};

export type DesignOpsPage = {
  id?: string;
  label?: string;
  objectSchemes?: DesignOpsObject[];
};

/**
 * パラメータ（core の ExampleType）。`value` はモデルへは渡さない（サンプルデータ）が、
 * object / array の子パラメータ（id・key・type）は `value` の中にしか無いので読む（PRJ-3-3125）
 */
export type DesignOpsParameter = {
  id?: string;
  key?: string;
  type?: string;
  label?: string;
  description?: unknown;
  indexable?: unknown;
  value?: unknown;
};

/**
 * オブジェクトの描画上のページ位置と、保存座標（x / y）の基準（PRJ-3-2772）。
 * reposts-api が core の agentObjectPositions で求める。古い API は返さない（無ければ省く）
 */
export type DesignOpsObjectPosition = {
  pageId?: unknown;
  id?: unknown;
  pageX?: unknown;
  pageY?: unknown;
  /** page: ページ左上から／parent: 親グループの左上から／layout: 並べ方が決める（x / y は使われない） */
  coordinateSpace?: unknown;
  parentId?: unknown;
};

export type DesignOpsStateResponse = {
  designId: string;
  version: number;
  revision: string;
  pageSize?: { widthPt: number; heightPt: number };
  pages: DesignOpsPage[];
  examples: DesignOpsParameter[];
  objectPositions?: DesignOpsObjectPosition[];
};

export type DesignOpsPngPage = { page: number; pngBase64: string };

/** usecase が返す失敗（書き込みは起きていない） */
export type DesignOpsFailure = {
  outcome:
    | 'validation_failed'
    | 'conflict'
    | 'permission_denied'
    | 'unsupported'
    | 'external_failure';
  error: { code: string; message: string; operationIndex?: number };
  currentRevision?: string;
};

export type DesignOpsPreviewResponse =
  | {
      outcome: 'success';
      proposed: boolean;
      version?: number;
      baseRevision: string;
      /** 変更されるページのうち適用前から在るもの（ID は適用後も同じ） */
      touchedPageIds?: string[];
      /** 新しく作るものの $ref 名。プレビューの ID は適用で振り直されるので返らない */
      createdRefs?: string[];
      pageCount: number;
      pages: DesignOpsPngPage[];
    }
  | DesignOpsFailure;

export type DesignOpsApplyResponse =
  | {
      outcome: 'success';
      replayed: boolean;
      revision: string;
      refs: Record<string, string>;
      touchedPageIds: string[];
    }
  | DesignOpsFailure;

/** core の操作 batch。中身は API（core の parseAgentOperationBatch）が検証する */
export type DesignOpsBatch = {
  schemaVersion: 2;
  operations: Array<Record<string, unknown>>;
};

export type DesignOpsApplyBody = {
  version: number;
  executionId: string;
  expectedRevision: string;
  batch: DesignOpsBatch;
};

/**
 * 確認用描画は 1 回 120〜180 秒かかることがある（reposts-api の DESIGN_PREVIEW_ATTEMPT_TIMEOUT_MS）。
 * Connectors Directory の handler 上限 300 秒より短くする。
 */
export const DESIGN_OPS_PREVIEW_TIMEOUT_MS = 200_000;

/** 適用は 1 トランザクションの書き込みなので既定より少し長い程度で足りる */
export const DESIGN_OPS_APPLY_TIMEOUT_MS = 60_000;

const opsUrl = (workspaceId: string, designId: string, leaf: string): string =>
  `${getMainApiBaseUrl()}/${encodeURIComponent(workspaceId)}/design/${encodeURIComponent(designId)}/agent-ops/${leaf}`;

const jsonHeaders = (headers: Record<string, string>) => ({
  ...headers,
  'app-key': getAppKey(),
  'Content-Type': 'application/json',
  Accept: 'application/json',
});

export const getDesignOpsState = async (
  workspaceId: string,
  designId: string,
): Promise<DesignOpsStateResponse> =>
  requestWithAuth((headers) =>
    fetchJson<DesignOpsStateResponse>(opsUrl(workspaceId, designId, 'state'), {
      headers: {
        ...headers,
        'app-key': getAppKey(),
        Accept: 'application/json',
      },
    }),
  );

export const previewDesignOps = async (
  workspaceId: string,
  designId: string,
  body: { batch?: DesignOpsBatch; maxPages?: number },
  options: { timeoutMs?: number } = {},
): Promise<DesignOpsPreviewResponse> =>
  requestWithAuth((headers) =>
    fetchJson<DesignOpsPreviewResponse>(
      opsUrl(workspaceId, designId, 'preview'),
      {
        method: 'POST',
        headers: jsonHeaders(headers),
        body: JSON.stringify(body),
        timeoutMs: options.timeoutMs ?? DESIGN_OPS_PREVIEW_TIMEOUT_MS,
      },
    ),
  );

export const applyDesignOps = async (
  workspaceId: string,
  designId: string,
  body: DesignOpsApplyBody,
): Promise<DesignOpsApplyResponse> =>
  requestWithAuth((headers) =>
    fetchJson<DesignOpsApplyResponse>(opsUrl(workspaceId, designId, 'apply'), {
      method: 'POST',
      headers: jsonHeaders(headers),
      body: JSON.stringify(body),
      timeoutMs: DESIGN_OPS_APPLY_TIMEOUT_MS,
    }),
  );

/** 白紙で作れる用紙サイズ（reposts-api の `BLANK_DESIGN_PAGE_SIZES` = core の `PAGE_SIZE_PX` と同じ） */
export const BLANK_DESIGN_PAGE_SIZES = [
  'A3',
  'A4',
  'A5',
  'A6',
  'B3',
  'B4',
  'B5',
  'B6',
] as const;

export type BlankDesignPageSize = (typeof BLANK_DESIGN_PAGE_SIZES)[number];

export type CreateBlankDesignBody = {
  /** 1 回のユーザー操作を表す冪等キー（UUID）。結果が分からないときは同じ値で再送する */
  requestId: string;
  label: string;
  size?: BlankDesignPageSize;
  isHorizontal?: boolean;
};

export type CreateBlankDesignResponse = {
  designId: string;
  version: number;
  /** 同じ requestId の作成が既に済んでいて、新しくは作らなかった */
  replayed: boolean;
};

/** 白紙の作成は DB の書き込みだけ（描画しない）なので、適用と同じ上限で足りる */
export const CREATE_BLANK_DESIGN_TIMEOUT_MS = 60_000;

/**
 * 白紙のデザインを 1 件作る（PRJ-3-3145。API 側は reposts-api の PRJ-3-3146
 * `POST /:workspaceId/design/agent-ops/blank`）。
 *
 * 認可は agent-ops の apply と同じ（`designs:write`・WRITE 以上・有料プラン）。同じ requestId の
 * 再送は新しく作らず同じ designId を `replayed: true` で返す。409 の `code`:
 * `DESIGN_CREATE_IN_PROGRESS`（同じ requestId で再送してよい）/ `DESIGN_CREATE_REQUEST_REUSED`
 * （別の内容で使った）/ `DESIGN_CREATE_PREVIOUS_ATTEMPT_FAILED`（前回が作りかけで失敗）/
 * `DESIGN_CREATE_RESULT_DELETED`（同じ requestId で作ったデザインが削除済み）。
 */
export const createBlankDesign = async (
  workspaceId: string,
  body: CreateBlankDesignBody,
): Promise<CreateBlankDesignResponse> =>
  requestWithAuth((headers) =>
    fetchJson<CreateBlankDesignResponse>(
      `${getMainApiBaseUrl()}/${encodeURIComponent(workspaceId)}/design/agent-ops/blank`,
      {
        method: 'POST',
        headers: jsonHeaders(headers),
        body: JSON.stringify(body),
        timeoutMs: CREATE_BLANK_DESIGN_TIMEOUT_MS,
      },
    ),
  );
