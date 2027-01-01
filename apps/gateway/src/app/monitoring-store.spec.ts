import { createServer } from 'node:http';

import type { ProviderOutcome } from './diagnostics';
import { createApp } from './app';
import {
  InMemoryMonitoringStore,
  MONITORING_LIMITS,
  type MonitoringEvent,
} from './monitoring-store';
import { GatewayRepository } from './repository';
import { boundedDetails } from './monitoring-store-helpers';

function provider(
  id: string,
  status: ProviderOutcome['status'] = 'valid',
): ProviderOutcome {
  return {
    endpoint: {
      id,
      name: id,
      url: 'http://example.test/secret',
      enabled: true,
    },
    status,
    contacted: true,
    latencyMs: 20,
    httpStatus: 200,
    body: 'private-response-body',
    rawBody: 'private-raw-body',
    normalized: 'private-normalized-body',
    error: 'private-error',
  };
}

function event(overrides: Partial<MonitoringEvent> = {}): MonitoringEvent {
  return {
    listenerId: 'listener',
    blockchain: 'bsc',
    method: 'eth_chainId',
    consensusStrategy: 'strict-equality',
    quorum: 1,
    totalProviders: 1,
    agreeingProviders: 1,
    disagreements: 0,
    disagreeingEndpointIds: [],
    outcome: 'success',
    errorCode: null,
    durationMs: 10,
    providers: [provider('provider')],
    ...overrides,
  };
}

