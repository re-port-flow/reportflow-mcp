import { fetchJson, fetchJsonConditional } from './http.js';
import { requestWithAuth } from './auth.js';
import { getAppKey, getMainApiBaseUrl } from './gallery-client.js';
import {
  createInvocationUpstream,
  mergeInvocationUpstream,
  runWithInvocationUpstream,
  type InvocationUpstream,
} from './telemetry/upstream.js';

/**
 * reposts-api のデザイン操作 API（`/:workspaceId/design/:id/agent-ops/*`）のクライアント
 * （PRJ-3-2678 / ChatGPT 内編集。API 側は reposts-api の PRJ-3-2680）。白紙作成だけは
 * 対象のデザインがまだ無いので `/:workspaceId/design/agent-ops/blank`（PRJ-3-3146）。画像の登録も
 * デザインを指さないので `/:workspaceId/design/agent-ops/assets`（PRJ-3-3371）。
 *
 * 一次仕様: Notion「ChatGPT内デザイン編集（MCP Apps ウィジェット）一次仕様案」
 * （判断記録 2026-11-07: ネイティブ widget・プレビュー後に適用・`designs:write`）。
 *
 * - 認証は Bearer（`requestWithAuth`）。scope は 5 本（state / preview / apply / blank / assets）とも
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

/** 用紙の大きさ（pt）。版全体（全ページ）で 1 つ */
export type DesignOpsPageSizePt = { widthPt: number; heightPt: number };

/** 用紙サイズの変更案（mm）。範囲の検証は API（core の parseSetPageSizeInput）が行う */
export type DesignOpsPageSizeMm = { widthMm: number; heightMm: number };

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
      /**
       * 適用後の帳票全体のページ数。`maxPages` で切るのは `pages`（描画した枚数）だけで、
       * この値は切らない（reports-content-service `design-preview.service.ts` の `pageCount`）
       */
      pageCount: number;
      pages: DesignOpsPngPage[];
      /** 適用前の用紙の大きさ（PRJ-3-3379。古い API は返さない） */
      basePageSize?: DesignOpsPageSizePt;
      /** 変更案の用紙の大きさ。`pageSize` を送ったときだけ返る（古い API は返さない） */
      pageSize?: DesignOpsPageSizePt;
    }
  | DesignOpsFailure;

