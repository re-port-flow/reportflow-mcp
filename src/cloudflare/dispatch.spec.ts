import {
  ContainerDispatchError,
  dispatchWithRetry,
  forwardToStub,
  shouldRetryAfterError,
  type ContainerStub,
  type DispatchContext,
} from './dispatch';

const startError = () =>
  new ContainerDispatchError(
    'start',
    new Error('Container did not start'),
    21000,
  );
const fetchError = () =>
  new ContainerDispatchError(
    'fetch',
    new Error('Network connection lost.'),
    3000,
  );

const makeCtx = (
  overrides: Partial<DispatchContext>,
  responses: Record<string, () => Promise<Response>>,
) => {
  const calls: string[] = [];
  const logs: { level: 'warn' | 'error'; payload: Record<string, unknown> }[] =
    [];
  const ctx: DispatchContext = {
    method: 'tools/call',
    path: '/mcp',
    httpMethod: 'POST',
    cfRay: 'ray-1',
    instanceCount: 2,
    firstName: 'instance-0',
    forward: (name) => {
      calls.push(name);
      const responder = responses[name];
      if (responder === undefined) throw new Error(`unexpected ${name}`);
      return responder();
    },
    logger: {
      warn: (payload) => logs.push({ level: 'warn', payload }),
      error: (payload) => logs.push({ level: 'error', payload }),
    },
    ...overrides,
  };
  return { ctx, calls, logs };
};

describe('shouldRetryAfterError', () => {
  it('start-failure: retries any method, including tools/call', () => {
    expect(shouldRetryAfterError(startError(), 'tools/call', 2)).toBe(true);
    expect(shouldRetryAfterError(startError(), undefined, 2)).toBe(true);
  });

  it('fetch-failure: retries idempotent methods only', () => {
    expect(shouldRetryAfterError(fetchError(), 'tools/list', 2)).toBe(true);
    expect(shouldRetryAfterError(fetchError(), 'tools/call', 2)).toBe(false);
  });

  it('unknown-error: treated as a fetch failure', () => {
    expect(shouldRetryAfterError(new Error('x'), 'tools/call', 2)).toBe(false);
    expect(shouldRetryAfterError(new Error('x'), 'initialize', 2)).toBe(true);
  });

  it('single-instance: never retries', () => {
    expect(shouldRetryAfterError(startError(), 'tools/call', 1)).toBe(false);
    expect(shouldRetryAfterError(fetchError(), 'initialize', 1)).toBe(false);
  });
});

