/**
 * Worker → Container の振り分けと再試行（PRJ-3-3084）。
 * cloudflare:workers / @cloudflare/containers に依存しない。インスタンスへの送信は
 * 呼び出し側（cloudflare/index.ts）が forward として渡す。
 *
 * 再試行の規則:
 * - 起動待ち（startAndWaitForPorts）で例外 → 要求はコンテナに届いていないので、
 *   メソッドを問わず（tools/call を含む）もう 1 台へ送る。
 * - 送信（instance.fetch）で例外、またはライブラリが返す切断の 500 → 要求が届いた
 *   可能性があるので、冪等なメソッド（isRetryableMethod）だけもう 1 台へ送る。
 * - 1 台構成（staging）は再試行しない。
 */
import { truncateForLog } from './container-log';
import {
  isContainerDisconnectBody,
  isRetryableMethod,
  pickOtherInstanceName,
  type InstanceCount,
} from './retry-policy';

export type DispatchPhase = 'start' | 'fetch';

/** forwardToStub が段階（起動待ち / 送信）と経過時間を付けて投げる例外。 */
export class ContainerDispatchError extends Error {
  readonly phase: DispatchPhase;
  readonly elapsedMs: number;
  readonly original: unknown;

  constructor(phase: DispatchPhase, original: unknown, elapsedMs: number) {
    super(original instanceof Error ? original.message : String(original));
    this.name = 'ContainerDispatchError';
    this.phase = phase;
    this.elapsedMs = elapsedMs;
    this.original = original;
  }
}

/**
 * 例外の後にもう 1 台で再試行してよいか。
 * 起動待ちの失敗は要求が未送信なので全メソッドで可。送信中の失敗は冪等なメソッドだけ。
 * ContainerDispatchError 以外（段階が分からない）は送信中とみなす。
 */
export const shouldRetryAfterError = (
  error: unknown,
  method: string | undefined,
  instanceCount: InstanceCount,
): boolean => {
  if (instanceCount !== 2) return false;
  if (error instanceof ContainerDispatchError && error.phase === 'start') {
    return true;
  }
  return isRetryableMethod(method);
};

export type ForwardFn = (instanceName: string) => Promise<Response>;

/** Durable Object のスタブのうち、振り分けに使う部分だけ。 */
export type ContainerStub = {
  startAndWaitForPorts(): Promise<void>;
  fetch(request: Request): Promise<Response>;
};

/**
 * 1 台へ送る。起動待ちの例外は phase 'start'、送信の例外は phase 'fetch' に包む。
 * 'start' は「要求がコンテナに届いていない」ことを意味し、tools/call も再試行
 * される根拠になるので、instance.fetch より前の例外だけを 'start' にする。
 */
export const forwardToStub = async (
  stub: ContainerStub,
  buildRequest: () => Request,
  now: () => number = Date.now,
): Promise<Response> => {
  const startedAt = now();
  // Do not forward until the selected instance is listening. Without this, the
  // first request to a replacement can race startup and look like an outage.
  try {
    await stub.startAndWaitForPorts();
  } catch (error: unknown) {
    throw new ContainerDispatchError('start', error, now() - startedAt);
  }
  try {
    return await stub.fetch(buildRequest());
  } catch (error: unknown) {
    throw new ContainerDispatchError('fetch', error, now() - startedAt);
  }
};

export type DispatchLogger = {
  warn: (payload: Record<string, unknown>) => void;
  error: (payload: Record<string, unknown>) => void;
};

export type DispatchContext = {
  method: string | undefined;
  path: string;
  httpMethod: string;
  cfRay: string | undefined;
  instanceCount: InstanceCount;
  firstName: string;
  forward: ForwardFn;
  logger: DispatchLogger;
};

const errorFields = (error: unknown) => {
  const original =
    error instanceof ContainerDispatchError ? error.original : error;
  return {
    phase: error instanceof ContainerDispatchError ? error.phase : undefined,
    elapsedMs:
      error instanceof ContainerDispatchError ? error.elapsedMs : undefined,
    errorName: original instanceof Error ? original.name : 'UnknownError',
    message: truncateForLog(
      original instanceof Error ? original.message : String(original),
    ),
  };
};

const rethrowable = (error: unknown): unknown =>
  error instanceof ContainerDispatchError ? error.original : error;

export const dispatchWithRetry = async (
  ctx: DispatchContext,
): Promise<Response> => {
  const { method, path, instanceCount, firstName, forward, logger } = ctx;
  const secondName = pickOtherInstanceName(firstName);

  let firstResponse: Response;
  try {
    firstResponse = await forward(firstName);
  } catch (error: unknown) {
    // Keep the Worker-side log structured and secret-safe: no request headers,
    // query strings, or bodies. When a retry follows, the first failure is a
    // warning (retried: true): the user may still get a 200, so error-level
    // logs keep meaning "the request failed".
    const willRetry = shouldRetryAfterError(error, method, instanceCount);
    const payload = {
      event: 'container_request_error',
      method: ctx.httpMethod,
      rpcMethod: method,
      path,
      cfRay: ctx.cfRay,
      instance: firstName,
      retried: willRetry,
      ...errorFields(error),
    };
    if (!willRetry) {
      logger.error(payload);
      throw rethrowable(error);
    }
    logger.warn(payload);
    logger.warn({
      event: 'container_retry',
      reason: 'exception',
      method,
      path,
      instance: secondName,
    });
    try {
      return await forward(secondName);
    } catch (retryError: unknown) {
      logger.error({
        event: 'container_retry_error',
        method,
        path,
        cfRay: ctx.cfRay,
        instance: secondName,
        ...errorFields(retryError),
      });
      throw rethrowable(error);
    }
  }

  // @cloudflare/containers returns a 500 Response (does not throw) on
  // disconnect. Retry once on the other instance for idempotent methods only.
  if (
    instanceCount === 2 &&
    firstResponse.status === 500 &&
    isRetryableMethod(method) &&
    isContainerDisconnectBody(await firstResponse.clone().text())
  ) {
    logger.warn({
      event: 'container_retry',
      reason: 'disconnect_response',
      method,
      path,
      instance: secondName,
    });
    try {
      return await forward(secondName);
    } catch (retryError: unknown) {
      // Keep the original disconnect response; do not swap error bodies.
      logger.error({
        event: 'container_retry_error',
        method,
        path,
        cfRay: ctx.cfRay,
        instance: secondName,
        ...errorFields(retryError),
      });
      return firstResponse;
    }
  }

  return firstResponse;
};