export type DesignOpsApplyResponse =
  | {
      outcome: 'success';
      replayed: boolean;
      revision: string;
      refs: Record<string, string>;
      touchedPageIds: string[];
      /** 反映した用紙の大きさ。`pageSize` を送ったときだけ返る（古い API は返さない） */
      pageSize?: DesignOpsPageSizePt;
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
  /** `pageSize` を送るときだけ省略できる（用紙サイズだけの変更。API は空の batch を拒否する） */
  batch?: DesignOpsBatch;
  pageSize?: DesignOpsPageSizeMm;
  /** プレビューしたときの用紙の大きさ。今と違えば `page_size_mismatch` で何も書かない */
  expectedPageSize?: DesignOpsPageSizePt;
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

/**
 * 同じ利用者が同じ読み取り（state・確認用描画）を同時に何度も呼んだら、始まってから SHARE_WINDOW_MS
 * 以内の呼び出しは上流へ 1 回にまとめ、結果を共有する（PRJ-3-3211）。ChatGPT は open_design_editor を並列に呼ぶことがあり（本番で 6 秒間に
 * 14 回）、そのたびに API がテンプレート全体を読み直して詰まり、全部 30 秒のタイムアウトで失敗した。
 * 鍵には認証ヘッダーを含める（別の利用者の結果を共有しない）。終わったら消すので、
 * 完了後に始めた呼び出しは読み直す。書き込み（apply）には使わず、apply を始めたら同じテンプレートの
 * 進行中の読み取りを切り離す（適用前に始まった読み取りに、適用後の読み直しが相乗りしないように）。
 *
 * 切り離しが効くのは同じプロセスの中だけ。本番は 2 インスタンスにリクエストごとにランダムに振り分ける
 * （`pickFirstInstanceName`）ので、別のインスタンスで適用しても、このプロセスの読み取りは切り離されない。
 * そのため相乗りできるのは、始まってから SHARE_WINDOW_MS 以内の読み取りだけにする。適用前に始まった読み取りに
 * 適用後の読み直しが相乗りするのは、別のインスタンスでの適用がその読み取りの開始から SHARE_WINDOW_MS 以内に
 * 終わったときに限られる（その場合も書き込みは expectedRevision で守られ、古くなるのは表示と要約だけ）。
 * 期限は state の読み取り（負荷時 5〜6 秒）より短いので、本番の 6 秒間に 14 回の呼び出しは上流 3〜4 回になる
 * （この変更の前は state・確認用描画で 28 回だった）
 */
export const SHARE_WINDOW_MS = 2_000;

type SharedRead = {
  promise: Promise<unknown>;
  startedAt: number;
  /** 共有した上流アクセスの観測。呼び出しごとのテレメトリへ、終わったときに足す */
  observed: InvocationUpstream;
};

const inflight = new Map<string, SharedRead>();

export const sharedInflight = async <T>(
  headers: Record<string, string>,
  key: string,
  run: () => Promise<T>,
): Promise<T> => {
  const auth = headers.Authorization ?? headers.authorization ?? '';
  const full = `${auth}\n${key}`;
  let entry = inflight.get(full);
  if (!entry || Date.now() - entry.startedAt > SHARE_WINDOW_MS) {
    // 上流の記録は最初の呼び出しのスコープではなく共有用のスロットに入れ、
    // 最初の呼び出しも相乗りした呼び出しも同じように自分のスコープへ足す
    const observed = createInvocationUpstream();
    const promise: Promise<unknown> = runWithInvocationUpstream(
      observed,
      run,
    ).finally(() => {
      // apply で切り離したあと・相乗りの期限を過ぎたあとに同じ鍵で始まった読み取りは消さない
      if (inflight.get(full)?.promise === promise) inflight.delete(full);
    });
    entry = { promise, startedAt: Date.now(), observed };
    inflight.set(full, entry);
  }
  const { promise, observed } = entry;
  try {
    return (await promise) as T;
  } finally {
    mergeInvocationUpstream(observed);
  }
};

/** そのテンプレートの進行中の読み取りを、以降の相乗りの対象から外す（進行中の呼び出し自体は止めない） */
const forgetInflight = (workspaceId: string, designId: string): void => {
  const marker = `/${encodeURIComponent(workspaceId)}/design/${encodeURIComponent(designId)}/agent-ops/`;
  for (const key of [...inflight.keys()]) {
    if (key.includes(marker)) inflight.delete(key);
  }
};

/**
 * 読んだ state を ETag と一緒に覚え、次の読み取りで `If-None-Match` を送る（PRJ-3-3235）。
 * reposts-api は本文の sha256 を ETag にし、一致すれば 304 で本文を返さない。大きいデザイン
 * （本番で 4570 オブジェクト）は open_design_editor が続き（objectOffset）を読むたびに同じ全体を
 * 受け取り直していたので、変わっていなければ受け取らずに手元の本文を使う。
 *
 * - 鍵は認証ヘッダーと URL（別の利用者の本文を使わない）。ETag の無い応答は覚えない
 * - 使うかは毎回サーバーが決める（304 のときだけ手元を使う）ので、適用の後も古い本文は返らない
 * - 本文は JSON 文字列で持ち、返すたびに parse する（呼び出し側が書き換えても覚えた本文は
 *   変わらない。オブジェクトのまま持つより小さく、大きさを文字数で数えられる）
 * - 件数は STATE_CACHE_MAX_ENTRIES、合計の文字数は STATE_CACHE_MAX_CHARS まで。超えたら
 *   古く使ったものから捨てる。1 件で上限を超える本文は覚えない
 * - STATE_CACHE_TTL_MS 使われなかった項目は、次に読むときに捨てる（トークンの更新などで
 *   二度と当たらない項目も、他の読み取りで押し出されるか期限で消える）
 */
export const STATE_CACHE_MAX_ENTRIES = 16;
export const STATE_CACHE_MAX_CHARS = 32 * 1024 * 1024;
let stateCacheMaxChars = STATE_CACHE_MAX_CHARS;
export const STATE_CACHE_TTL_MS = 10 * 60 * 1000;

type StateCacheEntry = { etag: string; json: string; usedAt: number };

const stateCache = new Map<string, StateCacheEntry>();
let stateCacheChars = 0;

const dropStateCacheEntry = (key: string): void => {
  const entry = stateCache.get(key);
  if (!entry) return;
  stateCache.delete(key);
  stateCacheChars -= entry.json.length;
};

const pruneStateCache = (now: number): void => {
  for (const [key, entry] of [...stateCache]) {
    if (now - entry.usedAt >= STATE_CACHE_TTL_MS) dropStateCacheEntry(key);
  }
  while (
    stateCache.size > STATE_CACHE_MAX_ENTRIES ||
    stateCacheChars > stateCacheMaxChars
  ) {
    const oldest = stateCache.keys().next().value;
    if (oldest === undefined) break;
    dropStateCacheEntry(oldest);
  }
};

/** テスト用: 覚えた state を捨てる */
export const clearDesignOpsStateCache = (): void => {
  stateCache.clear();
  stateCacheChars = 0;
};

/** テスト用: 合計の文字数の上限を差し替える（未指定で既定に戻す） */
export const setDesignOpsStateCacheMaxCharsForTest = (
  maxChars: number = STATE_CACHE_MAX_CHARS,
): void => {
  stateCacheMaxChars = maxChars;
};

/** テスト用: 覚えている件数と合計の文字数 */
export const designOpsStateCacheStats = (): {
  entries: number;
  chars: number;
} => ({ entries: stateCache.size, chars: stateCacheChars });

const readStateWithEtag = async (
  headers: Record<string, string>,
  url: string,
): Promise<DesignOpsStateResponse> => {
  const auth = headers.Authorization ?? headers.authorization ?? '';
  const key = `${auth}\n${url}`;
  pruneStateCache(Date.now());
  const cached = stateCache.get(key);
  const result = await fetchJsonConditional<DesignOpsStateResponse>(
    url,
    {
      headers: {
        ...headers,
        'app-key': getAppKey(),
        Accept: 'application/json',
      },
    },
    cached?.etag ?? null,
  );
  if (result.notModified) {
    if (!cached) {
      // If-None-Match を送っていないのに 304 は来ない。来たら本文が無いので失敗にする
      throw new Error('state returned 304 without a cached body');
    }
    // 使った順に並べ直す（Map は挿入順）。待っている間に別の読み取りが新しい本文を覚えていたら残す
    // 待っている間に期限・上限で捨てられていても、手元の本文は 304 の応答として正しいので返す
    if (stateCache.get(key) === cached) {
      stateCache.delete(key);
      cached.usedAt = Date.now();
      stateCache.set(key, cached);
    }
    return JSON.parse(cached.json) as DesignOpsStateResponse;
  }
  dropStateCacheEntry(key);
  if (result.etag) {
    const json = JSON.stringify(result.data);
    if (json.length <= stateCacheMaxChars) {
      stateCache.set(key, { etag: result.etag, json, usedAt: Date.now() });
      stateCacheChars += json.length;
      pruneStateCache(Date.now());
    }
  }
  return result.data;
};

export const getDesignOpsState = async (
  workspaceId: string,
  designId: string,
): Promise<DesignOpsStateResponse> =>
  requestWithAuth((headers) => {
    const url = opsUrl(workspaceId, designId, 'state');
    return sharedInflight(headers, `GET ${url}`, () =>
      readStateWithEtag(headers, url),
    );
  });

export const previewDesignOps = async (
  workspaceId: string,
  designId: string,
  body: {
    batch?: DesignOpsBatch;
    pageSize?: DesignOpsPageSizeMm;
    maxPages?: number;
  },
  options: { timeoutMs?: number } = {},
): Promise<DesignOpsPreviewResponse> =>
  requestWithAuth((headers) => {
    const url = opsUrl(workspaceId, designId, 'preview');
    const payload = JSON.stringify(body);
    const timeoutMs = options.timeoutMs ?? DESIGN_OPS_PREVIEW_TIMEOUT_MS;
    // 確認用描画も読み取りなので、同じ内容・同じ上限の同時呼び出しは 1 回にまとめる
    return sharedInflight(headers, `POST ${url} ${timeoutMs} ${payload}`, () =>
      fetchJson<DesignOpsPreviewResponse>(url, {
        method: 'POST',
        headers: jsonHeaders(headers),
        body: payload,
        timeoutMs,
      }),
    );
  });

export const applyDesignOps = async (
  workspaceId: string,
  designId: string,
  body: DesignOpsApplyBody,
): Promise<DesignOpsApplyResponse> => {
  forgetInflight(workspaceId, designId);
  return requestWithAuth((headers) =>
    fetchJson<DesignOpsApplyResponse>(opsUrl(workspaceId, designId, 'apply'), {
      method: 'POST',
      headers: jsonHeaders(headers),
      body: JSON.stringify(body),
      timeoutMs: DESIGN_OPS_APPLY_TIMEOUT_MS,
    }),
  ).finally(() => forgetInflight(workspaceId, designId));
};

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
 * 認可は agent-ops の apply と同じ（`designs:write`・WRITE 以上・有効なプラン）。同じ requestId の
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

export type RegisterDesignAssetBody = {
  mimeType: 'image/png' | 'image/jpeg';
  contentBase64: string;
};

export type RegisteredDesignAsset = {
  /** batch の `page.image` / `imgId` に入れるキー */
  imageKey: string;
  mimeType: string;
  width: number;
  height: number;
  byteLength: number;
  /** この時刻までに適用されなければ消える（ISO 8601） */
  expiresAt: string;
};

/**
 * 画像を 1 枚登録する（PRJ-3-3371。API 側は reposts-api の PRJ-3-3375
 * `POST /:workspaceId/design/agent-ops/assets`）。デザインは変わらない。
 * 認可は apply と同じ。同じ利用者の同じ画像の再送は同じ `imageKey` を返す。
 */
export const registerDesignAsset = async (
  workspaceId: string,
  body: RegisterDesignAssetBody,
): Promise<RegisteredDesignAsset> =>
  requestWithAuth((headers) =>
    fetchJson<RegisteredDesignAsset>(
      `${getMainApiBaseUrl()}/${encodeURIComponent(workspaceId)}/design/agent-ops/assets`,
      {
        method: 'POST',
        headers: jsonHeaders(headers),
        body: JSON.stringify(body),
        timeoutMs: DESIGN_OPS_APPLY_TIMEOUT_MS,
      },
    ),
  );