describe('dispatchWithRetry', () => {
  it('ok: returns the first response without retry', async () => {
    const { ctx, calls, logs } = makeCtx(
      {},
      { 'instance-0': async () => new Response('ok', { status: 200 }) },
    );
    const res = await dispatchWithRetry(ctx);
    expect(res.status).toBe(200);
    expect(calls).toEqual(['instance-0']);
    expect(logs).toEqual([]);
  });

  it('start-failure tools/call: retries on the other instance', async () => {
    const { ctx, calls, logs } = makeCtx(
      {},
      {
        'instance-0': () => Promise.reject(startError()),
        'instance-1': async () => new Response('ok', { status: 200 }),
      },
    );
    const res = await dispatchWithRetry(ctx);
    expect(res.status).toBe(200);
    expect(calls).toEqual(['instance-0', 'instance-1']);
    expect(logs[0]).toEqual({
      level: 'warn',
      payload: expect.objectContaining({
        event: 'container_request_error',
        retried: true,
        method: 'POST',
        rpcMethod: 'tools/call',
        instance: 'instance-0',
        phase: 'start',
        elapsedMs: 21000,
        errorName: 'Error',
        message: 'Container did not start',
      }),
    });
    expect(logs[1]).toEqual({
      level: 'warn',
      payload: expect.objectContaining({
        event: 'container_retry',
        reason: 'exception',
        method: 'tools/call',
        instance: 'instance-1',
      }),
    });
  });

  it('fetch-failure tools/call: does not retry and rethrows the original error', async () => {
    const original = new Error('Network connection lost.');
    const { ctx, calls, logs } = makeCtx(
      {},
      {
        'instance-0': () =>
          Promise.reject(new ContainerDispatchError('fetch', original, 10)),
      },
    );
    await expect(dispatchWithRetry(ctx)).rejects.toBe(original);
    expect(calls).toEqual(['instance-0']);
    expect(logs).toEqual([
      {
        level: 'error',
        payload: expect.objectContaining({
          event: 'container_request_error',
          retried: false,
          phase: 'fetch',
        }),
      },
    ]);
  });

  it('fetch-failure initialize: retries on the other instance', async () => {
    const { ctx, calls } = makeCtx(
      { method: 'initialize', firstName: 'instance-1' },
      {
        'instance-1': () => Promise.reject(fetchError()),
        'instance-0': async () => new Response('ok', { status: 200 }),
      },
    );
    const res = await dispatchWithRetry(ctx);
    expect(res.status).toBe(200);
    expect(calls).toEqual(['instance-1', 'instance-0']);
  });

  it('both-fail: rethrows the first original error and logs the retry failure', async () => {
    const firstOriginal = new Error('first');
    const { ctx, calls, logs } = makeCtx(
      {},
      {
        'instance-0': () =>
          Promise.reject(new ContainerDispatchError('start', firstOriginal, 1)),
        'instance-1': () => Promise.reject(startError()),
      },
    );
    await expect(dispatchWithRetry(ctx)).rejects.toBe(firstOriginal);
    expect(calls).toEqual(['instance-0', 'instance-1']);
    expect(logs.map((l) => l.payload.event)).toEqual([
      'container_request_error',
      'container_retry',
      'container_retry_error',
    ]);
  });

  it('single-instance start-failure: does not retry', async () => {
    const { ctx, calls } = makeCtx(
      { instanceCount: 1 },
      { 'instance-0': () => Promise.reject(startError()) },
    );
    await expect(dispatchWithRetry(ctx)).rejects.toThrow(
      'Container did not start',
    );
    expect(calls).toEqual(['instance-0']);
  });

  it('disconnect-500 tools/list: retries on the other instance', async () => {
    const { ctx, calls } = makeCtx(
      { method: 'tools/list' },
      {
        'instance-0': async () =>
          new Response('Container suddenly disconnected, try again', {
            status: 500,
          }),
        'instance-1': async () => new Response('ok', { status: 200 }),
      },
    );
    const res = await dispatchWithRetry(ctx);
    expect(res.status).toBe(200);
    expect(calls).toEqual(['instance-0', 'instance-1']);
  });

  it('disconnect-500 tools/call: returns the 500 without retry', async () => {
    const { ctx, calls } = makeCtx(
      {},
      {
        'instance-0': async () =>
          new Response('Container suddenly disconnected, try again', {
            status: 500,
          }),
      },
    );
    const res = await dispatchWithRetry(ctx);
    expect(res.status).toBe(500);
    expect(calls).toEqual(['instance-0']);
  });

  it('disconnect-500 retry throws: keeps the original 500 response', async () => {
    const { ctx } = makeCtx(
      { method: 'tools/list' },
      {
        'instance-0': async () =>
          new Response('Error proxying request to container: x', {
            status: 500,
          }),
        'instance-1': () => Promise.reject(startError()),
      },
    );
    const res = await dispatchWithRetry(ctx);
    expect(res.status).toBe(500);
    expect(await res.text()).toContain('Error proxying request');
  });

  it('app-500 without disconnect marker: no retry', async () => {
    const { ctx, calls } = makeCtx(
      { method: 'tools/list' },
      { 'instance-0': async () => new Response('boom', { status: 500 }) },
    );
    const res = await dispatchWithRetry(ctx);
    expect(res.status).toBe(500);
    expect(calls).toEqual(['instance-0']);
  });
});

describe('forwardToStub', () => {
  const clock = () => {
    let t = 1000;
    return () => (t += 500);
  };
  const req = () => new Request('https://mcp.example/mcp', { method: 'POST' });

  it('start throws: wraps as phase start and never calls fetch', async () => {
    const fetchSpy = jest.fn();
    const stub: ContainerStub = {
      startAndWaitForPorts: () => Promise.reject(new Error('no port')),
      fetch: fetchSpy,
    };
    const error = await forwardToStub(stub, req, clock()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ContainerDispatchError);
    expect((error as ContainerDispatchError).phase).toBe('start');
    expect((error as ContainerDispatchError).elapsedMs).toBe(500);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('buildRequest throws after start: wraps as phase fetch', async () => {
    const stub: ContainerStub = {
      startAndWaitForPorts: () => Promise.resolve(),
      fetch: () => Promise.resolve(new Response('ok')),
    };
    const error = await forwardToStub(
      stub,
      () => {
        throw new Error('bad request');
      },
      clock(),
    ).catch((e: unknown) => e);
    expect((error as ContainerDispatchError).phase).toBe('fetch');
  });

  it('fetch throws: wraps as phase fetch', async () => {
    const stub: ContainerStub = {
      startAndWaitForPorts: () => Promise.resolve(),
      fetch: () => Promise.reject(new Error('Network connection lost.')),
    };
    const error = await forwardToStub(stub, req, clock()).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ContainerDispatchError);
    expect((error as ContainerDispatchError).phase).toBe('fetch');
    expect((error as ContainerDispatchError).original).toEqual(
      new Error('Network connection lost.'),
    );
  });

  it('ok: returns the response from fetch', async () => {
    const stub: ContainerStub = {
      startAndWaitForPorts: () => Promise.resolve(),
      fetch: (r) => Promise.resolve(new Response(r.method)),
    };
    const res = await forwardToStub(stub, req, clock());
    expect(await res.text()).toBe('POST');
  });
});