describe('in-memory monitoring store', () => {
  it('records safe queue rejection causes without changing provider health or timeout counts', () => {
    const store = new InMemoryMonitoringStore();
    const rejected = {
      ...provider('provider', 'unavailable'),
      contacted: false,
      httpStatus: undefined,
      error: 'Upstream concurrency queue is full',
      failureKind: 'queue-full' as const,
    };
    store.record(event({
      outcome: 'failed',
      providers: [rejected],
      details: { groups: [], outcomes: [{ endpointId: 'provider', status: 'unavailable' }] },
    }));
    expect(store.history('listener')[0]).toMatchObject({
      timedOutProviders: 0,
      details: { outcomes: [{
        status: 'not-dispatched', contacted: false, failureKind: 'queue-full',
        error: 'Upstream concurrency queue is full',
      }] },
    });
    expect(store.providerHealth('listener')).toEqual([]);
    expect(store.performance('listener').samples[0].providerTimings[0].outcome).toBe('not-dispatched');
    expect(store.performance('listener').byProvider).toEqual([]);
  });

  it('retains redacted mixed endpoint causes even when quorum succeeds', () => {
    const store = new InMemoryMonitoringStore();
    store.record(event({
      providers: [
        provider('good'),
        { ...provider('limited', 'invalid'), httpStatus: 429, error: 'HTTP 429 at http://example.test/secret' },
        { ...provider('queued', 'timed-out'), contacted: false, httpStatus: undefined, error: 'Upstream request timed out' },
      ],
      details: {
        groups: [{ endpointIds: ['good'], count: 1 }],
        outcomes: [
          { endpointId: 'good', status: 'matching' },
          { endpointId: 'limited', status: 'invalid' },
          { endpointId: 'queued', status: 'timed-out' },
        ],
      },
    }));
    const record = store.history('listener')[0];
    expect(record.timedOutProviders).toBe(0);
    expect(record.details?.outcomes).toMatchObject([
      { status: 'matching', contacted: true },
      { status: 'rate-limited', contacted: true, httpStatus: 429, error: 'HTTP 429 at [endpoint URL]' },
      { status: 'not-dispatched', contacted: false, error: 'Upstream request timed out' },
    ]);
    expect(JSON.stringify(record)).not.toContain('example.test');
    expect(store.providerHealth('listener').map((item) => item.endpointId).sort()).toEqual(['good', 'limited']);
  });
  it('bounds stored REST URLs and marks truncated values', () => {
    const url = '/rest/[redacted]/' + '1'.repeat(MONITORING_LIMITS.requestUrlLength);
    const details = boundedDetails({
      restRequest: { method: 'GET', incomingPath: url },
      groups: [],
      outcomes: [{ endpointId: 'provider', status: 'response', upstreamUrls: Array(6).fill(url) }],
    });
    expect(details?.restRequest?.incomingPath.endsWith('... [truncated]')).toBe(true);
    expect(details?.outcomes[0].upstreamUrls).toHaveLength(4);
    expect(details?.outcomes[0].upstreamUrls?.[0].endsWith('... [truncated]')).toBe(true);
  });

  it('retains bounded height selection diagnostics without arbitrary extra data', () => {
    const details = boundedDetails({
      groups: [], outcomes: [],
      consensus: {
        strategy: 'ergo-quorum-relative-minimum', agreement: 'support',
        requiredQuorum: 2, validResponses: 2, decision: 'accepted',
        diagnostics: {
          reportedHeights: { a: '100', b: '101' },
          selectedHeight: '100', referenceHeight: '101', heightTolerance: '2',
          minimumAcceptableHeight: '99', heightDeficits: { a: '1', b: '0' },
          includedEndpoints: ['a', 'b'], excludedEndpoints: ['c'],
          invalidEndpoints: ['d'], extra: 'not retained',
        },
      },
    });
    expect(details?.consensus?.diagnostics).toEqual({
      reportedHeights: { a: '100', b: '101' },
      selectedHeight: '100', referenceHeight: '101', heightTolerance: '2', minimumAcceptableHeight: '99',
      heightDeficits: { a: '1', b: '0' }, includedEndpoints: ['a', 'b'], excludedEndpoints: ['c'], invalidEndpoints: ['d'],
    });
  });

  it('records windowed request and provider statistics without retaining payloads', () => {
    const store = new InMemoryMonitoringStore();
    store.record(event());
    store.record(
      event({
        method: 'eth_blockNumber',
        outcome: 'rejected',
        errorCode: -32001,
        durationMs: 30,
        providers: [provider('provider', 'timed-out')],
      }),
    );

    expect(store.history('listener').map((record) => record.success)).toEqual([
      false,
      true,
    ]);
    const stats = store.performance('listener');
    expect(stats.overview.requestDuration).toMatchObject({
      count: 2,
      average: 20,
    });
    expect(stats.overview.successRate).toBe(0.5);
    expect(stats.byMethod).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ method: 'eth_chainId', successRate: 1 }),
        expect.objectContaining({ method: 'eth_blockNumber', successRate: 0 }),
      ]),
    );
    expect(stats.byProvider[0]).toMatchObject({
      providerId: 'provider',
      requestCount: 2,
      completedCount: 1,
      successRate: 0.5,
      timeoutRate: 0.5,
    });
    expect(store.providerHealth('listener')[0]).toMatchObject({
      status: 'timed-out',
      latencyMs: 20,
    });
    expect(store.failureDiagnostics('listener')[0]).toMatchObject({
      errorCode: -32001,
      providers: [
        {
          endpointId: 'provider',
          status: 'timed-out',
          contacted: true,
          httpStatus: 200,
          disagreed: false,
        },
      ],
    });
    expect(
      JSON.stringify({
        stats,
        history: store.history('listener'),
        health: store.providerHealth('listener'),
        failures: store.failureDiagnostics('listener'),
      }),
    ).not.toMatch(/private|example\.test/);
  });

  it('rotates per-listener and global history and bounds diagnostics', () => {
    const store = new InMemoryMonitoringStore();
    for (let index = 0; index < 1001; index++) {
      store.record(event({ durationMs: index, outcome: 'failed' }));
    }
    expect(store.history('listener')).toHaveLength(1000);
    expect(store.history('listener')[0].durationMs).toBe(1000);
    expect(store.failureDiagnostics('listener')).toHaveLength(
      MONITORING_LIMITS.failures,
    );

    for (let index = 0; index < MONITORING_LIMITS.records; index++) {
      store.record(event({ listenerId: `other-${index}`, providers: [] }));
    }
    expect(store.history('listener')).toHaveLength(0);
    expect(store.history('other-0')).toHaveLength(1);
    store.record(event({ listenerId: 'extra', providers: [] }));
    expect(store.history('other-0')).toHaveLength(0);
    expect(store.history('extra')).toHaveLength(1);
  });

  it('bounds provider metadata and health, and ignores cancellations for health', () => {
    const store = new InMemoryMonitoringStore();
    const providers = Array.from({ length: 40 }, (_, index) =>
      provider(`p-${index}`),
    );
    store.record(event({ providers, outcome: 'failed' }));
    expect(store.performance('listener').byProvider).toHaveLength(
      MONITORING_LIMITS.providersPerRecord,
    );
    expect(store.providerHealth('listener')).toHaveLength(40);
    expect(store.failureDiagnostics('listener')[0]).toMatchObject({
      omittedProviders: 8,
    });
    store.record(event({ providers: [provider('p-0', 'cancelled')] }));
    expect(
      store.providerHealth('listener').find((item) => item.endpointId === 'p-0')
        ?.status,
    ).toBe('valid');
    for (let index = 0; index < MONITORING_LIMITS.providerHealth; index++) {
      store.record(event({ providers: [provider(`new-${index}`)] }));
    }
    expect(store.providerHealth('listener')).toHaveLength(
      MONITORING_LIMITS.providerHealth,
    );
    expect(
      store
        .providerHealth('listener')
        .some((item) => item.endpointId === 'p-0'),
    ).toBe(false);
  });

  it('protects retained state from changes to query results and rejects oversized identifiers', () => {
    const store = new InMemoryMonitoringStore();
    store.record(event());
    store.history('listener')[0].method = 'changed';
    expect(() => {
      store.performance('listener').samples[0].providerTimings[0].endpointId =
        'changed';
    }).toThrow();
    expect(store.history('listener')[0].method).toBe('eth_chainId');
    expect(store.performance('listener').byProvider[0].providerId).toBe(
      'provider',
    );
    expect(() => store.record(event({ listenerId: 'x'.repeat(129) }))).toThrow(
      'length limit',
    );
    expect(store.history('listener')).toHaveLength(1);
  });

  it('keeps provider statistics separate across listeners with the same endpoint ID', () => {
    const store = new InMemoryMonitoringStore();
    store.record(event());
    store.record(
      event({
        listenerId: 'another',
        outcome: 'failed',
        providers: [provider('provider', 'unavailable')],
      }),
    );
    expect(store.performance('listener').byProvider[0].successRate).toBe(1);
    expect(store.performance('another').byProvider[0].successRate).toBe(0);
    expect(store.providerHealth('listener')[0].status).toBe('valid');
    expect(store.providerHealth('another')[0].status).toBe('unavailable');
  });
});

