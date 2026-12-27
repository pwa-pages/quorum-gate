import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayRepository } from './repository';
import { createApp as createGatewayApp, type CreateAppOptions } from './app';
import { InMemoryMonitoringStore } from './monitoring-store';
import type { UpstreamEndpoint } from '@quorum-gate/shared-types';
import { BSC_PLAYGROUND_METHOD_ALLOWLIST } from '@quorum-gate/blockchain-bsc';

const monitoringWorkerPath = join(
  __dirname,
  '../../../../dist/apps/gateway/monitoring-worker.js',
);

function createApp(options: CreateAppOptions = {}) {
  return createGatewayApp(
    options.monitoringStore
      ? options
      : {
          ...options,
          monitoringWorkerPath:
            options.monitoringWorkerPath ?? monitoringWorkerPath,
        },
  );
}

type UpstreamReply = (
  request: unknown,
  headers: IncomingHttpHeaders,
  body: string,
) => { status?: number; body: string };

describe('QuorumGate gateway', () => {
  let app: ReturnType<typeof createApp>;
  let repository: GatewayRepository;
  const upstreams: Server[] = [];

  beforeEach(() => {
    repository = new GatewayRepository(':memory:');
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
        maxConcurrentUpstreamRequests: 8,
      },
    });
  });

  afterEach(async () => {
    await app.close();
    repository.close();
    for (const upstream of upstreams.splice(0)) {
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('serves health and protects management routes', async () => {
    expect((await app.inject('/api/health')).json()).toEqual({ status: 'ok' });
    expect((await app.inject('/api/listeners')).statusCode).toBe(401);
    const authorized = await app.inject({
      url: '/api/blockchains',
      headers: {
        authorization: 'Bearer test-secret-token-12345678901234567890',
      },
    });

    expect(authorized.statusCode).toBe(200);
    expect(authorized.json()).toHaveLength(1);
    expect(authorized.json()[0].id).toBe('bsc');
  });

  it('supports an injected memory store and clears it without changing configuration', async () => {
    const url = await startUpstream((value) => ({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: (value as { id: number }).id,
        result: '0x38',
      }),
    }));
    await saveListener(activeListener('preserved', [endpoint('a', url)]));
    const monitoringStore = new InMemoryMonitoringStore();

    await app.close();
    app = createApp({
      repository,
      monitoringStore,
      config: {
        logLevel: 'silent',
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    const historicalMonitoring = await app.inject({
      url: '/api/listeners/preserved/monitoring',
      headers: managementHeaders,
    });
    expect(historicalMonitoring.json().history).toHaveLength(0);
    expect(
      (
        await app.inject({
          url: '/api/listeners/preserved/health',
          headers: managementHeaders,
        })
      ).json(),
    ).toEqual([]);

    expect((await rpc('preserved')).json().result).toBe('0x38');
    const testResult = await app.inject({
      method: 'POST',
      url: '/api/listeners/preserved/endpoints/a/test',
      headers: managementHeaders,
      payload: {},
    });
    expect(testResult.json().success).toBe(true);
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/rpc/preserved',
          headers: { 'content-type': 'application/json' },
          payload: '{',
        })
      ).json().error.code,
    ).toBe(-32700);

    const monitoring = await app.inject({
      url: '/api/listeners/preserved/monitoring',
      headers: managementHeaders,
    });
    expect(monitoring.json().history).toHaveLength(2);
    expect(monitoring.json().history[0].outcome).toBe('failed');
    expect(monitoring.json().statistics).toMatchObject({
      successfulVerifications: 1,
      failedVerifications: 1,
    });
    expect(monitoring.json().droppedMonitoringEvents).toBe(0);
    expect(
      (
        await app.inject({
          url: '/api/listeners/preserved/health',
          headers: managementHeaders,
        })
      ).json(),
    ).toMatchObject([
      { endpointId: 'a', lastError: null, lastLatencyMs: expect.any(Number) },
    ]);
    const performance = await app.inject({
      url: '/api/listeners/preserved/performance',
      headers: managementHeaders,
    });
    expect(performance.json().overview.requestDuration.count).toBe(2);
    const clear = await app.inject({
      method: 'DELETE',
      url: '/api/monitoring',
      headers: managementHeaders,
    });
    expect(clear.statusCode).toBe(200);
    expect(clear.json().deleted).toBeGreaterThan(0);
    expect(
      (
        await app.inject({
          url: '/api/listeners/preserved/monitoring',
          headers: managementHeaders,
        })
      ).json().history,
    ).toEqual([]);
    expect(repository.listListeners()).toHaveLength(1);
  });

  it('does not register playground routes outside developer mode', async () => {
    expect(
      (await app.inject('/api/developer/playground/status')).statusCode,
    ).toBe(401);
    expect(BSC_PLAYGROUND_METHOD_ALLOWLIST.has('eth_sendRawTransaction')).toBe(
      false,
    );
  });

  it('registers authenticated playground status in developer mode', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });

    expect(
      (await app.inject('/api/developer/playground/status')).statusCode,
    ).toBe(401);
    const authorized = await app.inject({
      url: '/api/developer/playground/status',
      headers: {
        authorization: 'Bearer test-secret-token-12345678901234567890',
      },
    });
    expect(authorized.statusCode).toBe(200);
    expect(authorized.json().developerMode).toBe(true);
    expect(authorized.json().gatewayVersion).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('uses disabled endpoints for playground discovery and execution only', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });

    let disabledEndpointCalls = 0;
    let enabledEndpointCalls = 0;
    const createProvider = (onCall: () => void) =>
      startUpstream((value) => {
        onCall();
        const request = value as { id: string; method: string };
        let result: unknown = '0x38';
        if (request.method === 'eth_blockNumber') {
          result = '0x64';
        } else if (
          request.method === 'eth_getBlockByNumber' ||
          request.method === 'eth_getBlockByHash'
        ) {
          result = { hash: `0x${'aa'.repeat(32)}`, transactions: [] };
        } else if (request.method === 'eth_getLogs') {
          result = [];
        }

        return {
          body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
        };
      });
    const enabledUrl = await createProvider(() => {
      enabledEndpointCalls++;
    });
    const disabledUrl = await createProvider(() => {
      disabledEndpointCalls++;
    });
    await saveListener({
      ...activeListener('disabled-playground', [
        endpoint('enabled', enabledUrl),
        { ...endpoint('disabled', disabledUrl), enabled: false },
      ]),
      quorum: 1,
    });

    const discovery = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/discover',
      headers: managementHeaders,
      payload: {
        listenerId: 'disabled-playground',
        providerIds: ['disabled'],
        referenceHeight: 100,
      },
    });
    expect(discovery.statusCode).toBe(200);
    expect(disabledEndpointCalls).toBeGreaterThan(0);
    expect(enabledEndpointCalls).toBe(0);

    const execution = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'disabled-playground',
        providerIds: ['disabled'],
        testCases: [
          {
            id: 'chain-id',
            request: {
              jsonrpc: '2.0',
              id: 'chain-id',
              method: 'eth_chainId',
              params: [],
            },
          },
        ],
      },
    });
    expect(execution.statusCode).toBe(200);
    expect(execution.json().results[0].providerOutcomes).toEqual([
      expect.objectContaining({ providerId: 'disabled', status: 'success' }),
    ]);
    expect(enabledEndpointCalls).toBe(0);

    const disabledCallsBeforeProduction = disabledEndpointCalls;
    const production = await app.inject({
      method: 'POST',
      url: '/rpc/disabled-playground',
      payload: {
        jsonrpc: '2.0',
        id: 'production',
        method: 'eth_chainId',
        params: [],
      },
    });
    expect(production.statusCode).toBe(200);
    expect(enabledEndpointCalls).toBeGreaterThan(0);
    expect(disabledEndpointCalls).toBe(disabledCallsBeforeProduction);
  });

  it('discovers separate recent logs and compares exploratory methods without enabling them in production', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });

    const historicalHash = `0x${'aa'.repeat(32)}`;
    const recentHash = `0x${'bb'.repeat(32)}`;
    const address = `0x${'cc'.repeat(20)}`;
    const topic = `0x${'dd'.repeat(32)}`;
    let height = 1000;
    const provider = (gasPrice: string) =>
      startUpstream((value) => {
        const request = value as {
          id: string;
          method: string;
          params: unknown[];
        };
        let result: unknown;
        if (request.method === 'eth_blockNumber') {
          result = `0x${height.toString(16)}`;
        } else if (
          request.method === 'eth_getBlockByNumber' ||
          request.method === 'eth_getBlockByHash'
        ) {
          if (
            request.method === 'eth_getBlockByNumber' &&
            request.params[0] === '0xf4628'
          ) {
            if (gasPrice === '0x2') {
              return {
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: request.id,
                  error: { code: -32000, message: 'Block unavailable' },
                }),
              };
            }

            return {
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: request.id,
                result: null,
              }),
            };
          }
          const isHistorical =
            request.method === 'eth_getBlockByHash' ||
            request.params[0] === '0x2bc';
          result = {
            hash: isHistorical ? historicalHash : recentHash,
            transactions: request.params[1]
              ? [
                  {
                    hash: `0x${'ee'.repeat(32)}`,
                    from: address,
                    to: address,
                    transactionIndex: '0x0',
                  },
                ]
              : [],
          };
        } else if (request.method === 'eth_getLogs') {
          const filter = request.params[0] as { topics?: string[] };
          result = filter.topics
            ? []
            : [{ blockHash: recentHash, address, topics: [topic] }];
        } else {
          result = gasPrice;
        }

        return {
          body: JSON.stringify({ jsonrpc: '2.0', id: request.id, result }),
        };
      });
    const providerA = await provider('0x1');
    const providerB = await provider('0x2');
    await saveListener(
      activeListener('beta-playground', [
        endpoint('a', providerA),
        endpoint('b', providerB),
      ]),
    );

    const discover = () =>
      app.inject({
        method: 'POST',
        url: '/api/developer/playground/discover',
        headers: managementHeaders,
        payload: {
          listenerId: 'beta-playground',
          providerIds: ['a', 'b'],
          referenceHeight: 700,
        },
      });
    const first = await discover();
    expect(first.statusCode).toBe(200);
    expect(first.json().discovery).toEqual(
      expect.objectContaining({
        referenceHeight: 700,
        currentHeight: 1000,
        blockHash: historicalHash,
        recentHeight: 990,
        recentBlockHash: recentHash,
        recentLogAddress: address,
        recentLogTopic: topic,
      }),
    );
    const future = first
      .json()
      .testCases.find(
        (item: { id: string }) => item.id === 'nonexistent-block-number',
      );
    expect(future.request.params).toEqual(['0xf4628', false]);
    height = 1005;
    for (let attempt = 0; attempt < 2; attempt++) {
      const execution = await app.inject({
        method: 'POST',
        url: '/api/developer/playground/execute',
        headers: managementHeaders,
        payload: {
          listenerId: 'beta-playground',
          providerIds: ['a', 'b'],
          testCases: [{ id: future.id, request: future.request }],
        },
      });
      expect(execution.json().results[0].request.params).toEqual([
        '0xf4628',
        false,
      ]);
      expect(execution.json().results[0].providerOutcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ providerId: 'a', status: 'null-result' }),
          expect.objectContaining({
            providerId: 'b',
            status: 'json-rpc-error',
          }),
        ]),
      );
    }
    const refreshed = await discover();
    expect(refreshed.json().discovery).toEqual(
      expect.objectContaining({
        referenceHeight: 700,
        currentHeight: 1005,
        blockHash: historicalHash,
        recentHeight: 995,
      }),
    );
    expect(
      refreshed
        .json()
        .testCases.find(
          (item: { id: string }) => item.id === 'nonexistent-block-number',
        ).request.params,
    ).toEqual(['0xf462d', false]);

    const rpcRequest = {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_gasPrice',
      params: [],
    };
    const production = await app.inject({
      method: 'POST',
      url: '/rpc/beta-playground',
      payload: rpcRequest,
    });
    expect(production.json().error.code).toBe(-32601);
    const comparison = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'beta-playground',
        providerIds: ['a', 'b'],
        testCases: [{ id: 'gas-price', request: rpcRequest }],
      },
    });
    expect(comparison.statusCode).toBe(200);
    expect(comparison.json().results[0]).toEqual(
      expect.objectContaining({
        status: 'json-differences',
        successfulResponseCount: 2,
        comparedResponseCount: 2,
      }),
    );
  });

  it('compares successful playground responses and returns one outcome per selected provider', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
        maxConcurrentUpstreamRequests: 8,
      },
    });

    const providerA = await startUpstream((request) => ({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: (request as { id: string | number }).id,
        result: '0x38',
      }),
    }));
    const providerB = await startUpstream((request) => ({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: (request as { id: string | number }).id,
        result: '0x39',
      }),
    }));

    await saveListener(
      activeListener('playground', [
        endpoint('a', providerA),
        endpoint('b', providerB),
      ]),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'playground',
        providerIds: ['a', 'b'],
        timeoutMs: 1000,
        testCases: [
          {
            id: 'chain-id',
            request: {
              jsonrpc: '2.0',
              id: 'test',
              method: 'eth_chainId',
              params: [],
            },
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const result = response.json().results[0];
    expect(result.providerOutcomes).toHaveLength(2);
    expect(result.status).toBe('json-differences');
    expect(result.successfulResponseCount).toBe(2);
    expect(result.failedProviderCount).toBe(0);
    expect(result.rawDifferences.differences).toEqual([
      expect.objectContaining({ path: '$["result"]' }),
    ]);
  });

  it('reports completed playground cases while the batch is still running', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    let started = 0;
    let secondStarted: () => void = () => undefined;
    const secondRequest = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const url = await startUpstream(
      (request) => ({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: (request as { id: string }).id,
          result: '0x38',
        }),
      }),
      100,
      (event) => {
        if (event === 'start' && ++started === 2) {
          secondStarted();
        }
      },
    );
    await saveListener(activeListener('progress', [endpoint('a', url)]));
    const pending = app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'progress',
        providerIds: ['a'],
        executionId: 'progress-test',
        testCases: ['first', 'second'].map((id) => ({
          id,
          request: { jsonrpc: '2.0', id, method: 'eth_chainId', params: [] },
        })),
      },
    });
    await secondRequest;
    const progress = await app.inject({
      url: '/api/developer/playground/execute/progress-test/progress?after=0',
      headers: managementHeaders,
    });
    expect(progress.statusCode).toBe(200);
    expect(progress.headers['cache-control']).toBe('no-store');
    expect(progress.json()).toMatchObject({
      nextOffset: 1,
      results: [{ testCaseId: 'first', status: 'insufficient-responses' }],
    });
    const after = await app.inject({
      url: '/api/developer/playground/execute/progress-test/progress?after=1',
      headers: managementHeaders,
    });
    expect(after.json()).toEqual({ nextOffset: 1, results: [] });
    const invalidOffset = await app.inject({
      url: '/api/developer/playground/execute/progress-test/progress?after=-1',
      headers: managementHeaders,
    });
    expect(invalidOffset.statusCode).toBe(400);
    const unauthorized = await app.inject({
      url: '/api/developer/playground/execute/progress-test/progress',
    });
    expect(unauthorized.statusCode).toBe(401);
    const final = await pending;
    expect(final.json().results).toHaveLength(2);
    const expired = await app.inject({
      url: '/api/developer/playground/execute/progress-test/progress',
      headers: managementHeaders,
    });
    expect(expired.statusCode).toBe(404);
  });

    it('isolates production-test RPC monitoring and optionally returns production upstream timings', async () => {
      await app.close();
      app = createApp({
        repository,
        config: {
          logLevel: 'silent',
          developerMode: true,
          managementApi: {
            bearerToken: 'test-secret-token-12345678901234567890',
            allowPrivateUpstreams: true,
          },
        },
      });
      const url = await startUpstream((value) => ({
        body: JSON.stringify({ jsonrpc: '2.0', id: (value as { id: string }).id, result: '0x38' }),
      }));
      await saveListener(activeListener('benchmark', [endpoint('a', url)]));
      const payload = {
        listenerId: 'benchmark',
        includeUpstreamTimings: true,
        testCases: [{ id: 'one', request: { jsonrpc: '2.0', id: 'one', method: 'eth_chainId', params: [] } }],
      };
      const response = await app.inject({
        method: 'POST', url: '/api/developer/playground/test-production',
        headers: managementHeaders, payload,
      });
      expect(response.json().results[0]).toMatchObject({
        status: 'accepted',
        upstreamTimings: [{ status: 'valid', contacted: true, durationMs: expect.any(Number) }],
      });
      expect((await app.inject({ url: '/api/listeners/benchmark/monitoring', headers: managementHeaders })).json().history).toHaveLength(0);
      expect((await app.inject({ url: '/api/listeners/benchmark/health', headers: managementHeaders })).json()).toEqual([]);
      const metrics = (await app.inject({ url: '/api/metrics', headers: managementHeaders })).json();
      expect(metrics.rpcHttpRequests.count).toBe(0);
      expect(metrics.upstream).toMatchObject({
        utilization: 0,
        queueWaitCount: 0,
        queueCancelled: 0,
        queueRejected: 0,
      });
      const [noTimings] = await Promise.all([
        app.inject({
          method: 'POST', url: '/api/developer/playground/test-production',
          headers: managementHeaders, payload: { ...payload, includeUpstreamTimings: false },
        }),
        rpc('benchmark'),
      ]);
      expect(noTimings.json().results[0].upstreamTimings).toBeUndefined();
      expect((await app.inject({ url: '/api/listeners/benchmark/monitoring', headers: managementHeaders })).json().history).toHaveLength(1);
      expect((await app.inject({ url: '/api/metrics', headers: managementHeaders })).json().rpcHttpRequests.count).toBe(1);
    });

    it('propagates production-test cancellation to an in-flight upstream', async () => {
      await app.close();
      app = createApp({
        repository,
        config: {
          logLevel: 'silent',
          developerMode: true,
          managementApi: {
            bearerToken: 'test-secret-token-12345678901234567890',
            allowPrivateUpstreams: true,
          },
        },
      });
      let started: () => void = () => undefined;
      const upstreamStarted = new Promise<void>((resolve) => { started = resolve; });
      let closed: () => void = () => undefined;
      const upstreamClosed = new Promise<void>((resolve) => { closed = resolve; });
      const url = await startUpstream(
        () => ({ body: '{"jsonrpc":"2.0","id":1,"result":"0x38"}' }),
        1000,
        (event) => {
          if (event === 'start') { started(); }
          if (event === 'close') { closed(); }
        },
      );
      await saveListener(activeListener('benchmark-cancel', [endpoint('a', url)]));
      const pending = app.inject({
        method: 'POST', url: '/api/developer/playground/test-production',
        headers: managementHeaders,
        payload: {
          listenerId: 'benchmark-cancel', executionId: 'cancel-me', includeUpstreamTimings: true,
          testCases: [{ id: 'one', request: { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] } }],
        },
      });
      await upstreamStarted;
      const cancel = await app.inject({
        method: 'POST', url: '/api/developer/playground/test-production/cancel-me/cancel',
        headers: managementHeaders, payload: {},
      });
      expect(cancel.json()).toEqual({ cancelled: true });
      const result = await pending;
      expect(result.json().results[0].status).toBe('cancelled');
      await expect(Promise.race([
        upstreamClosed.then(() => 'closed'),
        new Promise((resolve) => setTimeout(() => resolve('not cancelled'), 500)),
      ])).resolves.toBe('closed');
      expect((await app.inject({ url: '/api/listeners/benchmark-cancel/monitoring', headers: managementHeaders })).json().history).toHaveLength(0);
    });
  it('cancels the upstream when the production-test HTTP client disconnects', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    let started: () => void = () => undefined;
    let closed: () => void = () => undefined;
    const upstreamStarted = new Promise<void>((resolve) => { started = resolve; });
    const upstreamClosed = new Promise<void>((resolve) => { closed = resolve; });
    const url = await startUpstream(
      () => ({ body: '{"jsonrpc":"2.0","id":1,"result":"0x38"}' }),
      1000,
      (event) => {
        if (event === 'start') { started(); }
        if (event === 'close') { closed(); }
      },
    );
    await saveListener(activeListener('benchmark-disconnect', [endpoint('a', url)]));
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const pending = fetch(`${address}/api/developer/playground/test-production`, {
      method: 'POST',
      headers: managementHeaders,
      body: JSON.stringify({
        listenerId: 'benchmark-disconnect',
        executionId: 'disconnect',
        testCases: [{ id: 'one', request: { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] } }],
      }),
      signal: controller.signal,
    });
    const cancelled = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await upstreamStarted;
    controller.abort();
    await cancelled;
    await expect(Promise.race([
      upstreamClosed.then(() => 'closed'),
      new Promise((resolve) => setTimeout(() => resolve('not cancelled'), 500)),
    ])).resolves.toBe('closed');
  });

  it('returns cancelled upstream outcomes after an early production consensus', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    const reply = () => ({ body: '{"jsonrpc":"2.0","id":1,"result":"0x38"}' });
    const urls = await Promise.all([
      startUpstream(reply), startUpstream(reply), startUpstream(reply, 1000),
    ]);
    await saveListener({
      ...activeListener('benchmark-early', urls.map((url, index) => endpoint(String(index), url))),
      quorum: 2,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/test-production',
      headers: managementHeaders,
      payload: {
        listenerId: 'benchmark-early',
        includeUpstreamTimings: true,
        testCases: [{ id: 'one', request: { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] } }],
      },
    });
    const result = response.json().results[0];
    expect(result.status).toBe('accepted');
    expect(result.consensusStrategy).toEqual(expect.any(String));
    expect(result.upstreamTimings.map((timing: { status: string }) => timing.status))
      .toEqual(['valid', 'valid', 'cancelled']);
    expect((await app.inject({ url: '/api/listeners/benchmark-early/monitoring', headers: managementHeaders })).json().history).toHaveLength(0);
  });

  it('reports completed production test cases while the batch is still running', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    let started = 0;
    let secondStarted: () => void = () => undefined;
    const secondRequest = new Promise<void>((resolve) => {
      secondStarted = resolve;
    });
    const url = await startUpstream(
      (request) => ({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: (request as { id: string }).id,
          result: '0x38',
        }),
      }),
      500,
      (event) => {
        if (event === 'start' && ++started === 2) {
          secondStarted();
        }
      },
    );
    await saveListener(activeListener('production-progress', [endpoint('a', url)]));
    const pending = app.inject({
      method: 'POST',
      url: '/api/developer/playground/test-production',
      headers: managementHeaders,
      payload: {
        listenerId: 'production-progress',
        executionId: 'production-progress-test',
        testCases: ['first', 'second'].map((id) => ({
          id,
          request: { jsonrpc: '2.0', id, method: 'eth_chainId', params: [] },
        })),
      },
    });
    await secondRequest;
    const progressUrl =
      '/api/developer/playground/test-production/production-progress-test/progress';
    const progress = await app.inject({ url: `${progressUrl}?after=0`, headers: managementHeaders });
    expect(progress.statusCode).toBe(200);
    expect(progress.headers['cache-control']).toBe('no-store');
    expect(progress.json()).toMatchObject({
      nextOffset: 1,
      results: [{ testCaseId: 'first', status: 'accepted' }],
    });
    const after = await app.inject({ url: `${progressUrl}?after=1`, headers: managementHeaders });
    expect(after.json()).toEqual({ nextOffset: 1, results: [] });
    const invalid = await app.inject({ url: `${progressUrl}?after=-1`, headers: managementHeaders });
    expect(invalid.statusCode).toBe(400);
    expect((await app.inject({ url: progressUrl })).statusCode).toBe(401);
    const final = await pending;
    expect(final.json().results).toHaveLength(2);
    expect((await app.inject({ url: progressUrl, headers: managementHeaders })).statusCode).toBe(404);
  });

  it('evaluates production consensus for every quorum without cancelling providers or recording monitoring', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });

    const calls: string[] = [];
    const urls = await Promise.all(
      ['a', 'b', 'c'].map((id, index) =>
        startUpstream(
          (request) => {
            const rpc = request as { id: string; method: string };
            calls.push(`${id}:${rpc.method}`);
            if (rpc.method === 'eth_getCode' && id === 'c') {
              return { body: 'invalid JSON' };
            }
            let value: object = { result: index === 2 ? '0x39' : '0x38' };
            if (rpc.method === 'eth_blockNumber') {
              value = { result: ['0x12', '0x11', '0x10'][index] };
            } else if (rpc.method === 'eth_syncing') {
              value = { error: { code: -32000, message: 'Unavailable' } };
            }

            return {
              body: JSON.stringify({ jsonrpc: '2.0', id: rpc.id, ...value }),
            };
          },
          index === 2 ? 40 : 0,
        ),
      ),
    );
    await saveListener(
      activeListener(
        'consensus-playground',
        urls.map((url, index) => endpoint(['a', 'b', 'c'][index], url)),
      ),
    );
    const methods = [
      'eth_chainId',
      'eth_blockNumber',
      'eth_syncing',
      'eth_gasPrice',
      'eth_getCode',
    ];
    const response = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'consensus-playground',
        providerIds: ['a', 'b', 'c'],
        testCases: methods.map((method) => ({
          id: method,
          request: { jsonrpc: '2.0', id: method, method, params: [] },
        })),
      },
    });

    expect(response.statusCode).toBe(200);
    const [strict, heights, errors, unsupported, invalid] =
      response.json().results;
    expect(calls).toHaveLength(15);
    expect(strict.status).toBe('json-differences');
    expect(strict.normalizedDifferences.differences).not.toHaveLength(0);
    expect(strict.consensusEvaluations).toMatchObject({
      status: 'evaluated',
      strategy: 'strict-equality',
      decisions: [
        {
          quorum: 2,
          state: 'accepted',
          endpointId: 'a',
          supportingEndpoints: ['a', 'b'],
        },
        { quorum: 3, state: 'rejected', reason: 'Quorum cannot be reached' },
      ],
    });
    expect(heights.consensusEvaluations).toMatchObject({
      strategy: 'bsc-block-height',
      decisions: [
        {
          quorum: 2,
          state: 'accepted',
          endpointId: 'b',
          supportingEndpoints: ['a', 'b'],
        },
        {
          quorum: 3,
          state: 'accepted',
          endpointId: 'c',
          supportingEndpoints: ['a', 'b', 'c'],
        },
      ],
    });
    expect(heights.normalizedDifferences.differences).not.toHaveLength(0);
    expect(errors.successfulResponseCount).toBe(0);
    expect(errors.consensusEvaluations.decisions[0]).toMatchObject({
      state: 'accepted',
      supportingEndpoints: ['a', 'b', 'c'],
    });
    expect(unsupported.consensusEvaluations.status).toBe('not-implemented');
    expect(invalid.consensusEvaluations.decisions).toMatchObject([
      { quorum: 2, state: 'accepted', validResponses: 2 },
      { quorum: 3, state: 'rejected', validResponses: 2 },
    ]);
    const monitoring = await app.inject({
      url: '/api/listeners/consensus-playground/monitoring',
      headers: managementHeaders,
    });
    expect(monitoring.json().history).toHaveLength(0);
  });

  it('counts successful null results, preserves HTTP errors, continues after invalid requests and isolates monitoring', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
        maxConcurrentUpstreamRequests: 8,
      },
    });

    const calls = new Map<string, number>();
    const upstream = (id: string, result: unknown, status = 200) =>
      startUpstream((request) => {
        calls.set(id, (calls.get(id) ?? 0) + 1);
        return {
          status,
          body: JSON.stringify(
            status === 200
              ? {
                  jsonrpc: '2.0',
                  id: (request as { id: string | number }).id,
                  result,
                }
              : { error: 'upstream unavailable' },
          ),
        };
      });

    const [nullProvider, providerB, providerC, failingProvider] =
      await Promise.all([
        upstream('null-result', null),
        upstream('b', '0x38'),
        upstream('c', '0x39'),
        upstream('http-400', undefined, 400),
      ]);
    await saveListener({
      ...activeListener('playground-accounting', [
        endpoint('a', nullProvider),
        endpoint('b', providerB),
        endpoint('c', providerC),
        endpoint('http-400', failingProvider),
      ]),
      quorum: 3,
    });

    const response = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'playground-accounting',
        providerIds: ['a', 'b', 'c', 'http-400'],
        timeoutMs: 1000,
        testCases: [
          {
            id: 'chain-id',
            request: {
              jsonrpc: '2.0',
              id: 'test',
              method: 'eth_chainId',
              params: [],
            },
          },
          {
            id: 'unsupported',
            request: {
              jsonrpc: '2.0',
              id: 'unsupported',
              method: 'eth_sendRawTransaction',
              params: [],
            },
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const [comparison, invalid] = response.json().results;
    expect(comparison.selectedProviderCount).toBe(4);
    expect(comparison.providerOutcomes).toHaveLength(4);
    expect(comparison.successfulResponseCount).toBe(3);
    expect(comparison.failedProviderCount).toBe(1);
    expect(
      comparison.providerOutcomes.map(
        (item: { status: string }) => item.status,
      ),
    ).toContain('null-result');
    expect(comparison.providerOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'http-400',
          status: 'http-error',
          httpStatus: 400,
          contacted: true,
        }),
      ]),
    );
    expect(invalid.status).toBe('unsupported-rpc-method');
    expect(invalid.providerOutcomes).toHaveLength(4);
    expect(
      invalid.providerOutcomes.every(
        (item: { contacted: boolean }) => !item.contacted,
      ),
    ).toBe(true);
    expect([...calls.values()].every((count) => count === 1)).toBe(true);

    const monitoring = await app.inject({
      url: '/api/listeners/playground-accounting/monitoring',
      headers: managementHeaders,
    });
    expect(monitoring.json().history).toHaveLength(0);
    expect(monitoring.json().statistics.successfulVerifications).toBe(0);
  });

  it('excludes JSON-RPC errors and HTTP 429 responses from comparison', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    const jsonRpcError = await startUpstream((request) => ({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: (request as { id: string | number }).id,
        error: { code: -32000, message: 'unavailable' },
      }),
    }));
    const rateLimited = await startUpstream(() => ({
      status: 429,
      body: '{"error":"rate limited"}',
    }));
    await saveListener(
      activeListener('playground-failures', [
        endpoint('json-rpc-error', jsonRpcError),
        endpoint('rate-limited', rateLimited),
      ]),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'playground-failures',
        providerIds: ['json-rpc-error', 'rate-limited'],
        testCases: [
          {
            id: 'chain-id',
            request: {
              jsonrpc: '2.0',
              id: 'test',
              method: 'eth_chainId',
              params: [],
            },
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const result = response.json().results[0];
    expect(result.status).toBe('no-successful-responses');
    expect(result.successfulResponseCount).toBe(0);
    expect(result.failedProviderCount).toBe(2);
    expect(result.providerOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          status: 'json-rpc-error',
          contacted: true,
        }),
        expect.objectContaining({
          status: 'rate-limited',
          httpStatus: 429,
          contacted: true,
        }),
      ]),
    );
    expect(result.rawDifferences.differences).toEqual([]);
  });

  it('distinguishes raw differences resolved by production normalization', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    const block = (size: string) => ({
      number: '0x1b4',
      hash: '0xblockhash',
      parentHash: '0xparenthash',
      stateRoot: '0xstateroot',
      timestamp: '0x5f5e100',
      transactions: ['0xtx1'],
      size,
    });
    const [providerA, providerB] = await Promise.all([
      startUpstream((request) => ({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: (request as { id: string | number }).id,
          result: block('0x1'),
        }),
      })),
      startUpstream((request) => ({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: (request as { id: string | number }).id,
          result: block('0x30450'),
        }),
      })),
    ]);
    await saveListener(
      activeListener('playground-normalization', [
        endpoint('a', providerA),
        endpoint('b', providerB),
      ]),
    );

    const response = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'playground-normalization',
        providerIds: ['a', 'b'],
        testCases: [
          {
            id: 'block',
            request: {
              jsonrpc: '2.0',
              id: 'test',
              method: 'eth_getBlockByNumber',
              params: ['0x1b4', false],
            },
          },
        ],
      },
    });

    expect(response.statusCode).toBe(200);
    const result = response.json().results[0];
    expect(result.status).toBe('identical-after-normalization');
    expect(result.rawDifferences.differences).toEqual([
      expect.objectContaining({ path: '$["result"]["size"]' }),
    ]);
    expect(result.normalizedDifferences.differences).toEqual([]);
    expect(result.resolvedDifferences).toEqual([
      expect.objectContaining({ path: '$["result"]["size"]' }),
    ]);
  });

  it('reports authenticated event loop and completed RPC HTTP metrics', async () => {
    expect((await app.inject('/api/metrics')).statusCode).toBe(401);
    await app.inject({ method: 'POST', url: '/rpc/missing', payload: '{}' });
    const response = await app.inject({
      url: '/api/metrics',
      headers: {
        authorization: 'Bearer test-secret-token-12345678901234567890',
      },
    });
    expect(response.statusCode).toBe(200);
    const metrics = response.json();
    expect(metrics.rpcHttpRequests.count).toBe(1);
    expect(metrics.rpcHttpRequests.averageDurationMs).toBeGreaterThanOrEqual(0);
    expect(metrics.rpcHttpRequests.maxDurationMs).toBeGreaterThanOrEqual(0);
    expect(metrics.eventLoop.utilization).toBeGreaterThanOrEqual(0);
    expect(metrics.eventLoop.utilization).toBeLessThanOrEqual(1);
    expect(metrics.monitoring.dropped).toBe(0);
  });

  it('keeps API and RPC 404s distinct from production dashboard fallbacks', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-dashboard-'));
    const staticRepository = new GatewayRepository(':memory:');
    writeFileSync(join(directory, 'index.html'), '<h1>QuorumGate</h1>');
    writeFileSync(join(directory, 'app.js'), 'console.log("app");');
    const staticApp = createApp({
      dashboardPath: directory,
      repository: staticRepository,
      config: {
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: false,
        },
      },
    });
    try {
      expect((await staticApp.inject('/')).statusCode).toBe(200);
      expect(
        (
          await staticApp.inject({
            url: '/settings',
            headers: { accept: 'text/html' },
          })
        ).statusCode,
      ).toBe(200);
      expect((await staticApp.inject('/app.js')).statusCode).toBe(200);
      expect(
        (
          await staticApp.inject({
            url: '/rpc/missing',
            headers: { accept: 'text/html' },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await staticApp.inject({
            url: '/api/missing',
            headers: {
              accept: 'text/html',
              authorization: 'Bearer test-secret-token-12345678901234567890',
            },
          })
        ).statusCode,
      ).toBe(404);
    } finally {
      await staticApp.close();
      staticRepository.close();
      rmSync(directory, { recursive: true });
    }
  });

  it('rejects duplicate endpoint URLs and invalid active quorum configurations', async () => {
    const duplicate = await createListener({
      id: 'invalid',
      slug: 'invalid',
      enabled: false,
      quorum: 1,
      endpoints: [
        endpoint('a', 'http://localhost:9000/rpc'),
        endpoint('b', 'http://localhost:9000/rpc'),
      ],
    });
    expect(duplicate.statusCode).toBe(400);

    const invalidMajority = await createListener({
      id: 'invalid-majority',
      slug: 'invalid-majority',
      enabled: true,
      quorum: 1,
      endpoints: [
        endpoint('a', 'http://localhost:9001/rpc'),
        endpoint('b', 'http://localhost:9002/rpc'),
      ],
    });
    expect(invalidMajority.statusCode).toBe(400);
  });

  it('allows incomplete disabled listeners and rejects unsupported blockchains', async () => {
    const incomplete = await createListener({
      id: 'draft',
      slug: 'draft',
      enabled: false,
      quorum: 1,
      endpoints: [],
    });
    expect(incomplete.statusCode).toBe(200);

    const unsupported = await createListener({
      id: 'other-chain',
      slug: 'other-chain',
      blockchain: 'ethereum',
      enabled: false,
      quorum: 1,
      endpoints: [],
    });
    expect(unsupported.statusCode).toBe(400);
  });

  it('converts saved EVM/BSC listener records to the single blockchain field', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/listeners',
      headers: managementHeaders,
      payload: {
        id: 'legacy-bsc',
        slug: 'legacy-bsc',
        name: 'Legacy BSC',
        nodeType: 'evm',
        network: 'bsc',
        enabled: false,
        quorum: 1,
        timeoutMs: 10000,
        endpoints: [],
      },
    });

    expect(response.statusCode).toBe(200);
    const saved = repository.listListeners()[0];
    expect(saved).toMatchObject({ id: 'legacy-bsc', blockchain: 'bsc' });
    expect(saved).not.toHaveProperty('nodeType');
    expect(saved).not.toHaveProperty('network');
  });

  it('preserves original response bytes and requires a matching quorum', async () => {
    const primaryBody =
      '{ "jsonrpc" : "2.0", "id": 11, "result": {"b":2,"a":1} }\n';
    const primary = await startUpstream(() => ({ body: primaryBody }));
    const validator = await startUpstream(() => ({
      body: '{"result":{"a":1,"b":2},"id":11,"jsonrpc":"2.0"}',
    }));
    const disagreement = await startUpstream(() => ({
      body: '{"jsonrpc":"2.0","id":11,"result":{"a":1,"b":3}}',
    }));
    await saveListener(
      activeListener('strict', [
        endpoint('p', primary),
        endpoint('v1', validator),
        endpoint('v2', disagreement),
      ]),
    );

    const success = await rpc('strict');
    expect(success.statusCode).toBe(200);
    expect(success.body).toBe(primaryBody);

    await saveListener(
      activeListener('strict', [
        endpoint('p', primary),
        endpoint('v1', disagreement),
      ]),
    );
    const failure = await rpc('strict');
    expect(failure.json().error.code).toBe(-32001);
    expect(failure.json().error.data.agreeing).toBe(1);
  });

  it('handles individual and mixed batch requests over HTTP', async () => {
    const url = await startUpstream((value) => {
      const request = value as { id: string | number | null };
      return {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: '0x38',
        }),
      };
    });
    await saveListener({
      ...activeListener('batch', [endpoint('a', url)]),
      diagnosticResponses: true,
    });
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const post = (body: string) =>
      fetch(`${address}/rpc/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    const single = await post(
      '{"jsonrpc":"2.0","method":"eth_chainId","id":"one"}',
    );
    expect(await single.json()).toEqual({
      jsonrpc: '2.0',
      id: 'one',
      result: '0x38',
    });
    const one = await post('[{"jsonrpc":"2.0","method":"eth_chainId","id":0}]');
    expect(await one.json()).toEqual([
      { jsonrpc: '2.0', id: 0, result: '0x38' },
    ]);
    const mixed = await post(
      JSON.stringify([
        { jsonrpc: '2.0', method: 'eth_chainId', id: 'ok' },
        { jsonrpc: '2.0', method: 'not_allowed', id: 42 },
        { jsonrpc: '2.0', method: 'eth_syncing', params: [1], id: null },
        42,
        { jsonrpc: '2.0', method: 'eth_chainId' },
      ]),
    );
    const responses = (await mixed.json()) as Array<{
      id: unknown;
      error?: { code: number };
    }>;
    expect(responses.map((response) => response.id)).toEqual([
      'ok',
      42,
      null,
      null,
    ]);
    expect(responses.slice(1).map((response) => response.error?.code)).toEqual([
      -32601, -32602, -32600,
    ]);
    const monitoring = await app.inject({
      url: '/api/listeners/batch/monitoring',
      headers: managementHeaders,
    });
    expect(monitoring.json().statistics).toMatchObject({
      successfulVerifications: 4,
      rejectedRequests: 0,
      failedVerifications: 3,
    });
  });

  it('rejects malformed JSON, empty batches and invalid entries without suppressing valid entries', async () => {
    const url = await startUpstream((value) => ({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: (value as { id: number }).id,
        result: '0x38',
      }),
    }));
    await saveListener(activeListener('invalid-batch', [endpoint('a', url)]));
    const post = (payload: string) =>
      app.inject({
        method: 'POST',
        url: '/rpc/invalid-batch',
        headers: { 'content-type': 'application/json' },
        payload,
      });
    expect((await post('{')).json().error.code).toBe(-32700);
    expect((await post('[]')).json().error.code).toBe(-32600);
    const result = (
      await post(
        '[{"jsonrpc":"2.0","method":"eth_chainId","id":9007199254740992},{"jsonrpc":"2.0","method":"eth_chainId","id":7}]',
      )
    ).json();
    expect(result[0].error.code).toBe(-32600);
    expect(result[1].id).toBe(7);
    expect(
      (await post('[{"jsonrpc":"2.0","method":"eth_chainId"}]')).statusCode,
    ).toBe(204);
  });

  it('does not record successful requests or body-limit rejections', async () => {
    const url = await startUpstream((value) => ({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: (value as { id: number }).id,
        result: '0x38',
      }),
    }));
    await saveListener({
      ...activeListener('protected-history', [endpoint('a', url)]),
      diagnosticResponses: true,
    });
    await app.inject({
      method: 'POST',
      url: '/rpc/protected-history',
      headers: { 'content-type': 'application/json' },
      payload: {
        jsonrpc: '2.0',
        method: 'eth_chainId',
        id: 1,
        params: [{ authorization: 'sensitive' }],
      },
    });

    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        maxRequestBytes: 64,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    const rejected = await app.inject({
      method: 'POST',
      url: '/rpc/protected-history',
      headers: { 'content-type': 'application/json' },
      payload: JSON.stringify({
        jsonrpc: '2.0',
        method: 'eth_chainId',
        id: 2,
        params: ['x'.repeat(100)],
      }),
    });
    expect(rejected.statusCode).toBe(413);
  });
  it('limits batch size and shares upstream concurrency across entries', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        maxBatchSize: 4,
        maxConcurrentUpstreamRequests: 2,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    let active = 0;
    let maximum = 0;
    const url = await startUpstream(
      (value) => ({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: (value as { id: number }).id,
          result: '0x38',
        }),
      }),
      30,
      (event) => {
        active += event === 'start' ? 1 : -1;
        maximum = Math.max(maximum, active);
      },
    );
    await saveListener(activeListener('limited-batch', [endpoint('a', url)]));
    const post = (count: number) =>
      app.inject({
        method: 'POST',
        url: '/rpc/limited-batch',
        headers: { 'content-type': 'application/json' },
        payload: Array.from({ length: count }, (_, id) => ({
          jsonrpc: '2.0',
          method: 'eth_chainId',
          id,
        })),
      });
    expect((await post(5)).json().error.code).toBe(-32600);
    const responses = (await post(4)).json();
    expect(responses.map((response: { id: number }) => response.id)).toEqual([
      0, 1, 2, 3,
    ]);
    expect(maximum).toBeLessThanOrEqual(2);
    expect(maximum).toBeGreaterThan(1);
  });

  it('verifies batch consensus decisions independently', async () => {
    const makeReply = (result: string) => (value: unknown) => {
      const request = value as { id: number; method: string };
      return {
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: request.id,
          result: request.method === 'eth_chainId' ? '0x38' : result,
        }),
      };
    };
    const first = await startUpstream(makeReply('0x1'));
    const second = await startUpstream(makeReply('0x2'));
    await saveListener({
      ...activeListener('batch-quorum', [
        endpoint('a', first),
        endpoint('b', second),
      ]),
      diagnosticResponses: true,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/rpc/batch-quorum',
      headers: { 'content-type': 'application/json' },
      payload: [
        { jsonrpc: '2.0', method: 'eth_chainId', id: 1 },
        { jsonrpc: '2.0', method: 'eth_blockNumber', id: 2 },
      ],
    });
    expect(response.json()[0].result).toBe('0x38');
    expect(response.json()[1]).toMatchObject({ id: 2, result: '0x1' });
  });

  it('reaches quorum on BSC blocks despite provider `size` discrepancies, for both tx-hash and full-tx modes', async () => {
    const block = (overrides: Record<string, unknown> = {}) => ({
      number: '0x1b4',
      hash: '0xblockhash',
      parentHash: '0xparenthash',
      stateRoot: '0xstateroot',
      timestamp: '0x5f5e100',
      transactions: ['0xtx1', '0xtx2'],
      ...overrides,
    });
    const makeReply = (size: string) => () => ({
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        result: block({ size }),
      }),
    });
    // Regression fixtures: observed discrepancies ranged from a single byte
    // to hundreds of thousands of bytes for the same historical block.
    const sizes = ['0x1', '0x2', '0x30450'];
    const urls = await Promise.all(
      sizes.map((size) => startUpstream(makeReply(size))),
    );
    await saveListener({
      ...activeListener(
        'block-size',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
      diagnosticResponses: true,
    });
    for (const [method, params] of [
      ['eth_getBlockByNumber', ['0x1b4', true]],
      ['eth_getBlockByNumber', ['0x1b4', false]],
      ['eth_getBlockByHash', ['0xblockhash', true]],
    ] as const) {
      const result = await app.inject({
        method: 'POST',
        url: '/rpc/block-size',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ jsonrpc: '2.0', method, params, id: 11 }),
      });
      expect(result.json().result.hash).toBe('0xblockhash');
    }
  });

  it('still rejects BSC block quorum when properties other than `size` disagree', async () => {
    const urls = await Promise.all(
      ['0xhashone', '0xhashone', '0xhashtwo'].map((hash) =>
        startUpstream(() => ({
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 11,
            result: { number: '0x1b4', hash, size: '0x1', transactions: [] },
          }),
        })),
      ),
    );
    await saveListener({
      ...activeListener(
        'block-disagree',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
    });
    const result = await app.inject({
      method: 'POST',
      url: '/rpc/block-disagree',
      headers: { 'content-type': 'application/json' },
      payload:
        '{"jsonrpc":"2.0","method":"eth_getBlockByNumber","params":["0x1b4",true],"id":11}',
    });
    expect(result.json().error).toBeDefined();
    expect(result.json().error.data.agreeing).toBe(2);
  });

  it('waits for BSC height votes and returns the original selected response', async () => {
    const values = [
      '0x844e7ed',
      '0x844e7ed',
      '0x844e7ec',
      '0x844e7ec',
      '0x844e7eb',
    ];
    const bodies = values.map(
      (value) => `{ "jsonrpc": "2.0", "id": 11, "result": "${value}" }\n`,
    );
    const urls = await Promise.all(
      bodies.map((body, index) =>
        startUpstream(() => ({ body }), index === 4 ? 120 : 0),
      ),
    );
    await saveListener({
      ...activeListener(
        'height',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
      diagnosticResponses: true,
    });
    const started = Date.now();
    const result = await app.inject({
      method: 'POST',
      url: '/rpc/height',
      headers: { 'content-type': 'application/json' },
      payload: '{"jsonrpc":"2.0","method":"eth_blockNumber","id":11}',
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(result.body).toBe(bodies[2]);
  });

  it('uses completed height votes at the deadline and excludes errors and malformed results', async () => {
    const replies = [
      '{"jsonrpc":"2.0","id":11,"result":"0x10"}',
      '{"jsonrpc":"2.0","id":11,"result":"0xf"}',
      '{"jsonrpc":"2.0","id":11,"result":"0x9"}',
      '{"jsonrpc":"2.0","id":11,"error":{"code":-1,"message":"bad"}}',
      '{"jsonrpc":"2.0","id":11,"result":"0x01"}',
    ];
    const urls = await Promise.all(
      replies.map((body, index) =>
        startUpstream(() => ({ body }), index === 4 ? 500 : 0),
      ),
    );
    await saveListener({
      ...activeListener(
        'height-deadline',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
      timeoutMs: 180,
    });
    const result = await app.inject({
      method: 'POST',
      url: '/rpc/height-deadline',
      headers: { 'content-type': 'application/json' },
      payload: '{"jsonrpc":"2.0","method":"eth_blockNumber","id":11}',
    });
    expect(result.body).toBe(replies[2]);
  });

  it('does not reduce height quorum for failed, invalid, or JSON-RPC error responses', async () => {
    const replies = [
      { body: '{"jsonrpc":"2.0","id":11,"result":"0x10"}' },
      { body: '{"jsonrpc":"2.0","id":11,"result":"0xf"}' },
      { body: '{"jsonrpc":"2.0","id":11,"result":"0x01"}' },
      { body: '{"jsonrpc":"2.0","id":11,"error":{"code":-1,"message":"bad"}}' },
      { status: 503, body: 'unavailable' },
    ];
    const urls = await Promise.all(
      replies.map((reply, index) =>
        startUpstream(() => reply, index < 2 ? 0 : 50),
      ),
    );
    await saveListener({
      ...activeListener(
        'height-invalid',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
    });
    const result = await app.inject({
      method: 'POST',
      url: '/rpc/height-invalid',
      headers: { 'content-type': 'application/json' },
      payload: '{"jsonrpc":"2.0","method":"eth_blockNumber","id":11}',
    });
    expect(result.json().error.code).toBe(-32001);
  });

  it('enforces one deadline for queued batch entries', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        maxConcurrentUpstreamRequests: 1,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    let dispatched = 0;
    const url = await startUpstream(
      (value) => ({
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: (value as { id: number }).id,
          result: '0x38',
        }),
      }),
      350,
      (event) => {
        if (event === 'start') {
          dispatched++;
        }
      },
    );
    await saveListener({
      ...activeListener('batch-deadline', [endpoint('a', url)]),
      timeoutMs: 120,
    });
    const started = Date.now();
    const response = await app.inject({
      method: 'POST',
      url: '/rpc/batch-deadline',
      headers: { 'content-type': 'application/json' },
      payload: Array.from({ length: 4 }, (_, id) => ({
        jsonrpc: '2.0',
        method: 'eth_chainId',
        id,
      })),
    });
    expect(response.json()).toHaveLength(4);
    expect(
      response
        .json()
        .every(
          (item: { error: { code: number } }) => item.error.code === -32001,
        ),
    ).toBe(true);
    expect(Date.now() - started).toBeLessThan(600);
    expect(dispatched).toBe(1);
  });
  it('excludes unavailable providers and malformed response IDs', async () => {
    const badPrimary = await startUpstream(() => ({
      status: 500,
      body: 'unavailable',
    }));
    const validator = await startUpstream(() => ({
      body: '{"jsonrpc":"2.0","id":17,"result":"0x38"}',
    }));
    await saveListener(
      activeListener('primary-down', [
        endpoint('p', badPrimary),
        endpoint('v', validator),
      ]),
    );
    const response = await rpc('primary-down');
    expect(response.json().error.code).toBe(-32001);
    expect(response.json().error.data.agreeing).toBe(0);
  });

  it('counts equal endpoints into multiple groups and selects stable original bytes regardless of arrival order', async () => {
    const bodyA = '{ "result": {"b":2,"a":1}, "id":11, "jsonrpc":"2.0" }\n';
    const bodies = [
      bodyA,
      '{"jsonrpc":"2.0","id":11,"result":{"a":1,"b":2}}',
      '{"id":11,"result":{"b":2,"a":1},"jsonrpc":"2.0"}',
      '{"jsonrpc":"2.0","id":11,"result":{"a":1,"b":3}}',
      '{"id":11,"jsonrpc":"2.0","result":{"b":3,"a":1}}',
    ];
    const urls = await Promise.all(
      bodies.map((body, index) =>
        startUpstream(() => ({ body }), index === 0 ? 80 : 0),
      ),
    );
    const endpoints = urls.map((url, index) =>
      endpoint(String.fromCharCode(97 + index), url),
    );
    await saveListener({ ...activeListener('majority', endpoints), quorum: 3 });
    expect((await rpc('majority')).body).toBe(bodyA);
    const monitoring = await app.inject({
      url: '/api/listeners/majority/monitoring',
      headers: managementHeaders,
    });
    expect(monitoring.json().history).toHaveLength(1);
    expect(monitoring.json().history[0]).toMatchObject({
      outcome: 'success',
      details: {
        groups: [
          { endpointIds: ['a', 'b', 'c'], count: 3 },
          { endpointIds: ['d', 'e'], count: 2 },
        ],
      },
    });
    await saveListener({ ...activeListener('majority', endpoints), quorum: 4 });
    expect((await rpc('majority')).json().error.data.groups).toEqual([2, 2]);
    const four = await startUpstream(() => ({ body: bodies[1] }));
    await saveListener({
      ...activeListener('majority', [
        ...endpoints.slice(0, 3),
        endpoint('d', four),
        endpoints[4],
      ]),
      quorum: 4,
    });
    expect((await rpc('majority')).body).toBe(bodyA);
  });

  it('waits for lower-ID potential winners after quorum before selecting the original', async () => {
    const firstBody = '{ "id":11, "result":"same", "jsonrpc":"2.0" }\n';
    const otherBody = '{"jsonrpc":"2.0","id":11,"result":"same"}';
    const urls = await Promise.all(
      [0, 1, 2, 3, 4].map((index) => {
        let delayMs = 0;

        if (index === 0) {
          delayMs = 80;
        } else if (index === 4) {
          delayMs = 800;
        }

        return startUpstream(
          () => ({ body: index === 0 ? firstBody : otherBody }),
          delayMs,
        );
      }),
    );
    await saveListener({
      ...activeListener(
        'ordered',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
    });
    const start = Date.now();
    expect((await rpc('ordered')).body).toBe(firstBody);
    expect(Date.now() - start).toBeGreaterThanOrEqual(60);
  });

  it('rejects duplicate keys in requests and upstream responses', async () => {
    let calls = 0;
    const url = await startUpstream(() => {
      calls++;
      return { body: '{"jsonrpc":"2.0","id":11,"result":"a","result":"b"}' };
    });
    await saveListener(
      activeListener('strict-duplicates', [endpoint('a', url)]),
    );
    const invoke = (payload: string) =>
      app.inject({
        method: 'POST',
        url: '/rpc/strict-duplicates',
        headers: { 'content-type': 'application/json' },
        payload,
      });
    expect(
      (
        await invoke(
          '{"jsonrpc":"2.0","id":11,"method":"eth_chainId","method":"eth_chainId"}',
        )
      ).json().error.code,
    ).toBe(-32700);
    expect(
      (
        await invoke(
          '[{"jsonrpc":"2.0","id":11,"method":"eth_chainId","method":"eth_chainId"}]',
        )
      ).json()[0].error.code,
    ).toBe(-32600);
    expect(calls).toBe(0);
    expect((await invoke(rpcRequest())).json().error.code).toBe(-32001);
    expect(calls).toBe(1);
  });

  it('keeps the configured threshold with malformed, unavailable and timed-out responses', async () => {
    const good = await Promise.all(
      [0, 1].map(() =>
        startUpstream(() => ({
          body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}',
        })),
      ),
    );
    const malformed = await startUpstream(() => ({
      body: '{"jsonrpc":"2.0","id":11,"result":9007199254740991.1}',
    }));
    const unavailable = await startUpstream(() => ({
      status: 503,
      body: 'unavailable',
    }));
    const timeout = await startUpstream(
      () => ({ body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}' }),
      300,
    );
    await saveListener({
      ...activeListener(
        'failures',
        [good[0], good[1], malformed, unavailable, timeout].map((url, index) =>
          endpoint(String(index), url),
        ),
      ),
      quorum: 3,
      timeoutMs: 100,
    });
    const failure = await rpc('failures');
    expect(failure.json().error.data).toMatchObject({
      required: 3,
      agreeing: 2,
    });
  });

  it('rejects invalid migrated active configurations at runtime while allowing correction', async () => {
    const legacy = {
      ...activeListener('legacy', [
        endpoint('a', 'http://localhost:9001'),
        endpoint('b', 'http://localhost:9002'),
      ]),
      blockchain: 'bsc' as const,
      quorum: 1,
    };
    repository.saveListeners([legacy]);
    const migratedApp = createApp({
      repository,
      config: {
        logLevel: 'silent',
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    try {
      const list = await migratedApp.inject({
        url: '/api/listeners',
        headers: managementHeaders,
      });
      expect(list.json()[0]).toMatchObject({
        enabled: true,
        quorum: 1,
        quorumValid: false,
      });
      const result = await migratedApp.inject({
        method: 'POST',
        url: '/rpc/legacy',
        headers: { 'content-type': 'application/json' },
        payload: rpcRequest(),
      });
      expect(result.json().error).toMatchObject({
        code: -32001,
        message: 'Invalid quorum configuration',
      });
      const fixed = await migratedApp.inject({
        method: 'PUT',
        url: '/api/listeners/legacy',
        headers: managementHeaders,
        payload: { ...legacy, quorum: 2 },
      });
      expect(fixed.statusCode).toBe(200);
      expect(fixed.json()[0].quorumValid).toBe(true);
    } finally {
      await migratedApp.close();
    }
  });

  it('imports legacy roles explicitly, preserves matching credentials and rejects invalid imports', async () => {
    const old = {
      ...activeListener('imported', [endpoint('a', 'https://a.example')]),
      endpoints: [
        {
          ...endpoint('a', 'https://a.example'),
          authentication: { type: 'bearer', token: 'secret' },
        },
      ],
    };
    await saveListener(old);
    const legacy = {
      ...old,
      endpoints: [
        {
          ...endpoint('a', 'https://a.example'),
          role: 'primary',
          authenticationConfigured: true,
        },
      ],
    };
    const imported = await app.inject({
      method: 'POST',
      url: '/api/listeners/import',
      headers: managementHeaders,
      payload: { version: 1, listeners: [legacy] },
    });
    expect(imported.statusCode).toBe(200);
    expect(repository.listListeners()[0].endpoints[0]).toMatchObject({
      authentication: { type: 'bearer', token: 'secret' },
    });
    expect(repository.listListeners()[0].endpoints[0]).not.toHaveProperty(
      'role',
    );
    const invalid = {
      ...legacy,
      quorum: 1,
      endpoints: [
        legacy.endpoints[0],
        { ...endpoint('b', 'https://b.example'), role: 'validator' },
      ],
    };
    const rejected = await app.inject({
      method: 'POST',
      url: '/api/listeners/import',
      headers: managementHeaders,
      payload: { version: 1, listeners: [invalid] },
    });
    expect(rejected.statusCode).toBe(400);
    expect(rejected.json().error).toContain('strict majority');
    const missing = await app.inject({
      method: 'POST',
      url: '/api/listeners/import',
      headers: managementHeaders,
      payload: {
        version: 1,
        listeners: [{ ...legacy, id: 'new', slug: 'new' }],
      },
    });
    expect(missing.statusCode).toBe(400);
    expect(missing.json().error).toContain('Credentials');
  });

  it('limits concurrent upstreams, forwards identical request bytes, and cancels unnecessary work after quorum', async () => {
    let active = 0;
    let maximum = 0;
    const seen: string[] = [];
    const started: number[] = [];
    const urls = await Promise.all(
      [0, 1, 2, 3, 4].map((index) =>
        startUpstream(
          (_request, _headers, body) => {
            started.push(index);
            seen.push(body);
            return { body: '{"jsonrpc":"2.0","id":11,"result":"ok"}' };
          },
          index < 3 ? 25 : 800,
          (event) => {
            active += event === 'start' ? 1 : -1;
            maximum = Math.max(maximum, active);
          },
        ),
      ),
    );
    await saveListener({
      ...activeListener(
        'bounded',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
    });
    const limited = limitedApp(2);
    try {
      const requestBody =
        '{ "method":"eth_chainId", "jsonrpc":"2.0", "id":11 }';
      const start = Date.now();
      const response = await limited.inject({
        method: 'POST',
        url: '/rpc/bounded',
        headers: { 'content-type': 'application/json' },
        payload: requestBody,
      });
      expect(response.json().result).toBe('ok');
      expect(Date.now() - start).toBeLessThan(600);
      expect(maximum).toBeLessThanOrEqual(2);
      expect(started).toContain(2);
      expect(started).not.toContain(4);
      expect(seen.every((body) => body === requestBody)).toBe(true);
      expect(
        (
          await limited.inject({
            method: 'POST',
            url: '/rpc/bounded',
            headers: { 'content-type': 'application/json' },
            payload: requestBody,
          })
        ).json().result,
      ).toBe('ok');
    } finally {
      await limited.close();
    }
  });

  it('uses one deadline for queued and active endpoints and fails early when quorum becomes impossible', async () => {
    const slow = await Promise.all(
      [0, 1, 2, 3, 4].map(() =>
        startUpstream(
          () => ({ body: '{"jsonrpc":"2.0","id":11,"result":"ok"}' }),
          70,
        ),
      ),
    );
    await saveListener({
      ...activeListener(
        'deadline',
        slow.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 3,
      timeoutMs: 120,
    });
    const calls: number[] = [];
    const conflict = await Promise.all(
      [0, 1, 2, 3, 4].map((index) =>
        startUpstream(
          () => {
            calls.push(index);
            return { body: `{"jsonrpc":"2.0","id":11,"result":"${index}"}` };
          },
          index < 3 ? 10 : 800,
        ),
      ),
    );
    await saveListener({
      ...activeListener(
        'impossible',
        conflict.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 4,
    });
    const limited = limitedApp(1);
    try {
      const start = Date.now();
      const result = await limited.inject({
        method: 'POST',
        url: '/rpc/deadline',
        headers: { 'content-type': 'application/json' },
        payload: rpcRequest(),
      });
      expect(result.json().error.code).toBe(-32001);
      expect(result.json().error.data.required).toBe(3);
      expect(Date.now() - start).toBeLessThan(350);
      const failureStart = Date.now();
      expect(
        (
          await limited.inject({
            method: 'POST',
            url: '/rpc/impossible',
            headers: { 'content-type': 'application/json' },
            payload: rpcRequest(),
          })
        ).json().error.code,
      ).toBe(-32001);
      expect(Date.now() - failureStart).toBeLessThan(600);
      expect(calls).toEqual([0, 1, 2]);
    } finally {
      await limited.close();
    }
  });

  it('schedules concurrent verification requests fairly under the global limit', async () => {
    const calls: number[] = [];
    const urls = await Promise.all(
      [0, 1, 2, 3, 4].map(() =>
        startUpstream((request) => {
          const id = (request as { id: number }).id;
          calls.push(id);
          return { body: JSON.stringify({ jsonrpc: '2.0', id, result: 'ok' }) };
        }, 40),
      ),
    );
    await saveListener({
      ...activeListener(
        'fair',
        urls.map((url, index) => endpoint(String(index), url)),
      ),
      quorum: 5,
    });
    const limited = limitedApp(2);
    const invoke = (id: number) =>
      limited.inject({
        method: 'POST',
        url: '/rpc/fair',
        headers: { 'content-type': 'application/json' },
        payload: JSON.stringify({ jsonrpc: '2.0', method: 'eth_chainId', id }),
      });
    try {
      const first = invoke(1);
      await new Promise((resolve) => setTimeout(resolve, 10));
      const second = invoke(2);
      const [one, two] = await Promise.all([first, second]);
      expect(one.json().result).toBe('ok');
      expect(two.json().result).toBe('ok');
      expect(calls.slice(0, 4)).toContain(2);
      expect(calls.filter((id) => id === 1)).toHaveLength(5);
      expect(calls.filter((id) => id === 2)).toHaveLength(5);
      const metrics = (
        await limited.inject({
          url: '/api/metrics',
          headers: managementHeaders,
        })
      ).json().upstream;
      expect(metrics).toMatchObject({
        active: 0,
        queued: 0,
        limit: 2,
        queueLimit: 8,
        queueRejected: 0,
      });
      expect(metrics.queueWaitCount).toBeGreaterThan(0);
      expect(metrics.queueWaitAverageMs).toBeGreaterThan(0);
      expect(metrics.queueWaitMaxMs).toBeGreaterThanOrEqual(
        metrics.queueWaitAverageMs,
      );
      expect(metrics.utilization).toBeGreaterThan(0);
      expect(metrics.utilization).toBeLessThanOrEqual(1);
    } finally {
      await limited.close();
    }
  });

  it('does not count timed-out providers toward quorum', async () => {
    const primary = await startUpstream(
      () => ({ body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}' }),
      250,
    );
    const validator = await startUpstream(
      () => ({ body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}' }),
      250,
    );
    await saveListener({
      ...activeListener('timeouts', [
        endpoint('p', primary),
        endpoint('v', validator),
      ]),
      timeoutMs: 100,
    });
    const response = await rpc('timeouts');
    expect(response.json().error.code).toBe(-32001);
  });

  it('rejects unsupported methods without contacting any upstream', async () => {
    let calls = 0;
    const server = await startUpstream(() => {
      calls++;
      return { body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}' };
    });
    await saveListener(activeListener('readonly', [endpoint('p', server)]));
    const response = await app.inject({
      method: 'POST',
      url: '/rpc/readonly',
      headers: { 'content-type': 'application/json' },
      payload:
        '{"jsonrpc":"2.0","method":"eth_sendRawTransaction","params":["0xdead"],"id":1}',
    });
    expect(response.json().error.code).toBe(-32601);
    expect(response.json().id).toBe(1);
    expect(calls).toBe(0);
  });

  it('keeps listener configurations independent and rejects disabled slugs', async () => {
    const one = await startUpstream(() => ({
      body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}',
    }));
    const two = await startUpstream(() => ({
      body: '{"jsonrpc":"2.0","id":11,"result":"0x61"}',
    }));
    await saveListener(activeListener('one', [endpoint('p1', one)]));
    await saveListener(activeListener('two', [endpoint('p2', two)]));
    const first = await app.inject({
      method: 'POST',
      url: '/rpc/one',
      headers: { 'content-type': 'application/json' },
      payload: rpcRequest(),
    });
    const second = await app.inject({
      method: 'POST',
      url: '/rpc/two',
      headers: { 'content-type': 'application/json' },
      payload: rpcRequest(),
    });
    expect(first.json().result).toBe('0x38');
    expect(second.json().result).toBe('0x61');
    await saveListener({ ...activeListener('disabled', []), enabled: false });
    expect((await rpc('disabled')).json().error.code).toBe(-32004);
  });

  it('uses an immutable listener snapshot for in-flight RPC calls', async () => {
    let oldValidatorCalls = 0;
    const primary = await startUpstream(
      () => ({ body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}' }),
      75,
    );
    const oldValidator = await startUpstream(() => {
      oldValidatorCalls++;
      return { body: '{"jsonrpc":"2.0","id":11,"result":"0x38"}' };
    }, 75);
    const newValidator = await startUpstream(() => ({
      body: '{"jsonrpc":"2.0","id":11,"result":"0x99"}',
    }));
    await saveListener(
      activeListener('snapshot', [
        endpoint('p', primary),
        endpoint('v', oldValidator),
      ]),
    );

    const request = rpc('snapshot');
    await new Promise((resolve) => setTimeout(resolve, 10));
    await saveListener(
      activeListener('snapshot', [
        endpoint('p', primary),
        endpoint('v', newValidator),
      ]),
    );
    expect((await request).json().result).toBe('0x38');
    expect(oldValidatorCalls).toBe(1);
  });

  it('does not expose endpoint credentials in listener API responses or exports', async () => {
    let receivedAuthorization: string | undefined;
    const upstream = await startUpstream((_request, headers) => {
      receivedAuthorization = headers.authorization;
      return { body: '{"jsonrpc":"2.0","id":1,"result":"client"}' };
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/listeners',
      headers: managementHeaders,
      payload: {
        ...activeListener('secret-listener', [
          {
            ...endpoint('p', upstream),
            authentication: { type: 'bearer', token: 'upstream-secret' },
          } as UpstreamEndpoint,
        ]),
        enabled: false,
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain('upstream-secret');
    const redacted = response.json()[0];
    expect(redacted.endpoints[0].authenticationConfigured).toBe(true);
    const update = await app.inject({
      method: 'PUT',
      url: '/api/listeners/secret-listener',
      headers: managementHeaders,
      payload: { ...redacted, name: 'Updated name' },
    });
    expect(update.statusCode).toBe(200);
    const testResult = await app.inject({
      method: 'POST',
      url: '/api/listeners/secret-listener/endpoints/p/test',
      headers: managementHeaders,
      payload: {},
    });
    expect(testResult.json().success).toBe(true);
    expect(receivedAuthorization).toBe('Bearer upstream-secret');
    const exported = await app.inject({
      url: '/api/listeners/export',
      headers: managementHeaders,
    });
    expect(exported.body).not.toContain('upstream-secret');
    expect(exported.body).toContain('"authenticationConfigured":true');
  });

  it('edits the complete unredacted listener configuration atomically with stale-write protection', async () => {
    const authenticatedEndpoint = {
      ...endpoint('a', 'https://a.example'),
      authentication: { type: 'basic', username: 'name', password: 'pass' },
    };
    await saveListener(activeListener('config', [authenticatedEndpoint]));
    expect((await app.inject('/api/listener-config')).statusCode).toBe(401);
    const read = await app.inject({ url: '/api/listener-config', headers: managementHeaders });
    expect(read.headers['cache-control']).toBe('no-store');
    const snapshot = read.json();
    expect(snapshot.configuration.listeners[0].endpoints[0].authentication)
      .toEqual({ type: 'basic', username: 'name', password: 'pass' });
    const put = (text: string, revision = snapshot.revision) => app.inject({
      method: 'PUT', url: '/api/listener-config', headers: managementHeaders,
      payload: { revision, text },
    });
    const invalid = structuredClone(snapshot.configuration);
    invalid.listeners[0].endpoints = 'not an array';
    expect((await put(JSON.stringify(invalid))).statusCode).toBe(400);
    expect((await put('{"version":2,"version":2,"listeners":[]}')).statusCode).toBe(400);
    const badQuorum = structuredClone(snapshot.configuration);
    badQuorum.listeners[0].quorum = 2;
    expect((await put(JSON.stringify(badQuorum))).statusCode).toBe(400);
    const unknownField = structuredClone(snapshot.configuration);
    unknownField.listeners[0].endpoints[0].unexpected = true;
    expect((await put(JSON.stringify(unknownField))).statusCode).toBe(400);
    expect(repository.listListeners()[0].name).toBe('config');
    const updated = structuredClone(snapshot.configuration);
    updated.listeners[0].name = 'Updated';
    updated.listeners[0].endpoints[0].authentication.password = 'new-password';
    const saved = await put(JSON.stringify(updated));
    expect(saved.statusCode).toBe(200);
    expect(saved.headers['cache-control']).toBe('no-store');
    expect(repository.listListeners()[0]).toMatchObject({
      name: 'Updated',
      endpoints: [{ authentication: { type: 'basic', username: 'name', password: 'new-password' } }],
    });
    expect((await put(JSON.stringify(snapshot.configuration))).statusCode).toBe(409);
    expect(repository.listListeners()[0].name).toBe('Updated');
    expect((await put(JSON.stringify({ version: 2, listeners: [] }), saved.json().revision)).statusCode).toBe(200);
    expect(repository.listListeners()).toEqual([]);
  });

  it('allows unchanged migrated invalid listeners while editing other configuration', async () => {
    repository.saveListeners([{
      ...activeListener('legacy-config', [
        endpoint('a', 'https://a.example'),
        endpoint('b', 'https://b.example'),
      ]),
      quorum: 1,
      blockchain: 'bsc',
    }]);
    const migratedApp = createApp({
      repository,
      config: {
        logLevel: 'silent',
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    try {
      const read = await migratedApp.inject({ url: '/api/listener-config', headers: managementHeaders });
      const snapshot = read.json();
      const listener = snapshot.configuration.listeners[0];
      snapshot.configuration.listeners[0] = {
        endpoints: listener.endpoints,
        ...listener,
      };
      snapshot.configuration.listeners.push({
        ...activeListener('new-config', [endpoint('c', 'https://c.example')]),
      });
      const saved = await migratedApp.inject({
        method: 'PUT',
        url: '/api/listener-config',
        headers: managementHeaders,
        payload: { revision: snapshot.revision, text: JSON.stringify(snapshot.configuration) },
      });
      if (saved.statusCode !== 200) {
        throw new Error(saved.body);
      }
      expect(repository.listListeners()).toHaveLength(2);
    } finally {
      await migratedApp.close();
    }
  });

  describe('early termination accounting', () => {
    const reply = (result: string) => ({
      body: `{"jsonrpc":"2.0","id":11,"result":"${result}"}`,
    });

    async function verify(
      slug: string,
      votes: string[],
      delays: number[],
      limit: number,
      quorum = 3,
      timeoutMs = 2000,
    ) {
      const urls = await Promise.all(
        votes.map((vote, index) =>
          startUpstream(() => reply(vote), delays[index]),
        ),
      );
      await saveListener({
        ...activeListener(
          slug,
          urls.map((url, index) => endpoint(`e${index}`, url)),
        ),
        quorum,
        timeoutMs,
      });
      const limited = limitedApp(limit);
      try {
        const response = await limited.inject({
          method: 'POST',
          url: `/rpc/${slug}`,
          headers: { 'content-type': 'application/json' },
          payload: rpcRequest(),
        });
        return { body: response.json() };
      } finally {
        await limited.close();
      }
    }

    // Arrival orders for {X,X,Y,?,?}: the two agreeing endpoints and the
    // disagreeing one reply first in every permutation.
    const orders: Array<[string, number[]]> = [
      ['agreeing pair, then outlier', [20, 60, 100, 600, 600]],
      ['outlier between the pair', [20, 100, 60, 600, 600]],
      ['outlier first', [100, 140, 20, 600, 600]],
      ['outlier first by id order reversed', [140, 100, 20, 600, 600]],
    ];

    for (const limit of [8, 3]) {
      for (const [label, delays] of orders) {
        it(`does not fail quorum 3/5 after 2+1 split while 2 votes remain (${label}, limit ${limit})`, async () => {
          const { body } = await verify(
            `split-${limit}-${label.replace(/\W+/g, '-')}`,
            ['X', 'X', 'Y', 'X', 'X'],
            delays,
            limit,
          );
          expect(body.result).toBe('X');
        });
      }
    }

    it('keeps waiting when a remaining endpoint could still complete a different group', async () => {
      const { body } = await verify(
        'split-flip',
        ['X', 'Y', 'Y', 'X', 'X'],
        [20, 60, 100, 300, 400],
        8,
      );
      expect(body.result).toBe('X');
    });

    it('fails early only when the largest group plus remaining votes cannot reach quorum', async () => {
      const { body } = await verify(
        'impossible',
        ['X', 'Y', 'Z', 'W', 'X'],
        [20, 40, 60, 80, 700],
        8,
      );
      expect(body.error.code).toBe(-32001);
    });

    it('counts queued endpoints as remaining votes', async () => {
      const { body } = await verify(
        'queued',
        ['X', 'X', 'Y', 'X', 'X'],
        [20, 20, 20, 20, 20],
        2,
      );
      expect(body.result).toBe('X');
    });
  });

  async function createListener(value: unknown) {
    return app.inject({
      method: 'POST',
      url: '/api/listeners',
      headers: managementHeaders,
      payload: listenerBody(value),
    });
  }

  async function saveListener(
    listener: ReturnType<typeof activeListener> & {
      diagnosticResponses?: boolean;
    },
  ) {
    const response = await app.inject({
      method: 'POST',
      url: '/api/listeners',
      headers: managementHeaders,
      payload: listener,
    });
    if (response.statusCode === 409) {
      return app.inject({
        method: 'PUT',
        url: `/api/listeners/${listener.id}`,
        headers: managementHeaders,
        payload: listener,
      });
    }
    expect(response.statusCode).toBe(200);
    return response;
  }

  async function rpc(slug: string) {
    return app.inject({
      method: 'POST',
      url: `/rpc/${slug}`,
      headers: { 'content-type': 'application/json' },
      payload: rpcRequest(),
    });
  }

  async function startUpstream(
    respond: UpstreamReply,
    delayMs = 0,
    onEvent?: (event: 'start' | 'close') => void,
  ): Promise<string> {
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      request.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        onEvent?.('start');
        response.once('close', () => onEvent?.('close'));
        const result = respond(JSON.parse(body), request.headers, body);
        setTimeout(() => {
          response.statusCode = result.status ?? 200;
          response.setHeader('content-type', 'application/json');
          response.end(result.body);
        }, delayMs);
      });
    });
    upstreams.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No test port');
    }
    return `http://127.0.0.1:${address.port}/rpc`;
  }

  function limitedApp(limit: number) {
    return createApp({
      repository,
      config: {
        logLevel: 'silent',
        maxConcurrentUpstreamRequests: limit,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
  }
});

const managementHeaders = {
  authorization: 'Bearer test-secret-token-12345678901234567890',
  'content-type': 'application/json',
};

function rpcRequest(): string {
  return '{"jsonrpc":"2.0","method":"eth_chainId","id":11}';
}

function endpoint(id: string, url: string) {
  return { id, name: id, url, enabled: true };
}

function activeListener(
  slug: string,
  endpoints: ReturnType<typeof endpoint>[],
) {
  return {
    id: slug,
    slug,
    name: slug,
    blockchain: 'bsc',
    enabled: true,
    quorum: endpoints.length > 1 ? 2 : 1,
    timeoutMs: 2000,
    endpoints,
  };
}

function listenerBody(value: unknown) {
  const base = {
    id: 'draft',
    slug: 'draft',
    name: 'draft',
    blockchain: 'bsc',
    enabled: false,
    quorum: 1,
    timeoutMs: 10000,
    endpoints: [],
    ...(value as object),
  };
  return base;
}
