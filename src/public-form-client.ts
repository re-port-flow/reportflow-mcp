import { requestWithAuth } from './auth.js';
import { getAppBaseUrl } from './app-url.js';
import { SYNC_GENERATION_TIMEOUT_MS } from './client.js';
import { getAppKey, getMainApiBaseUrl } from './gallery-client.js';
import {
  fetchBinaryWithHeaders,
  fetchHeadersOnly,
  fetchJson,
  HttpError,
} from './http.js';

/**
 * 公開フォーム（`/forms/#<token>`）を、ログイン済みのアカウントで使う API（PRJ-3-3505）。
 *
 * 呼ぶのは reposts-api の `/public/forms/account/*`。どのワークスペース・テンプレート・版で
 * 作るかは公開 URL の token だけで決まり、ここからは指定しない。token は本文で送り、URL・
 * ログ・テレメトリ・エラー文言には載せない。
 */

/** 入力項目 1 つ。`array` の value は 1 行分の項目だけを持つ（見本の値は入っていない） */
export type PublicFormField = {
  key: string;
  type: 'string' | 'number' | 'boolean' | 'date' | 'url' | 'object' | 'array';
  label?: string;
  description?: string;
  value: unknown;
};

export type PublicForm = {
  title: string;
  description: string | null;
  example: PublicFormField[];
};

export type PublicFormDownload = { url: string; expiresAt: string };

export type OwnPublicFormSubmission = {
  /** フォームが削除されていれば null */
  title: string | null;
  createdAt: string;
  download: PublicFormDownload;
};

/** 公開フォームの URL ではない（外部へは何も送っていない） */
export class InvalidPublicFormUrlError extends Error {
  constructor() {
    super(
      `公開フォームの URL ではありません。${getAppBaseUrl()}/forms/#… の形の URL を、# 以降も含めて渡してください。`,
    );
    this.name = 'InvalidPublicFormUrlError';
  }
}

/**
 * 公開 URL から token を取り出す。公式のオリジンの `/forms/#<43 文字>` だけを受ける。
 * 例外の文言に入力を含めない（token がエラー経由で出ないように）。
 */
export const parsePublicFormUrl = (raw: string): string => {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new InvalidPublicFormUrlError();
  }
  const token = /^#([A-Za-z0-9_-]{43})$/.exec(url.hash)?.[1];
  if (
    token === undefined ||
    url.origin !== getAppBaseUrl() ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/forms/' ||
    url.search !== ''
  ) {
    throw new InvalidPublicFormUrlError();
  }
  return token;
};

const endpoint = (path: 'form' | 'generate' | 'submissions'): string =>
  `${getMainApiBaseUrl()}/public/forms/account/${path}`;

const jsonPost = (
  authHeaders: Record<string, string>,
  body: Record<string, unknown>,
): RequestInit & { headers: Record<string, string> } => ({
  method: 'POST',
  headers: {
    ...authHeaders,
    'app-key': getAppKey(),
    'Content-Type': 'application/json',
  },
  body: JSON.stringify(body),
});

/**
 * 本番・STG の CDN は API の 404 を Web アプリの HTML（200）に差し替えることがある
 * （gallery-client.ts の getGalleryTemplateBySlug）。期待した形式でない 2xx は 404 として扱う。
 */
const replacedNotFound = (): HttpError =>
  new HttpError(404, 'Unexpected response body');

export const getPublicForm = async (formToken: string): Promise<PublicForm> =>
  requestWithAuth(async (headers) => {
    try {
      return await fetchJson<PublicForm>(
        endpoint('form'),
        jsonPost(headers, { formToken }),
      );
    } catch (err) {
      throw err instanceof SyntaxError ? replacedNotFound() : err;
    }
  });

const assertPdf = (headers: Headers): void => {
  if (!headers.get('Content-Type')?.startsWith('application/pdf')) {
    throw replacedNotFound();
  }
};

const downloadOf = (headers: Headers): PublicFormDownload | undefined => {
  const url = headers.get('X-Download-Url');
  const expiresAt = headers.get('X-Download-Expires-At');
  return url && expiresAt ? { url, expiresAt } : undefined;
};

/**
 * 公開フォームから PDF を 1 件生成する。`withBody` が true のときだけ PDF の本体も返す
 * （stdio でローカルに保存するため。HTTP ではリンクだけを使う）。
 */
export const generatePublicFormPdf = async (
  formToken: string,
  params: Record<string, unknown>,
  withBody: boolean,
): Promise<{ data?: ArrayBuffer; download?: PublicFormDownload }> =>
  requestWithAuth(async (authHeaders) => {
    const init = {
      ...jsonPost(authHeaders, { formToken, params }),
      timeoutMs: SYNC_GENERATION_TIMEOUT_MS,
    };
    if (!withBody) {
      const headers = await fetchHeadersOnly(endpoint('generate'), init);
      assertPdf(headers);
      return { download: downloadOf(headers) };
    }
    const { data, headers } = await fetchBinaryWithHeaders(
      endpoint('generate'),
      init,
    );
    assertPdf(headers);
    return { data, download: downloadOf(headers) };
  });

export const listOwnPublicFormPdfs = async (): Promise<
  OwnPublicFormSubmission[]
> => {
  const { submissions } = await requestWithAuth((headers) =>
    fetchJson<{ submissions: OwnPublicFormSubmission[] }>(
      endpoint('submissions'),
      { headers: { ...headers, 'app-key': getAppKey() } },
    ),
  );
  return submissions;
};