describe('monitoring API integration', () => {
  it('exposes validated filtered cursor pages for an in-memory listener', async () => {
    const repository = new GatewayRepository(':memory:');
    const monitoringStore = new InMemoryMonitoringStore();
    repository.saveListeners([
      {
        id: 'listener',
        slug: 'listener',
        name: 'Listener',
        blockchain: 'bsc',
        enabled: true,
        quorum: 1,
        timeoutMs: 1000,
        endpoints: [],
      },
    ]);
    for (let index = 0; index < 205; index++) {
      monitoringStore.record(
        event({
          method: index % 2 ? 'eth_call' : 'eth_chainId',
          outcome: index % 2 ? 'failed' : 'success',
        }),
      );
    }
    const app = createApp({
      repository,
      monitoringStore,
      config: {
        logLevel: 'silent',
        managementApi: {
          bearerToken: 'test-token',
          allowPrivateUpstreams: true,
        },
      },
    });
    const headers = { authorization: 'Bearer test-token' };
    try {
      const first = await app.inject({
        url: '/api/listeners/listener/history?outcome=failed&method=eth_call',
        headers,
      });
      expect(first.statusCode).toBe(200);
      expect(first.json().records).toHaveLength(100);
      expect(first.json().nextCursor).toBe(6);
      const second = await app.inject({
        url: '/api/listeners/listener/history?outcome=failed&method=eth_call&before=6',
        headers,
      });
      expect(
        second.json().records.map((record: { id: number }) => record.id),
      ).toEqual([4, 2]);
      expect(second.json().nextCursor).toBeNull();
      for (const query of [
        'before=0',
        'outcome=unknown',
        'since=invalid',
        'since=2026-02-01&until=2026-01-01',
      ]) {
        expect(
          (
            await app.inject({
              url: `/api/listeners/listener/history?${query}`,
              headers,
            })
          ).statusCode,
        ).toBe(400);
      }
    } finally {
      await app.close();
      repository.close();
    }
  });

  it('serves history, health, performance and diagnostics from memory and clears only memory', async () => {
    const repository = new GatewayRepository(':memory:');
    const monitoringStore = new InMemoryMonitoringStore();
    repository.saveListeners([
      {
        id: 'listener',
        slug: 'listener',
        name: 'Listener',
        blockchain: 'bsc',
        enabled: true,
        quorum: 1,
        timeoutMs: 1000,
        endpoints: [
          {
            id: 'provider',
            name: 'Provider',
            url: 'https://provider.example/rpc',
            enabled: true,
          },
        ],
      },
    ]);
    monitoringStore.record(
      event({
        listenerId: 'listener',
        outcome: 'rejected',
        errorCode: -32001,
        details: {
          groups: [{ endpointIds: ['provider'], count: 1 }],
          outcomes: [
            {
              endpointId: 'provider',
              endpointName: 'Provider',
              status: 'matching',
            },
          ],
        },
        diagnostics: {
          incomingRequest: '{"method":"eth_chainId"}',
          endpoints: [{ endpointId: 'provider', state: 'completed' }],
        },
      }),
    );
    const app = createApp({
      repository,
      monitoringStore,
      config: {
        logLevel: 'silent',
        managementApi: {
          bearerToken: 'test-token',
          allowPrivateUpstreams: true,
        },
      },
    });
    const headers = { authorization: 'Bearer test-token' };

    try {
      const monitoring = await app.inject({
        url: '/api/listeners/listener/monitoring',
        headers,
      });
      expect(monitoring.json()).toMatchObject({
        history: [{ outcome: 'rejected', details: { groups: [{ count: 1 }] } }],
        statistics: {
          successfulVerifications: 0,
          failedVerifications: 0,
          rejectedRequests: 1,
        },
      });

      const listeners = await app.inject({
        url: '/api/listeners',
        headers,
      });
      expect(listeners.json()[0]).toMatchObject({
        successfulVerifications: 0,
        failedVerifications: 0,
        providerAvailability: 1,
      });

      const metrics = await app.inject({ url: '/api/metrics', headers });
      expect(metrics.json().monitoring).toMatchObject({
        records: 1,
        dropped: 0,
        storage: 'in-memory',
      });

      const health = await app.inject({
        url: '/api/listeners/listener/health',
        headers,
      });
      expect(health.json()).toEqual([
        {
          endpointId: 'provider',
          lastSuccessAt: expect.any(String),
          lastError: null,
          lastLatencyMs: 20,
        },
      ]);

      const performance = await app.inject({
        url: '/api/listeners/listener/performance?granularity=hourly&method=eth_chainId&provider=provider',
        headers,
      });
      expect(performance.json()).toMatchObject({
        overview: { requestDuration: { count: 1 }, successRate: 0 },
        byMethod: [{ method: 'eth_chainId', requestDuration: { count: 1 } }],
        byProvider: [{ providerId: 'provider', requestCount: 1 }],
        timeSeries: [{ successful: 0, rejected: 1, failed: 0 }],
      });

      const diagnostics = await app.inject({
        url: '/api/listeners/listener/history/1/diagnostics',
        headers,
      });
      expect(diagnostics.json()).toMatchObject({
        status: 'available',
        diagnostics: { incomingRequest: '{"method":"eth_chainId"}' },
      });
      expect(
        (
          await app.inject({
            url: '/api/listeners/listener/diagnostics',
            headers,
          })
        ).json(),
      ).toEqual([{ id: 1, timestamp: expect.any(String) }]);

      expect((await app.inject({
        method: 'DELETE',
        url: '/api/listeners/missing/history',
        headers,
      })).statusCode).toBe(404);
      expect((await app.inject({
        method: 'DELETE',
        url: '/api/listeners/listener/history',
      })).statusCode).toBe(401);
      const clearHistory = await app.inject({
        method: 'DELETE',
        url: '/api/listeners/listener/history',
        headers,
      });
      expect(clearHistory.statusCode).toBe(204);
      expect(monitoringStore.history('listener')).toEqual([]);
      expect(monitoringStore.listFailureDiagnostics('listener')).toEqual([]);
      expect(monitoringStore.providerHealth('listener')).toHaveLength(1);

      const clear = await app.inject({
        method: 'DELETE',
        url: '/api/monitoring',
        headers,
      });
      expect(clear.statusCode).toBe(200);
      expect(clear.json().deleted).toBeGreaterThan(0);
      expect(monitoringStore.history('listener')).toEqual([]);
      expect(monitoringStore.providerHealth('listener')).toEqual([]);
      expect(monitoringStore.listFailureDiagnostics('listener')).toEqual([]);
      expect(monitoringStore.metrics()).toEqual({ records: 0, dropped: 0 });
      expect(repository.listListeners()).toHaveLength(1);
    } finally {
      await app.close();
      repository.close();
    }
  });
});

