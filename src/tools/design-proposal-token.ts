import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { getHttpAuthContext } from '../auth-context.js';
import type {
  DesignOpsBatch,
  DesignOpsPageSizeMm,
  DesignOpsPageSizePt,
} from '../design-ops-client.js';

/**
 * プレビューした変更案と、適用する変更案を結び付ける署名（PRJ-3-2679）。
 *
 * 仕様の判断 Q2「プレビュー後にユーザーが適用」を、ホストの非表示指定
 * （`_meta.ui.visibility` / `openai/visibility`）だけに任せずサーバー側でも担保する
 * （reportflow-mcp#208 のレビュー指摘。作業者の判断 2026-11-07: サーバー側で結び付ける）。
 *
 * - preview_design_changes は、API が検証・描画できた変更案について
 *   `workspaceId`・`designId`・`version`・`baseRevision`・batch のハッシュ・用紙の大きさに署名し、
 *   `proposalToken` として返す
 * - apply_design_changes は `proposalToken` を必須にし、渡された引数から署名を計算し直して
 *   一致しなければ API を呼ばない。プレビューしていない batch や、別の revision へは適用できない
 *
 * ## 鍵はリクエストのアクセストークンから導く
 *
 * 署名の鍵は、HTTP リクエストの Bearer アクセストークンから導く。アクセストークンは
 * ホストと MCP サーバーだけが持ち、モデルにもウィジェットにも渡らないので、どちらも署名を
 * 作れない。新しい秘密鍵を配布・更新する運用が要らず、複数のインスタンスでも同じ鍵になる。
 * トークンが更新された（refresh）あとは前の署名が通らなくなるが、そのときは
 * 「プレビューし直す」を案内する（書き込みは起きない側に倒れる）。
 *
 * 署名はモデルに見えても困らない（見えても、プレビューした batch 以外には使えない）。
 * ウィジェットの callTool の結果に `_meta` が含まれるかを確かめていないので、
 * structuredContent で返す。
 *
 * ## 用紙の大きさ（PRJ-3-3379）
 *
 * `baseRevision` はページとパラメータだけの値で、用紙の大きさの変更では変わらない。
 * プレビューしたときの用紙の大きさ（`basePageSize`）を署名に含め、トークンの中でも運ぶ
 * （`v2.<幅>x<高さ>.<署名>`）。apply_design_changes はそこから読んだ値を API へ渡すので、
 * プレビューの後に用紙の大きさだけが変わった場合も古い変更案を拒否できる。引数にしないのは、
 * 前の版の画面（widget のキャッシュ）がその引数を送らず、適用できなくなるため。
 * API が用紙の大きさを返さないときは、以前と同じ形（`v1.<署名>`）になる。
 */

const VERSION = 'v1';
const VERSION_WITH_PAGE_SIZE = 'v2';
const KEY_LABEL = 'reportflow-mcp:design-proposal:v1';

/** キーを並べ替えた JSON（ホストの往復でキーの順が変わっても同じハッシュにする） */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null';
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`)
    .join(',')}}`;
};

export type ProposalClaims = {
  workspaceId: string;
  designId: string;
  version: number;
  baseRevision: string;
  batch: DesignOpsBatch;
  /** 用紙サイズの変更案。変えないときは渡さない */
  pageSize?: DesignOpsPageSizeMm;
};

/** 署名するときだけ渡す。照合ではトークンの中の値を使う */
type SignedClaims = ProposalClaims & { basePageSize?: DesignOpsPageSizePt };

/** 署名の鍵。HTTP の Bearer が無い（stdio など）ときは null（署名も照合もしない＝拒否） */
const signingKey = (): Buffer | null => {
  const ctx = getHttpAuthContext();
  if (!ctx?.accessToken) return null;
  return createHash('sha256')
    .update(KEY_LABEL)
    .update('\0')
    .update(ctx.accessToken)
    .digest();
};

const sign = (key: Buffer, claims: SignedClaims): string => {
  const batchHash = createHash('sha256')
    .update(canonicalJson(claims.batch))
    .digest('base64url');
  const base = claims.basePageSize
    ? `${claims.basePageSize.widthPt}x${claims.basePageSize.heightPt}`
    : null;
  const prefix = base === null ? VERSION : `${VERSION_WITH_PAGE_SIZE}.${base}`;
  const payload = canonicalJson([
    prefix,
    claims.workspaceId,
    claims.designId,
    claims.version,
    claims.baseRevision,
    batchHash,
    ...(claims.pageSize
      ? [claims.pageSize.widthMm, claims.pageSize.heightMm]
      : []),
  ]);
  return `${prefix}.${createHmac('sha256', key).update(payload).digest('base64url')}`;
};

/** プレビューした変更案に署名する。鍵が無ければ null */
export const signProposal = (claims: SignedClaims): string | null => {
  const key = signingKey();
  return key ? sign(key, claims) : null;
};

const PAGE_SIZE_TOKEN = /^v2\.(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\./;

/**
 * トークンが運ぶ、プレビューしたときの用紙の大きさ（無ければ undefined）。
 * 値を信用してよいのは {@link verifyProposal} が通ったあとだけ
 */
export const proposalBasePageSize = (
  token: string,
): DesignOpsPageSizePt | undefined => {
  const match = PAGE_SIZE_TOKEN.exec(token);
  return match
    ? { widthPt: Number(match[1]), heightPt: Number(match[2]) }
    : undefined;
};

/** 適用する変更案が、署名したプレビューと同じか（定数時間で比べる） */
export const verifyProposal = (
  token: string,
  claims: ProposalClaims,
): boolean => {
  const key = signingKey();
  if (!key) return false;
  const basePageSize = proposalBasePageSize(token);
  const expected = Buffer.from(
    sign(key, { ...claims, ...(basePageSize ? { basePageSize } : {}) }),
  );
  const actual = Buffer.from(token);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
};