describe('RPC monitoring integration', () => {
  it('collects actual batch, notification, rejection and provider outcomes without affecting RPC', async () => {
    const upstream = createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString();
      });
      request.on('end', () => {
        const rpc = JSON.parse(body) as { id: number | null };
        response.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: rpc.id,
            result: request.url === '/different' ? '0x1' : '0x38',
          }),
        );
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    const address = upstream.address();
    if (!address || typeof address === 'string') {
      throw new Error('Upstream did not bind');
    }
    const repository = new GatewayRepository(':memory:');
    repository.saveListeners([
      {
        id: 'rpc',
        slug: 'rpc',
        name: 'RPC',
        blockchain: 'bsc',
        enabled: true,
        quorum: 1,
        timeoutMs: 2000,
        endpoints: [
          {
            id: 'p',
            name: 'P',
            url: `http://127.0.0.1:${address.port}`,
            enabled: true,
          },
        ],
      },
      {
        id: 'disagree',
        slug: 'disagree',
        name: 'Disagree',
        blockchain: 'bsc',
        enabled: true,
        quorum: 2,
        timeoutMs: 2000,
        endpoints: [
          {
            id: 'a',
            name: 'A',
            url: `http://127.0.0.1:${address.port}`,
            enabled: true,
          },
          {
            id: 'b',
            name: 'B',
            url: `http://127.0.0.1:${address.port}/different`,
            enabled: true,
          },
        ],
      },
    ]);
    const store = new InMemoryMonitoringStore();
    const app = createApp({
      repository,
      monitoringStore: store,
      config: {
        logLevel: 'silent',
        managementApi: { bearerToken: '', allowPrivateUpstreams: true },
      },
    });
    try {
      const gatewayAddress = await app.listen({ port: 0, host: '127.0.0.1' });
      const response = await fetch(`${gatewayAddress}/rpc/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify([
          { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
          { jsonrpc: '2.0', method: 'eth_chainId', params: [] },
          { jsonrpc: '2.0', id: 2, method: 'invalid_method', params: [] },
        ]),
      });
      const body = (await response.json()) as Array<{
        result?: string;
        error?: { code: number };
      }>;
      expect(body).toHaveLength(2);
      expect(body[0].result).toBe('0x38');
      expect(body[1].error).toBeDefined();
      expect(store.history('rpc')).toHaveLength(3);
      expect(store.performance('rpc').overview.requestDuration.count).toBe(3);
      expect(store.providerHealth('rpc')[0].status).toBe('valid');
      expect(store.failureDiagnostics('rpc')).toHaveLength(1);
      const rejected = await app.inject({
        method: 'POST',
        url: '/rpc/disagree',
        payload: { jsonrpc: '2.0', id: 3, method: 'eth_chainId', params: [] },
      });
      expect(rejected.json().error.code).toBe(-32001);
      expect(store.history('disagree')[0]).toMatchObject({
        outcome: 'rejected',
        agreeingProviders: 1,
        disagreements: 1,
      });
      expect(store.failureDiagnostics('disagree')[0].providers).toHaveLength(2);
      expect(
        store
          .failureDiagnostics('disagree')[0]
          .providers.filter((provider) => provider.disagreed),
      ).toHaveLength(1);

      const throwingStore = new InMemoryMonitoringStore();
      jest.spyOn(throwingStore, 'record').mockImplementation(() => {
        throw new Error('monitoring failure');
      });
      const throwingApp = createApp({
        repository,
        monitoringStore: throwingStore,
        config: {
          logLevel: 'silent',
          managementApi: { bearerToken: '', allowPrivateUpstreams: true },
        },
      });
      try {
        const successful = await throwingApp.inject({
          method: 'POST',
          url: '/rpc/rpc',
          payload: { jsonrpc: '2.0', id: 4, method: 'eth_chainId', params: [] },
        });
        expect(successful.json().result).toBe('0x38');
      } finally {
        await throwingApp.close();
      }
    } finally {
      await app.close();
      repository.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });

  it('continues serving RPC if monitoring throws', async () => {
    const repository = new GatewayRepository(':memory:');
    repository.saveListeners([
      {
        id: 'rpc',
        slug: 'rpc',
        name: 'RPC',
        blockchain: 'bsc',
        enabled: true,
        quorum: 1,
        timeoutMs: 100,
        endpoints: [],
      },
    ]);
    const monitoringStore = new InMemoryMonitoringStore();
    jest.spyOn(monitoringStore, 'record').mockImplementation(() => {
      throw new Error('monitoring failure');
    });
    const app = createApp({
      repository,
      monitoringStore,
      config: { logLevel: 'silent' },
    });
    try {
      const response = await app.inject({
        method: 'POST',
        url: '/rpc/rpc',
        payload: { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().error.code).toBe(-32001);
    } finally {
      await app.close();
      repository.close();
    }
  });
});
