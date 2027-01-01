import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GatewayRepository } from './repository';
import { createApp } from './app';
import { InMemoryMonitoringStore } from './monitoring-store';
import type { RpcListener, UpstreamEndpoint } from '@quorum-gate/shared-types';
import { BSC_PLAYGROUND_METHOD_ALLOWLIST } from '@quorum-gate/blockchain-bsc';
import { deserializeTransaction, serializeTransaction } from '@fleet-sdk/serializer';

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
    expect(authorized.json()).toEqual([
      expect.objectContaining({ id: 'bsc' }),
      expect.objectContaining({ id: 'ergo', methods: [] }),
    ]);
  });

  it('evaluates Ergo Playground quorum at every valid threshold using exact responses', async () => {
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
    let replies = [
      { status: 200, body: '{"size":220,"value":9223372036854775807}' },
      { status: 200, body: '{"value":9223372036854775807,"size":220}' },
      { status: 200, body: '{"size":221,"value":9223372036854775807}' },
    ];
    const urls = await Promise.all(
      replies.map((_, index) => startUpstream(() => replies[index])),
    );
    await saveListener({
      ...activeListener('ergo-playground', urls.map((url, index) => ({
        ...endpoint(String(index), url),
        transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo',
      quorum: 2,
    } as RpcListener);
    const execute = () => app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'ergo-playground',
        providerIds: ['0', '1', '2'],
        testCases: [{
          id: 'info',
          request: {
            restOperationId: 'getChainSlice',
            pathParameters: {},
            queryParameters: {},
          },
        }],
      },
    });
    const result = await execute();
    expect(result.statusCode).toBe(200);
    const testResult = result.json().results[0];
    expect(testResult.status).toBe('json-differences');
    expect(testResult.resolvedDifferences).toEqual([]);
    expect(testResult.executedPath).toBe('/blocks/chainSlice');
    expect(testResult.consensusEvaluations).toMatchObject({
      agreement: 'exact',
      decisions: [
        { quorum: 2, state: 'accepted', endpointId: '0', supportingEndpoints: ['0', '1'] },
        { quorum: 3, state: 'rejected', supportingEndpoints: ['0', '1'] },
      ],
    });

    replies[2] = { status: 500, body: '{"error":"indexer unavailable"}' };
    const unavailable = (await execute()).json().results[0];
    expect(unavailable.consensusEvaluations.decisions).toMatchObject([
      { quorum: 2, state: 'accepted', validResponses: 2 },
      { quorum: 3, state: 'rejected', validResponses: 2 },
    ]);

    replies = [
      { status: 200, body: '{"value":9223372036854775807}' },
      { status: 200, body: '{"value":9223372036854775806}' },
      { status: 500, body: '{"error":"indexer unavailable"}' },
    ];
    const precision = (await execute()).json().results[0];
    expect(precision.status).toBe('json-differences');
    expect(precision.consensusEvaluations.decisions).toMatchObject([
      { quorum: 2, state: 'rejected', validResponses: 2 },
      { quorum: 3, state: 'rejected', validResponses: 2 },
    ]);
    expect(precision.rawDifferences.differences[0].values).toEqual({
      '0': '9223372036854775807',
      '1': '9223372036854775806',
    });

    replies[1] = { status: 404, body: replies[0].body };
    const differentStatus = (await execute()).json().results[0];
    expect(differentStatus.rawDifferences.differences).toContainEqual({
      path: '$httpStatus', values: { '0': '200', '1': '404' },
    });
    expect(differentStatus.consensusEvaluations.decisions[0].state).toBe('rejected');

    replies[1] = { status: 500, body: '{}' };
    const insufficient = (await execute()).json().results[0];
    expect(insufficient.status).toBe('insufficient-responses');
    expect(insufficient.consensusEvaluations.decisions[0]).toMatchObject({
      state: 'rejected', validResponses: 1,
    });

    replies[0] = { status: 500, body: '{}' };
    const none = (await execute()).json().results[0];
    expect(none.status).toBe('no-successful-responses');
    expect(none.consensusEvaluations.decisions[0]).toMatchObject({
      state: 'rejected', validResponses: 0,
    });
  });

  it('uses identical transaction count and page consensus in production and Playground', async () => {
    await app.close();
    const monitoringStore = new InMemoryMonitoringStore();
    app = createApp({
      repository, monitoringStore,
      config: {
        logLevel: 'silent', developerMode: true,
        managementApi: { bearerToken: 'test-secret-token-12345678901234567890', allowPrivateUpstreams: true },
      },
    });
    let bodies = ['2863', '2872', '99999'].map((total) => `{"items":[],"total":${total}}`);
    const statuses = [200, 200, 200];
    const urls = await Promise.all(bodies.map((_, index) => startUpstream(() => ({ status: statuses[index], body: bodies[index] }))));
    await saveListener({
      ...activeListener('ergo-count', urls.map((url, index) => ({
        ...endpoint(String(index), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', quorum: 2, diagnosticResponses: true,
    } as RpcListener);
    const execute = async (limit?: string) => {
      const suffix = limit === undefined ? '' : `?limit=${limit}`;
      const production = await app.inject({
        method: 'POST', url: `/rest/ergo-count/blockchain/transaction/byAddress${suffix}`,
        headers: { 'content-type': 'application/json' }, payload: '"address"',
      });
      const playground = await app.inject({
        method: 'POST', url: '/api/developer/playground/execute', headers: managementHeaders,
        payload: {
          listenerId: 'ergo-count', providerIds: ['0', '1', '2'],
          testCases: [{ id: 'tx', request: {
            restOperationId: 'getTxsByAddress', pathParameters: {},
            queryParameters: limit === undefined ? {} : { limit }, body: '"address"',
          } }],
        },
      });
      return { production, result: playground.json().results[0] };
    };
    const countResult = await execute('0');
    expect(countResult.production.statusCode).toBe(200);
    expect(countResult.production.body).toBe(bodies[1]);
    expect(countResult.production.headers['x-quorumgate-verification-scope']).toBe('transaction-count-selection');
    expect(countResult.result.consensusEvaluations).toMatchObject({
      strategy: 'ergo-transaction-count-selection',
      decisions: [{ quorum: 2, state: 'accepted', endpointId: '1', diagnostics: {
        reportedTotals: { '0': '2863', '1': '2872', '2': '99999' }, referenceTotal: '2872',
        maximumAcceptableTotal: '2972', selectedTotal: '2872', excludedEndpoints: ['2'],
      } }, { quorum: 3, state: 'rejected' }],
    });
    expect(monitoringStore.history('ergo-count')[0].details?.consensus?.diagnostics).toMatchObject({
      selectedTotal: '2872', excludedEndpoints: ['2'],
    });

    bodies = ['{"items":[1],"total":3}', '{"items":[],"total":10}', '{"items":[],"total":11}'];
    const invalid = await execute('0');
    expect(invalid.production.body).toBe(bodies[2]);
    expect(invalid.result.consensusEvaluations.decisions[0]).toMatchObject({
      state: 'accepted', endpointId: '2', validResponses: 2, diagnostics: { invalidEndpoints: ['0'] },
    });

    bodies = ['1', '2', '3'].map((total) =>
      `{"items":[{"value":9223372036854775807,"nested":{"total":4}}],"total":${total}}`);
    const page = await execute('100');
    expect(page.production.body).toBe(bodies[0]);
    expect(page.result.consensusEvaluations.decisions[0]).toMatchObject({ state: 'accepted', endpointId: '0' });
    expect(page.result.resolvedDifferences).toContainEqual(expect.objectContaining({ path: '$["total"]' }));
    expect(page.result.normalizedDifferences.differences).toEqual([]);
    const missing = await execute();
    expect(missing.production.statusCode).toBe(200);
    expect(missing.production.body).toBe(bodies[0]);
    expect(missing.production.headers['x-quorumgate-verification-scope']).toBe('transaction-page-except-total');
    expect(missing.result.consensusEvaluations.strategy).toBe('ergo-transaction-page');
    expect(missing.result.consensusEvaluations.decisions[0]).toMatchObject({ state: 'accepted', endpointId: '0' });
    expect(missing.result.resolvedDifferences).toContainEqual(expect.objectContaining({ path: '$["total"]' }));
    expect(missing.result.normalizedDifferences.differences).toEqual([]);
    bodies[1] = bodies[1].replace('5807', '5806');
    bodies[2] = bodies[2].replace('"total":4', '"total":5');
    const different = await execute('100');
    expect(different.production.statusCode).toBe(502);
    expect(different.result.consensusEvaluations.decisions[0].state).toBe('rejected');
    const missingDifferent = await execute();
    expect(missingDifferent.production.statusCode).toBe(502);
    expect(missingDifferent.result.consensusEvaluations.decisions[0].state).toBe('rejected');
    const failureRecord = monitoringStore.history('ergo-count')[0];
    const failureDiagnostics = monitoringStore.diagnostics('ergo-count', failureRecord.id).diagnostics;
    expect(failureDiagnostics?.structuralDifferences?.differences).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '$["items"][0]["value"]' }),
      expect.objectContaining({ path: '$["items"][0]["nested"]["total"]' }),
    ]));
    expect(failureDiagnostics?.structuralDifferences?.differences).not.toContainEqual(
      expect.objectContaining({ path: '$["total"]' }),
    );
    bodies[1] = bodies[0].replace('"total":1', '"total":2');
    statuses[1] = 404;
    const statusMismatch = await execute('100');
    expect(statusMismatch.production.statusCode).toBe(502);
    expect(statusMismatch.result.consensusEvaluations.decisions[0].state).toBe('rejected');
  });

  it('summarizes mismatched Ergo transaction ids in production history', async () => {
    const bodies = [
      '{"items":[{"id":"aaa","inputs":[{"value":1}],"outputs":[{"value":2}]}],"total":1}',
      '{"items":[{"id":"bbb","inputs":[{"value":3}],"outputs":[{"value":4}]}],"total":2}',
    ];
    const urls = await Promise.all(bodies.map((body) => startUpstream(() => ({ body }))));
    await saveListener({
      ...activeListener('ergo-ids', urls.map((url, index) => ({
        ...endpoint(String(index), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', diagnosticResponses: true,
    } as RpcListener);
    const response = await app.inject({
      method: 'POST', url: '/rest/ergo-ids/blockchain/transaction/byAddress',
      headers: { 'content-type': 'application/json' }, payload: '"address"',
    });
    expect(response.statusCode).toBe(502);
    const history = await app.inject({ url: '/api/listeners/ergo-ids/history', headers: managementHeaders });
    const diagnostic = await app.inject({
      url: `/api/listeners/ergo-ids/history/${history.json().records[0].id}/diagnostics`, headers: managementHeaders,
    });
    expect(diagnostic.json().diagnostics.structuralDifferences.differences).toEqual([
      { group: 2, path: '$["items"][0]["id"]', baseline: '"aaa"', value: '"bbb"' },
    ]);
  });

  it('uses only responses collected before the timeout for transaction counts in both paths', async () => {
    await app.close();
    app = createApp({
      repository,
      config: {
        logLevel: 'silent', developerMode: true,
        managementApi: { bearerToken: 'test-secret-token-12345678901234567890', allowPrivateUpstreams: true },
      },
    });
    const urls = await Promise.all([
      startUpstream(() => ({ body: '{"items":[],"total":1}' })),
      startUpstream(() => ({ body: '{"items":[],"total":2}' })),
      startUpstream(() => ({ body: '{"items":[],"total":99999}' }), 300),
    ]);
    await saveListener({
      ...activeListener('ergo-count-timeout', urls.map((url, index) => ({
        ...endpoint(String(index), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', quorum: 2, timeoutMs: 120,
    } as RpcListener);
    const production = await app.inject({
      method: 'POST', url: '/rest/ergo-count-timeout/blockchain/transaction/byAddress?limit=0',
      headers: { 'content-type': 'application/json' }, payload: '"address"',
    });
    expect(production.body).toBe('{"items":[],"total":2}');
    const playground = await app.inject({
      method: 'POST', url: '/api/developer/playground/execute', headers: managementHeaders,
      payload: {
        listenerId: 'ergo-count-timeout', providerIds: ['0', '1', '2'], timeoutMs: 120,
        testCases: [{ id: 'tx', request: {
          restOperationId: 'getTxsByAddress', pathParameters: {}, queryParameters: { limit: '0' }, body: '"address"',
        } }],
      },
    });
    const result = playground.json().results[0];
    expect(result.providerOutcomes[2].status).toBe('timeout');
    expect(result.consensusEvaluations.decisions[0]).toMatchObject({
      state: 'accepted', endpointId: '1', validResponses: 2, diagnostics: { selectedTotal: '2' },
    });
  });

  it('waits for the last transaction count before selecting a result', async () => {
    let release!: () => void;
    let arrived!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { arrived = resolve; });
    const server = createServer(async (_request, response) => {
      arrived();
      await blocked;
      response.setHeader('content-type', 'application/json');
      response.end('{"items":[],"total":110}');
    });
    upstreams.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('Expected TCP address');}
    const urls = [
      await startUpstream(() => ({ body: '{"items":[],"total":1}' })),
      await startUpstream(() => ({ body: '{"items":[],"total":10}' })),
      `http://127.0.0.1:${address.port}`,
    ];
    await saveListener({
      ...activeListener('ergo-count-wait', urls.map((url, index) => ({
        ...endpoint(String(index), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', quorum: 2,
    } as RpcListener);
    let settled = false;
    const pending = app.inject({
      method: 'POST', url: '/rest/ergo-count-wait/blockchain/transaction/byAddress?limit=0',
      headers: { 'content-type': 'application/json' }, payload: '"address"',
    }).then((result) => { settled = true; return result; });
    await reached;
    expect(settled).toBe(false);
    release();
    expect((await pending).body).toBe('{"items":[],"total":110}');
  });

  it('uses the same quorum-relative selection in production and Playground and waits for every provider', async () => {
    await app.close();
    const monitoringStore = new InMemoryMonitoringStore();
    app = createApp({
      repository,
      monitoringStore,
      config: {
        logLevel: 'silent', developerMode: true,
        managementApi: { bearerToken: 'test-secret-token-12345678901234567890', allowPrivateUpstreams: true },
      },
    });
    const bodies = [
      '{"fullHeight":50,"node":"outlier","difficulty":9223372036854775807}',
      '{ "fullHeight":100, "node":"selected", "difficulty":9223372036854775807 }',
      '{"fullHeight":101,"node":"last"}',
    ];
    const calls = [0, 0, 0];
    let release!: () => void;
    let arrived!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const reached = new Promise<void>((resolve) => { arrived = resolve; });
    let block = true;
    const urls = await Promise.all(bodies.map(async (_, index) => {
      if (index !== 2) {
        return startUpstream(() => {
          calls[index]++;
          return { body: bodies[index] };
        });
      }
      const server = createServer(async (_request, response) => {
        calls[index]++;
        if (block) {arrived(); await blocked;}
        response.setHeader('content-type', 'application/json');
        response.end(bodies[index]);
      });
      upstreams.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') {throw new Error('Expected TCP address');}
      return `http://127.0.0.1:${address.port}`;
    }));
    await saveListener({
      ...activeListener('ergo-height', urls.map((url, index) => ({
        ...endpoint(String(index), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', quorum: 2,
    } as RpcListener);
    let settled = false;
    const pending = app.inject({ url: '/rest/ergo-height/info' }).then((response) => {
      settled = true;
      return response;
    });
    await reached;
    expect(settled).toBe(false);
    block = false;
    release();
    const production = await pending;
    expect(production.statusCode).toBe(200);
    expect(production.headers['x-quorumgate-verification-scope']).toBe('fullHeight-selection');
    expect(production.body).toBe(bodies[1]);
    expect(monitoringStore.history('ergo-height')[0].details).toMatchObject({
      restRequest: { method: 'GET', incomingPath: '/rest/[redacted]/info' },
      consensus: { strategy: 'ergo-quorum-relative-minimum' },
      outcomes: [
        { endpointId: '0', upstreamUrls: [expect.stringMatching(/^http:\/\/\[redacted\]:\d+\/\[redacted\]\/info$/)] },
        { endpointId: '1', upstreamUrls: [expect.stringMatching(/^http:\/\/\[redacted\]:\d+\/\[redacted\]\/info$/)] },
        { endpointId: '2', upstreamUrls: [expect.stringMatching(/^http:\/\/\[redacted\]:\d+\/info$/)] },
      ],
    });
    const playground = await app.inject({
      method: 'POST', url: '/api/developer/playground/execute', headers: managementHeaders,
      payload: {
        listenerId: 'ergo-height', providerIds: ['0', '1', '2'],
        testCases: [{ id: 'info', request: { method: 'REST', restOperationId: 'getNodeInfo', pathParameters: {}, queryParameters: {} } }],
      },
    });
    expect(playground.json().results[0].consensusEvaluations).toMatchObject({
      strategy: 'ergo-quorum-relative-minimum',
      decisions: [
        { quorum: 2, state: 'accepted', endpointId: '1', supportingEndpoints: ['1', '2'],
          diagnostics: { referenceHeight: '100', minimumAcceptableHeight: '98', heightTolerance: '2', selectedHeight: '100', excludedEndpoints: ['0'] } },
        { quorum: 3, state: 'accepted', endpointId: '0' },
      ],
    });
    const productionTest = await app.inject({
      method: 'POST', url: '/api/developer/playground/test-production', headers: managementHeaders,
      payload: {
        listenerId: 'ergo-height',
        testCases: [{ id: 'info', request: { method: 'REST', restOperationId: 'getNodeInfo', pathParameters: {}, queryParameters: {} } }],
      },
    });
    expect(productionTest.json().results[0]).toMatchObject({
      status: 'accepted', rawResponse: bodies[1],
      analysis: {
        groups: [{ endpointIds: ['1', '2'], count: 2 }],
        consensus: {
          strategy: 'ergo-quorum-relative-minimum', selectedEndpoint: '1',
          diagnostics: { reportedHeights: { '0': '50', '1': '100', '2': '101' },
            referenceHeight: '100', heightTolerance: '2', minimumAcceptableHeight: '98',
            heightDeficits: { '0': '50', '1': '0', '2': '-1' },
            includedEndpoints: ['1', '2'], excludedEndpoints: ['0'], selectedHeight: '100' },
        },
      },
    });
    expect(monitoringStore.providerHealth('ergo-height')).toEqual(expect.arrayContaining([
      expect.objectContaining({ endpointId: '0', status: 'valid', lastError: null }),
    ]));
    const callsBeforeBlockRead = [...calls];
    await app.inject({ url: '/rest/ergo-height/blocks/chainSlice' });
    expect(calls).toEqual(callsBeforeBlockRead.map((count) => count + 1));
    const callsBefore = [...calls];
    bodies[0] = '{ "fullHeight":100, "difficulty":9223372036854775807 }';
    bodies[1] = '{"fullHeight":102,"node":"one"}';
    bodies[2] = '{"fullHeight":102,"node":"two"}';
    const boundary = await app.inject({ url: '/rest/ergo-height/info' });
    expect(boundary.body).toBe(bodies[0]);
    expect(calls).toEqual(callsBefore.map((count) => count + 1));
    const boundaryPlayground = await app.inject({
      method: 'POST', url: '/api/developer/playground/execute', headers: managementHeaders,
      payload: {
        listenerId: 'ergo-height', providerIds: ['0', '1', '2'],
        testCases: [{ id: 'info', request: { method: 'REST', restOperationId: 'getNodeInfo', pathParameters: {}, queryParameters: {} } }],
      },
    });
    expect(boundaryPlayground.json().results[0].consensusEvaluations.decisions[0]).toMatchObject({
      state: 'accepted', endpointId: '0', supportingEndpoints: ['0', '1', '2'],
      diagnostics: { referenceHeight: '102', minimumAcceptableHeight: '100', selectedHeight: '100' },
    });
  });

  it('excludes invalid, unsuccessful and timed-out info responses without reducing quorum', async () => {
    let second = '{"fullHeight":101}';
    let secondStatus = 200;
    const urls = await Promise.all([
      startUpstream(() => ({ body: '{"fullHeight":100,"difficulty":9223372036854775807}' })),
      startUpstream(() => ({ status: secondStatus, body: second })),
      startUpstream(() => ({ status: 404, body: '{"fullHeight":102}' }), 250),
    ]);
    await saveListener({
      ...activeListener('ergo-timeout', urls.map((url, index) => ({
        ...endpoint(String(index), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', quorum: 2, timeoutMs: 100,
    } as RpcListener);
    const accepted = await app.inject({ url: '/rest/ergo-timeout/info' });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.body).toBe('{"fullHeight":100,"difficulty":9223372036854775807}');
    second = '{"fullHeight":-1}';
    const rejected = await app.inject({ url: '/rest/ergo-timeout/info' });
    expect(rejected.statusCode).toBe(502);
    expect(rejected.json()).toMatchObject({ required: 2, agreeing: 0 });
    second = '{"fullHeight":101}';
    secondStatus = 404;
    expect((await app.inject({ url: '/rest/ergo-timeout/info' })).statusCode).toBe(502);
  });

  it('reports bounded REST queue saturation and recovers after the burst', async () => {
      await app.close();
      const monitoringStore = new InMemoryMonitoringStore();
      app = createApp({
        repository, monitoringStore,
        config: {
          logLevel: 'silent', maxConcurrentUpstreamRequests: 1,
          managementApi: { bearerToken: 'test-secret-token-12345678901234567890', allowPrivateUpstreams: true },
        },
      });
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const arrived = new Promise<void>((resolve) => { started = resolve; });
      const server = createServer(async (_request, response) => {
        started();
        await gate;
        response.end('{"value":1}');
      });
      upstreams.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') {throw new Error('Expected TCP address');}
      const url = `http://127.0.0.1:${address.port}`;
      const saved = await app.inject({
        method: 'POST', url: '/api/listeners', headers: managementHeaders,
        payload: {
        ...activeListener('ergo-burst', ['a', 'b', 'c'].map((id) => ({
          ...endpoint(id, `${url}/${id}`), transactionSubmissionEnabled: true,
        }))),
        blockchain: 'ergo', quorum: 2, timeoutMs: 5000,
        },
      });
      if (saved.statusCode !== 200) {throw new Error(saved.body);}
      const call = () => app.inject({ url: '/rest/ergo-burst/blocks/chainSlice?fromHeight=1&toHeight=2' });
      const first = call().then((response) => response);
      await arrived;
      const second = call().then((response) => response);
      try {
        let queued = 0;
        for (let attempt = 0; attempt < 100 && queued < 4; attempt++) {
          const metrics = await app.inject({ url: '/api/metrics', headers: managementHeaders });
          queued = metrics.json().upstream.queued;
          if (queued < 4) {await new Promise<void>((resolve) => setImmediate(resolve));}
        }
        expect(queued).toBe(4);
        const overloaded = await call();
        expect(overloaded.statusCode).toBe(502);
        const record = monitoringStore.history('ergo-burst')[0];
        expect(record.details?.outcomes).toEqual(expect.arrayContaining([
          expect.objectContaining({ status: 'not-dispatched', failureKind: 'queue-full', contacted: false }),
        ]));
        expect(record.details?.outcomes).toHaveLength(3);
        expect(record.details?.outcomes.every((outcome) => outcome.failureKind === 'queue-full')).toBe(true);
        expect(monitoringStore.providerHealth('ergo-burst')).toEqual([]);
      } finally {
        release();
      }
      expect((await first).statusCode).toBe(200);
      expect((await second).statusCode).toBe(200);
      expect((await call()).statusCode).toBe(200);
      const metrics = await app.inject({ url: '/api/metrics', headers: managementHeaders });
      expect(metrics.json().upstream).toMatchObject({ active: 0, queued: 0 });
  });

  it.each([
    ['info', '/info'],
    ['structural read', '/blocks/chainSlice?fromHeight=1&toHeight=2'],
  ])('cancels the upstream %s request when the client disconnects', async (_name, path) => {
    let started!: () => void;
    let closed!: () => void;
    const upstreamStarted = new Promise<void>((resolve) => { started = resolve; });
    const upstreamClosed = new Promise<void>((resolve) => { closed = resolve; });
    const server = createServer((_request, response) => {
      response.once('close', closed);
      started();
    });
    upstreams.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('Expected TCP address');}
    await saveListener({
      ...activeListener('ergo-cancel', [{
        ...endpoint('node', `http://127.0.0.1:${address.port}`), transactionSubmissionEnabled: true,
      } as UpstreamEndpoint]),
      blockchain: 'ergo', quorum: 1,
    } as RpcListener);
    const gatewayUrl = await app.listen({ port: 0, host: '127.0.0.1' });
    const request = httpRequest(`${gatewayUrl}/rest/ergo-cancel${path}`);
    request.on('error', () => undefined);
    request.end();
    await upstreamStarted;
    request.destroy();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        upstreamClosed,
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Upstream was not cancelled')), 1000);
        }),
      ]);
    } finally {
      if (timeout) {clearTimeout(timeout);}
    }
  });

  it('records redacted REST URLs for successful, failed and forwarded requests with diagnostics disabled', async () => {
    await app.close();
    const monitoringStore = new InMemoryMonitoringStore();
    app = createApp({
      repository, monitoringStore,
      config: {
        logLevel: 'silent',
        managementApi: { bearerToken: 'test-secret-token-12345678901234567890', allowPrivateUpstreams: true },
      },
    });
    let status = 200;
    const calls: string[] = [];
    const server = createServer((request, response) => {
      calls.push(request.url ?? '');
      response.statusCode = status;
      response.end('{"ok":true}');
    });
    upstreams.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('Expected TCP address');}
    await saveListener({
      ...activeListener('ergo-urls', [{
        ...endpoint('a', `http://127.0.0.1:${address.port}/private-api-token?api_key=query-secret`),
        authentication: { type: 'bearer', token: 'bearer-secret' },
        transactionSubmissionEnabled: true,
      } as UpstreamEndpoint]),
      blockchain: 'ergo', quorum: 1, diagnosticResponses: false,
    } as RpcListener);
    const incoming = '/rest/ergo-urls/%62locks/chainSlice?toHeight=%31%30%32&fromHeight=100';
    expect((await app.inject({ url: incoming })).statusCode).toBe(200);
    status = 500;
    expect((await app.inject({ url: incoming })).statusCode).toBe(502);
    status = 200;
    expect((await app.inject({
      method: 'POST', url: '/rest/ergo-urls/transactions',
      headers: { 'content-type': 'application/json' }, payload: '{"id":"signed"}',
    })).statusCode).toBe(200);
    status = 500;
    expect((await app.inject({
      method: 'POST', url: '/rest/ergo-urls/transactions',
      headers: { 'content-type': 'application/json' }, payload: '{"id":"signed"}',
    })).statusCode).toBe(500);
    expect(calls).toEqual([
      '/private-api-token/blocks/chainSlice?api_key=query-secret&fromHeight=100&toHeight=102',
      '/private-api-token/blocks/chainSlice?api_key=query-secret&fromHeight=100&toHeight=102',
      '/private-api-token/transactions?api_key=query-secret',
      '/private-api-token/transactions?api_key=query-secret',
    ]);
    const history = monitoringStore.history('ergo-urls');
    for (const record of history.slice(0, 2)) {
      expect(record.details).toMatchObject({
        restRequest: { method: 'POST', incomingPath: '/rest/[redacted]/transactions' },
        outcomes: [{ upstreamUrls: [`http://[redacted]:${address.port}/[redacted]/transactions?[redacted]`] }],
      });
    }
    for (const record of history.slice(2)) {
      expect(record.details).toMatchObject({
        restRequest: { method: 'GET', incomingPath: '/rest/[redacted]/%62locks/chainSlice?toHeight=%31%30%32&fromHeight=100' },
        consensus: { strategy: 'rest-structural-quorum' },
        outcomes: [{ upstreamUrls: [`http://[redacted]:${address.port}/[redacted]/blocks/chainSlice?[redacted]&fromHeight=100&toHeight=102`] }],
      });
    }
    expect(history.map((record) => record.outcome)).toEqual(['failed', 'success', 'failed', 'success']);
    expect(JSON.stringify(history)).not.toMatch(/private-api-token|query-secret|bearer-secret|127\.0\.0\.1/);
    expect(monitoringStore.diagnostics('ergo-urls', history[2].id).status).toBe('disabled');
    const historyApi = await app.inject({
      url: '/api/listeners/ergo-urls/history', headers: managementHeaders,
    });
    expect(historyApi.statusCode).toBe(200);
    expect(historyApi.json().records[2].details).toEqual(history[2].details);
  });

  it('records each redacted URL actually attempted when a provider redirects', async () => {
    await app.close();
    const monitoringStore = new InMemoryMonitoringStore();
    app = createApp({
      repository, monitoringStore,
      config: {
        logLevel: 'silent',
        managementApi: { bearerToken: 'test-secret-token-12345678901234567890', allowPrivateUpstreams: true },
      },
    });
    const calls: string[] = [];
    const server = createServer((request, response) => {
      calls.push(request.url ?? '');
      if (request.url === '/info') {
        response.writeHead(302, { location: '/private-redirect?key=redirect-secret' });
        response.end();
      } else {
        response.end('{"fullHeight":100}');
      }
    });
    upstreams.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {throw new Error('Expected TCP address');}
    await saveListener({
      ...activeListener('ergo-redirect', [{
        ...endpoint('a', `http://127.0.0.1:${address.port}`), transactionSubmissionEnabled: true,
      } as UpstreamEndpoint]),
      blockchain: 'ergo', quorum: 1,
    } as RpcListener);
    expect((await app.inject({ url: '/rest/ergo-redirect/info' })).statusCode).toBe(200);
    expect(calls).toEqual(['/info', '/private-redirect?key=redirect-secret']);
    const record = monitoringStore.history('ergo-redirect')[0];
    expect(record.details?.outcomes[0].upstreamUrls).toEqual([
      `http://[redacted]:${address.port}/info`,
      `http://[redacted]:${address.port}/[redacted]?[redacted]`,
    ]);
    expect(JSON.stringify(record)).not.toMatch(/redirect-secret|private-redirect/);
  });

  it('sends proof requests to the full proof path in production and Playground', async () => {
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
    const server = createServer((request, response) => {
      calls.push(request.url ?? '');
      response.setHeader('content-type', 'application/json');
      response.end('{"proof":"example"}');
    });
    upstreams.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Expected TCP address');
    }
    await saveListener({
      ...activeListener('ergo-proof', [{
        ...endpoint('node', `http://127.0.0.1:${address.port}`),
        transactionSubmissionEnabled: true,
      } as UpstreamEndpoint]),
      blockchain: 'ergo',
      quorum: 1,
    } as RpcListener);
    const headerId = 'a'.repeat(64);
    const txId = 'b'.repeat(64);
    const path = `/blocks/${headerId}/proofFor/${txId}`;
    expect((await app.inject({ url: `/rest/ergo-proof${path}` })).statusCode).toBe(200);
    expect((await app.inject({ url: `/ergo/ergo-proof${path}` })).statusCode).toBe(404);
    const result = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/execute',
      headers: managementHeaders,
      payload: {
        listenerId: 'ergo-proof',
        providerIds: ['node'],
        testCases: [{
          id: 'proof',
          request: {
            restOperationId: 'getProofForTx',
            pathParameters: { headerId, txId },
            queryParameters: {},
          },
        }],
      },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().results[0].providerOutcomes[0].status).toBe('success');
    expect(calls).toEqual([path, path]);
  });

  it('uses lossless structural quorum for Ergo REST reads and never forwards on disagreement', async () => {
    const largeNumberBody = '{"height":9223372036854775807}';
    const matching = await Promise.all([
      startUpstream(() => ({ body: largeNumberBody })),
      startUpstream(() => ({ body: largeNumberBody })),
    ]);
    const differing = await startUpstream(() => ({
      body: '{"height":9223372036854775806}',
    }));
    await saveListener({
      ...activeListener('ergo-rest', [
        { ...endpoint('a', matching[0]), transactionSubmissionEnabled: true } as UpstreamEndpoint,
        { ...endpoint('b', matching[1]), transactionSubmissionEnabled: true } as UpstreamEndpoint,
        { ...endpoint('c', differing), transactionSubmissionEnabled: true } as UpstreamEndpoint,
      ]),
      blockchain: 'ergo',
      quorum: 2,
    } as RpcListener);

    const accepted = await app.inject({ url: '/rest/ergo-rest/blocks/chainSlice' });
    expect(accepted.statusCode).toBe(200);
    expect(accepted.body).toBe(largeNumberBody);

    await saveListener({
      ...activeListener('ergo-rest', [
        { ...endpoint('a', matching[0]), transactionSubmissionEnabled: true } as UpstreamEndpoint,
        { ...endpoint('c', differing), transactionSubmissionEnabled: true } as UpstreamEndpoint,
      ]),
      blockchain: 'ergo',
      quorum: 2,
    } as RpcListener);
    const rejected = await app.inject({ url: '/rest/ergo-rest/blocks/chainSlice' });
    expect(rejected.statusCode).toBe(502);
    expect(rejected.json()).toMatchObject({
      error: 'Quorum verification failed',
      required: 2,
      agreeing: 0,
    });
  });

  it('round-robins signed Ergo transactions across eligible providers without fallback', async () => {
    const signedTransaction = '{"id":"signed","inputs":[],"dataInputs":[]}';
    let targetCalls = 0;
    let alternateCalls = 0;
    let forwardedBody = '';
    const target = await startUpstream((_request, _headers, body) => {
      targetCalls++;
      forwardedBody = body;
      return { body: '{"id":"accepted"}' };
    });
    const alternate = await startUpstream(() => {
      alternateCalls++;
      return { status: 503, body: '{"error":"temporarily unavailable"}' };
    });
    const listener = {
      ...activeListener('ergo-submit', [
        {
          ...endpoint('target', target),
          transactionSubmissionEnabled: true,
        } as UpstreamEndpoint,
        {
          ...endpoint('alternate', alternate),
          transactionSubmissionEnabled: true,
        } as UpstreamEndpoint,
      ]),
      blockchain: 'ergo',
      quorum: 2,
    } as RpcListener;
    await saveListener(listener);
    const configuredListener = await app.inject({
      url: '/api/listeners/ergo-submit',
      headers: managementHeaders,
    });
    expect(configuredListener.json()).not.toHaveProperty('submissionProviderId');
    expect(configuredListener.json().endpoints).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'target', transactionSubmissionEnabled: true }),
        expect.objectContaining({ id: 'alternate', transactionSubmissionEnabled: true }),
      ]),
    );

    const success = await app.inject({
      method: 'POST',
      url: '/rest/ergo-submit/transactions',
      headers: { 'content-type': 'application/json' },
      payload: signedTransaction,
    });
    expect(success.statusCode).toBe(200);
    expect(success.headers['x-quorumgate-execution-mode']).toBe('single-provider-forwarded');
    expect(forwardedBody).toBe(signedTransaction);
    expect(targetCalls).toBe(1);
    expect(alternateCalls).toBe(0);

    const failure = await app.inject({
      method: 'POST',
      url: '/rest/ergo-submit/transactions',
      headers: { 'content-type': 'application/json' },
      payload: signedTransaction,
    });
    expect(failure.statusCode).toBe(503);
    expect(failure.headers['x-quorumgate-execution-mode']).toBe('single-provider-forwarded');
    expect(targetCalls).toBe(1);
    expect(alternateCalls).toBe(1);
  });

  it('requires an enabled Ergo submission endpoint and migrates legacy listener selection', async () => {
    const url = await startUpstream(() => ({ body: '{}' }));
    const invalid = await app.inject({
      method: 'POST',
      url: '/api/listeners',
      headers: managementHeaders,
      payload: {
        ...activeListener('ergo-no-submit', [endpoint('node', url)]),
        blockchain: 'ergo',
      },
    });

    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toContain(
      'Enable transaction submission on at least one enabled Ergo endpoint',
    );

    await saveListener({
      ...activeListener('ergo-legacy-submit', [endpoint('node', url)]),
      blockchain: 'ergo',
      submissionProviderId: 'node',
    } as RpcListener & { submissionProviderId: string });
    const migrated = await app.inject({
      url: '/api/listeners/ergo-legacy-submit',
      headers: managementHeaders,
    });
    expect(migrated.statusCode).toBe(200);
    expect(migrated.json()).not.toHaveProperty('submissionProviderId');
    expect(migrated.json().endpoints[0]).toMatchObject({
      id: 'node',
      transactionSubmissionEnabled: true,
    });
  });

  it('tests Ergo endpoints and discovers REST Playground requests from node information', async () => {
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
      let infoBody = '{"fullHeight":1000,"large":9223372036854775807}';
      let examplesAvailable = true;
      const txId = 'a'.repeat(64);
      const boxId = 'c'.repeat(64);
      const tokenId = 'd'.repeat(64);
      const sampleTransaction = {
        id: '00'.repeat(32),
        inputs: [{
          boxId: 'aa'.repeat(32),
          spendingProof: { proofBytes: 'abcd', extension: {} },
        }],
        dataInputs: [],
        outputs: [{
          boxId, transactionId: '00'.repeat(32), index: 0,
          ergoTree: '080100', creationHeight: 700,
          value: '9223372036854775807',
          assets: [{ tokenId, amount: '1' }],
          additionalRegisters: { R4: '0e00' },
        }],
      };
      const expectedBytes = Buffer.from(serializeTransaction(sampleTransaction).toBytes()).toString('hex');
      const poolId = deserializeTransaction<typeof sampleTransaction>(Buffer.from(expectedBytes, 'hex')).id;
      sampleTransaction.id = poolId;
      const poolTransaction = JSON.stringify(sampleTransaction)
        .replace('"9223372036854775807"', '9223372036854775807');
      let checkedBytes = '';
      const server = createServer((request, response) => {
        calls.push(`${request.method} ${request.url}`);
        response.setHeader('content-type', 'application/json');
        if (request.url === '/transactions/checkBytes' && request.method === 'POST') {
          request.on('data', (chunk) => { checkedBytes += chunk.toString(); });
          request.on('end', () => response.end(JSON.stringify(poolId)));
        } else if (request.url === '/info') {
          response.end(infoBody);
        } else if (request.url === '/blocks/at/700') {
          response.end('["header123"]');
        } else if (request.url === '/blocks/header123/transactions') {
          response.end(examplesAvailable
            ? `{"transactions":[{"id":"${txId}","outputs":[]}]}`
            : '{"transactions":[]}');
        } else if (request.url === '/transactions/unconfirmed') {
          response.end(examplesAvailable ? `[${poolTransaction}]` : '[]');
        } else if (request.url?.startsWith('/utils/rawToAddress/')) {
          if (examplesAvailable) {
            response.end('"example-address-from-node"');
          } else {
            response.statusCode = 500;
            response.end('{"detail":"unavailable"}');
          }
        } else {
          response.statusCode = 404;
          response.end('{}');
        }
      });
      upstreams.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') {
        throw new Error('Expected TCP address');
      }
      await saveListener({
        ...activeListener('ergo-discovery', [{
          ...endpoint('node', `http://127.0.0.1:${address.port}`),
          transactionSubmissionEnabled: true,
        } as UpstreamEndpoint]),
        blockchain: 'ergo',
      } as RpcListener);
      const tested = await app.inject({
        method: 'POST',
        url: '/api/listeners/ergo-discovery/endpoints/node/test',
        headers: managementHeaders,
      });
      expect(tested.statusCode).toBe(200);
      expect(tested.json()).toMatchObject({ endpointId: 'node', success: true });

      const discovery = await app.inject({
        method: 'POST',
        url: '/api/developer/playground/discover',
        headers: managementHeaders,
        payload: { listenerId: 'ergo-discovery', providerIds: ['node'] },
      });
      expect(discovery.statusCode).toBe(200);
      expect(discovery.json().discovery).toMatchObject({
        currentHeight: 1000,
        referenceHeight: 700,
        blockHash: 'header123',
      });
      expect(discovery.json().testCases).toEqual(expect.arrayContaining([
        expect.objectContaining({
          method: 'GET /blocks/{headerId}',
          request: expect.objectContaining({ pathParameters: { headerId: 'header123' } }),
        }),
        expect.objectContaining({
          method: 'GET /blocks/chainSlice',
          request: expect.objectContaining({ queryParameters: { fromHeight: '700', toHeight: '700' } }),
        }),
        expect.objectContaining({
          method: 'GET /blocks/modifier/{modifierId}',
          request: expect.objectContaining({ pathParameters: { modifierId: 'header123' } }),
        }),
        expect.objectContaining({
          method: 'GET /blocks/lastHeaders/{count}',
          request: expect.objectContaining({ pathParameters: { count: '1' } }),
        }),
        expect.objectContaining({
          method: 'POST /blocks/headerIds',
          request: expect.objectContaining({ body: '["header123"]' }),
        }),
        expect.objectContaining({
          method: 'GET /blocks/{headerId}/proofFor/{txId}',
          request: expect.objectContaining({ pathParameters: { headerId: 'header123', txId } }),
        }),
        expect.objectContaining({
          method: 'POST /transactions/check',
          request: expect.objectContaining({ body: poolTransaction }),
        }),
        expect.objectContaining({
          method: 'GET /transactions/unconfirmed/byTransactionId/{txId}',
          request: expect.objectContaining({ pathParameters: { txId: poolId } }),
        }),
        expect.objectContaining({
          method: 'GET /utxo/byId/{boxId}',
          request: expect.objectContaining({ pathParameters: { boxId } }),
        }),
        expect.objectContaining({
          method: 'GET /blockchain/token/byId/{tokenId}',
          request: expect.objectContaining({ pathParameters: { tokenId } }),
        }),
        expect.objectContaining({
          method: 'POST /transactions/unconfirmed/outputs/byRegisters',
          request: expect.objectContaining({ body: '{"R4":"0e00"}' }),
        }),
        expect.objectContaining({
          method: 'POST /blockchain/balance',
          request: expect.objectContaining({ body: '"example-address-from-node"' }),
        }),
        expect.objectContaining({
          method: 'POST /transactions/checkBytes',
          request: expect.objectContaining({ body: JSON.stringify(expectedBytes) }),
        }),
        expect.objectContaining({
          method: 'POST /utils/ergoTreeToAddress',
          request: expect.objectContaining({ body: expect.stringContaining('100204a00b') }),
        }),
      ]));
      expect(calls).toHaveLength(6);
      expect(calls).toEqual(expect.arrayContaining([
        'GET /info', 'GET /blocks/at/700', 'GET /blocks/header123/transactions',
        'GET /transactions/unconfirmed',
        expect.stringMatching(/^GET \/utils\/rawToAddress\//),
      ]));
      const checkBytesCase = discovery.json().testCases.find(
        (testCase: { method: string }) => testCase.method === 'POST /transactions/checkBytes',
      );
      const checkBytes = await app.inject({
        method: 'POST',
        url: '/api/developer/playground/execute',
        headers: managementHeaders,
        payload: {
          listenerId: 'ergo-discovery', providerIds: ['node'],
          testCases: [{ id: checkBytesCase.id, request: checkBytesCase.request }],
        },
      });
      expect(checkBytes.json().results[0].providerOutcomes[0]).toMatchObject({
        contacted: true, httpStatus: 200, rawResponse: JSON.stringify(poolId),
      });
      expect(checkedBytes).toBe(JSON.stringify(expectedBytes));
      examplesAvailable = false;
      const noExamples = await app.inject({
        method: 'POST',
        url: '/api/developer/playground/discover',
        headers: managementHeaders,
        payload: { listenerId: 'ergo-discovery', providerIds: ['node'] },
      });
      expect(noExamples.statusCode).toBe(200);
      expect(noExamples.json().discovery.exampleWarnings).toEqual(expect.arrayContaining([
        'No unconfirmed transaction was available for examples.',
        'No example address was available.',
      ]));
      const placeholder = noExamples.json().testCases.find(
        (testCase: { method: string }) => testCase.method === 'GET /utxo/byId/{boxId}',
      );
      expect(placeholder).toMatchObject({
        inputNote: expect.stringContaining('boxId'),
        request: { pathParameters: { boxId: '0'.repeat(64) } },
      });
      expect(placeholder).not.toHaveProperty('unavailableReason');
      const placeholderResult = await app.inject({
        method: 'POST',
        url: '/api/developer/playground/execute',
        headers: managementHeaders,
        payload: {
          listenerId: 'ergo-discovery', providerIds: ['node'],
          testCases: [{ id: placeholder.id, request: placeholder.request }],
        },
      });
      expect(placeholderResult.json().results[0].providerOutcomes[0]).toMatchObject({
        contacted: true, httpStatus: 404,
      });
      expect(calls).toContain(`GET /utxo/byId/${'0'.repeat(64)}`);
      infoBody = '[]';
      const badTest = await app.inject({
        method: 'POST',
        url: '/api/listeners/ergo-discovery/endpoints/node/test',
        headers: managementHeaders,
      });
      expect(badTest.statusCode).toBe(200);
      expect(badTest.json()).toMatchObject({
        success: false,
        error: 'Ergo /info response must be a JSON object',
      });
      const badDiscovery = await app.inject({
        method: 'POST',
        url: '/api/developer/playground/discover',
        headers: managementHeaders,
        payload: { listenerId: 'ergo-discovery', providerIds: ['node'] },
      });
      expect(badDiscovery.statusCode).toBe(502);
      expect(badDiscovery.json().error).toContain('valid Ergo full height');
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
    ).toMatchObject([{ endpointId: 'a', lastError: null, lastLatencyMs: expect.any(Number) }]);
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
    expect((await app.inject('/api/developer/playground/status')).statusCode).toBe(401);
    expect(BSC_PLAYGROUND_METHOD_ALLOWLIST.has('eth_sendRawTransaction')).toBe(false);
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

    expect((await app.inject('/api/developer/playground/status')).statusCode).toBe(401);
    const authorized = await app.inject({
      url: '/api/developer/playground/status',
      headers: {
        authorization: 'Bearer test-secret-token-12345678901234567890',
      },
    });
    expect(authorized.statusCode).toBe(200);
    expect(authorized.json().developerMode).toBe(true);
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
          if (request.method === 'eth_getBlockByNumber' && request.params[0] === '0xf4628') {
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
            request.method === 'eth_getBlockByHash' || request.params[0] === '0x2bc';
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
          result = filter.topics ? [] : [{ blockHash: recentHash, address, topics: [topic] }];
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
      activeListener('beta-playground', [endpoint('a', providerA), endpoint('b', providerB)]),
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
      .testCases.find((item: { id: string }) => item.id === 'nonexistent-block-number');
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
      expect(execution.json().results[0].request.params).toEqual(['0xf4628', false]);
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
        .testCases.find((item: { id: string }) => item.id === 'nonexistent-block-number').request
        .params,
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
      activeListener('playground', [endpoint('a', providerA), endpoint('b', providerB)]),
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

  it('tests Ergo REST operations through production quorum without forwarding submissions', async () => {
    await app.close();
    const monitoringStore = new InMemoryMonitoringStore();
    app = createApp({
      repository,
      monitoringStore,
      config: {
        logLevel: 'silent',
        developerMode: true,
        managementApi: {
          bearerToken: 'test-secret-token-12345678901234567890',
          allowPrivateUpstreams: true,
        },
      },
    });
    const calls: Array<{ provider: number; method?: string; url?: string; body: string }> = [];
    const urls = await Promise.all([0, 1, 2].map(async (provider) => {
      const server = createServer((request, response) => {
        const chunks: Buffer[] = [];
        request.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        request.on('end', () => {
          calls.push({
            provider, method: request.method, url: request.url,
            body: Buffer.concat(chunks).toString(),
          });
          response.setHeader('content-type', 'application/json');
          if (request.url?.startsWith('/utxo/byId/')) {
            response.statusCode = 404;
            response.end('{"reason":"not found"}');
          } else if (request.url === '/transactions/unconfirmed/tx') {
            response.statusCode = 200;
            response.end();
          } else if (request.url?.startsWith('/blocks/chainSlice')) {
            response.end(provider === 2 ? '[{"height":9}]' : '[{"height":7}]');
          } else if (request.url === '/utils/hash/blake2b') {
            response.end('"hash"');
          } else {
            response.end(JSON.stringify({ value: provider }));
          }
        });
      });
      upstreams.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP address');
      return `http://127.0.0.1:${address.port}`;
    }));
    await saveListener({
      ...activeListener('ergo-production', urls.map((url, index) => ({
        ...endpoint(String(index), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', quorum: 2,
    } as RpcListener);
    const makeRequest = (restOperationId: string, extra: Record<string, unknown> = {}) => ({
      method: 'REST', restOperationId, pathParameters: {}, queryParameters: {}, ...extra,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/developer/playground/test-production',
      headers: managementHeaders,
      payload: {
        listenerId: 'ergo-production',
        testCases: [
          { id: 'matching', request: makeRequest('getChainSlice', { queryParameters: { fromHeight: '7', toHeight: '8' } }) },
          { id: 'not-found', request: makeRequest('getBoxById', { pathParameters: { boxId: '0'.repeat(64) } }) },
          { id: 'head', request: makeRequest('checkUnconfirmedTransaction', { pathParameters: { txId: 'tx' } }) },
          { id: 'post', request: makeRequest('hashBlake2b', { body: '"hello"' }) },
          { id: 'disagreement', request: makeRequest('getHeaderIds') },
          { id: 'forward', request: makeRequest('sendTransaction', { body: '{}' }) },
          { id: 'invalid', request: makeRequest('getBoxById', { pathParameters: { boxId: 'x/y' } }) },
        ],
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().results).toMatchObject([
      { testCaseId: 'matching', status: 'accepted', httpStatus: 200, rawResponse: '[{"height":7}]' },
      { testCaseId: 'not-found', status: 'accepted', httpStatus: 404 },
      { testCaseId: 'head', status: 'accepted', httpStatus: 200, rawResponse: '' },
      { testCaseId: 'post', status: 'accepted', httpStatus: 200, rawResponse: '"hash"' },
      { testCaseId: 'disagreement', status: 'rejected', httpStatus: 502 },
      { testCaseId: 'forward', status: 'failed', transportError: 'Unsupported or forwarding-only Ergo operation' },
      { testCaseId: 'invalid', status: 'failed', transportError: 'Invalid Ergo REST path, query, or request body' },
    ]);
    const results = response.json().results;
    expect(results[0].providerResponses).toContainEqual({ endpointId: '0', size: 14, body: '[{"height":7}]' });
    expect(results[0].executedPath).toMatch(/^\/rest\/[^/]+\/blocks\/chainSlice\?fromHeight=7&toHeight=8$/);
    expect(results[0].analysis).toMatchObject({
      groups: expect.arrayContaining([
        expect.objectContaining({ endpointIds: expect.arrayContaining(['0', '1']), count: 2 }),
      ]),
      consensus: { requiredQuorum: 2, decision: 'accepted' },
      providers: expect.arrayContaining([
        expect.objectContaining({ endpointId: '0', status: 'valid', httpStatus: 200 }),
      ]),
    });
    expect(results[4].analysis).toMatchObject({
      groups: expect.arrayContaining([
        expect.objectContaining({ endpointIds: ['0'], count: 1 }),
        expect.objectContaining({ endpointIds: ['1'], count: 1 }),
        expect.objectContaining({ endpointIds: ['2'], count: 1 }),
      ]),
      consensus: { requiredQuorum: 2, decision: 'rejected' },
    });
    expect(results[4].analysis.providers).toHaveLength(3);
    expect(results[5].analysis).toBeUndefined();
    expect(JSON.stringify(results[4].analysis)).not.toContain('127.0.0.1');
    expect(JSON.stringify(results[4].analysis)).not.toContain('"value"');
    expect(calls.filter((call) => call.url?.startsWith('/blocks/chainSlice'))).toHaveLength(3);
    expect(calls.filter((call) => call.url === '/utils/hash/blake2b'))
      .toEqual(expect.arrayContaining([{ provider: 0, method: 'POST', url: '/utils/hash/blake2b', body: '"hello"' }]));
    expect(calls.some((call) => call.url === '/transactions')).toBe(false);
    expect(calls.filter((call) => call.method === 'HEAD')).toHaveLength(3);
    const monitoring = await app.inject({
      url: '/api/listeners/ergo-production/monitoring', headers: managementHeaders,
    });
    expect(monitoring.json().history).toHaveLength(5);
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
    const progress = await app.inject({
      url: `${progressUrl}?after=0`,
      headers: managementHeaders,
    });
    expect(progress.statusCode).toBe(200);
    expect(progress.headers['cache-control']).toBe('no-store');
    expect(progress.json()).toMatchObject({
      nextOffset: 1,
      results: [{
        testCaseId: 'first', status: 'accepted',
        analysis: {
          groups: [{ endpointIds: ['a'], count: 1 }],
          consensus: { requiredQuorum: 1, decision: 'accepted' },
          providers: [{ endpointId: 'a', status: 'valid', httpStatus: 200 }],
        },
      }],
    });
    const after = await app.inject({
      url: `${progressUrl}?after=1`,
      headers: managementHeaders,
    });
    expect(after.json()).toEqual({ nextOffset: 1, results: [] });
    const invalid = await app.inject({
      url: `${progressUrl}?after=-1`,
      headers: managementHeaders,
    });
    expect(invalid.statusCode).toBe(400);
    expect((await app.inject({ url: progressUrl })).statusCode).toBe(401);
    const final = await pending;
    expect(final.json().results).toHaveLength(2);
    expect((await app.inject({ url: progressUrl, headers: managementHeaders })).statusCode).toBe(
      404,
    );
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
    const [strict, heights, errors, unsupported, invalid] = response.json().results;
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

    const [nullProvider, providerB, providerC, failingProvider] = await Promise.all([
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
    expect(comparison.providerOutcomes.map((item: { status: string }) => item.status)).toContain(
      'null-result',
    );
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
    expect(invalid.providerOutcomes.every((item: { contacted: boolean }) => !item.contacted)).toBe(
      true,
    );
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

  it('keeps API and listener 404s distinct from production dashboard fallbacks', async () => {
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
      for (const url of ['/rest/missing/info', '/ergo/missing/info', '/rest', '/ergo']) {
        expect((await staticApp.inject({ url, headers: { accept: 'text/html' } })).statusCode)
          .toBe(404);
      }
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
    const primaryBody = '{ "jsonrpc" : "2.0", "id": 11, "result": {"b":2,"a":1} }\n';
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
      activeListener('strict', [endpoint('p', primary), endpoint('v1', disagreement)]),
    );
    const failure = await rpc('strict');
    expect(failure.json().error.code).toBe(-32001);
    expect(failure.json().error.data.agreeing).toBe(1);
  });

  it('captures request and response diagnostics for successful RPC and REST requests', async () => {
    let fail = false;
    const url = await startUpstream((request) => ({
      status: fail ? 503 : 200,
      body: request && typeof request === 'object' && 'jsonrpc' in request
        ? '{"jsonrpc":"2.0","id":11,"result":"ok"}'
        : '{"result":"ok"}',
    }));
    await saveListener({
      ...activeListener('diagnostic-rpc', [endpoint('node', url)]),
      diagnosticResponses: true,
    });
    const body = '{"jsonrpc":"2.0","method":"eth_chainId","id":11}';
    const response = await app.inject({
      method: 'POST', url: '/rpc/diagnostic-rpc',
      headers: { 'content-type': 'application/json' }, payload: body,
    });
    expect(response.statusCode).toBe(200);
    const history = await app.inject({ url: '/api/listeners/diagnostic-rpc/history', headers: managementHeaders });
    const record = history.json().records[0];
    const diagnostic = await app.inject({
      url: `/api/listeners/diagnostic-rpc/history/${record.id}/diagnostics`, headers: managementHeaders,
    });
    expect(diagnostic.json()).toMatchObject({
      status: 'available',
      diagnostics: {
        incomingRequest: body,
        outgoingResponse: response.body,
        endpoints: [{ original: response.body }],
      },
    });
    const list = await app.inject({ url: '/api/listeners/diagnostic-rpc/diagnostics', headers: managementHeaders });
    expect(list.json()).toEqual(expect.arrayContaining([expect.objectContaining({ id: record.id })]));

    await saveListener({
      ...activeListener('diagnostic-rest', [{ ...endpoint('node', url), transactionSubmissionEnabled: true } as UpstreamEndpoint]),
      blockchain: 'ergo', quorum: 1, diagnosticResponses: true,
    });
    const rest = await app.inject({ url: '/rest/diagnostic-rest/blocks/chainSlice' });
    expect(rest.statusCode).toBe(200);
    const transaction = '{"id":"signed","inputs":[],"dataInputs":[]}';
    const forwarded = await app.inject({
      method: 'POST', url: '/rest/diagnostic-rest/transactions',
      headers: { 'content-type': 'application/json' }, payload: transaction,
    });
    expect(forwarded.statusCode).toBe(200);
    const restHistory = await app.inject({ url: '/api/listeners/diagnostic-rest/history', headers: managementHeaders });
    const records = restHistory.json().records;
    for (const [index, incoming, outgoing] of [[0, transaction, forwarded.body], [1, undefined, rest.body]] as const) {
      const result = await app.inject({
        url: `/api/listeners/diagnostic-rest/history/${records[index].id}/diagnostics`, headers: managementHeaders,
      });
      expect(result.json()).toMatchObject({
        status: 'available',
        diagnostics: { outgoingResponse: outgoing, endpoints: [{ original: outgoing }] },
      });
      expect(result.json().diagnostics.incomingRequest).toBe(incoming);
    }
    fail = true;
    const rejected = await app.inject({ url: '/rest/diagnostic-rest/blocks/chainSlice' });
    expect(rejected.statusCode).toBe(502);
    const failedHistory = await app.inject({ url: '/api/listeners/diagnostic-rest/history', headers: managementHeaders });
    const failedDiagnostic = await app.inject({
      url: `/api/listeners/diagnostic-rest/history/${failedHistory.json().records[0].id}/diagnostics`,
      headers: managementHeaders,
    });
    expect(failedDiagnostic.json().diagnostics.outgoingResponse).toBe(rejected.body);
    expect(failedDiagnostic.json().diagnostics.endpoints[0].original).toBe('{"result":"ok"}');
  });

  it('records bounded normalized differences for rejected RPC and REST requests only when enabled', async () => {
    const padding = 'x'.repeat(150000);
    let rpcDisagree = true;
    const rpcUrls = await Promise.all(['0xaaa', '0xbbb'].map((hash, index) =>
      startUpstream(() => ({ body: JSON.stringify({
        jsonrpc: '2.0', id: 11,
        result: { hash: rpcDisagree ? hash : '0xaaa', size: String(index), padding },
      }) })),
    ));
    await saveListener({
      ...activeListener('large-rpc', rpcUrls.map((url, i) => endpoint(String(i), url))), diagnosticResponses: true,
    });
    const request = () => app.inject({
      method: 'POST', url: '/rpc/large-rpc',
      headers: { 'content-type': 'application/json' },
      payload: '{"jsonrpc":"2.0","method":"eth_getBlockByNumber","params":["0x1",true],"id":11}',
    });
    expect((await request()).json().error.code).toBe(-32001);
    const history = await app.inject({ url: '/api/listeners/large-rpc/history', headers: managementHeaders });
    const diagnostic = await app.inject({
      url: `/api/listeners/large-rpc/history/${history.json().records[0].id}/diagnostics`, headers: managementHeaders,
    });
    expect(diagnostic.json().diagnostics.structuralDifferences).toEqual({
      baselineGroup: 1, truncated: false,
      differences: [{ group: 2, path: '$["result"]["hash"]', baseline: '"0xaaa"', value: '"0xbbb"' }],
    });
    expect(diagnostic.body).not.toContain(padding);

    rpcDisagree = false;
    expect((await request()).json().result.hash).toBe('0xaaa');
    const successHistory = await app.inject({ url: '/api/listeners/large-rpc/history', headers: managementHeaders });
    const successDiagnostic = await app.inject({
      url: `/api/listeners/large-rpc/history/${successHistory.json().records[0].id}/diagnostics`, headers: managementHeaders,
    });
    expect(successDiagnostic.json().diagnostics.structuralDifferences).toBeUndefined();
    rpcDisagree = true;

    const updated = await app.inject({
      method: 'PUT', url: '/api/listeners/large-rpc', headers: managementHeaders,
      payload: { ...activeListener('large-rpc', rpcUrls.map((url, i) => endpoint(String(i), url))),
        diagnosticResponses: false },
    });
    expect(updated.statusCode).toBe(200);
    expect((await request()).json().error.code).toBe(-32001);
    const disabledHistory = await app.inject({ url: '/api/listeners/large-rpc/history', headers: managementHeaders });
    const disabled = await app.inject({
      url: `/api/listeners/large-rpc/history/${disabledHistory.json().records[0].id}/diagnostics`, headers: managementHeaders,
    });
    expect(disabled.json().status).toBe('disabled');

    const restUrls = await Promise.all(['9223372036854775807', '9223372036854775808'].map((value) =>
      startUpstream(() => ({ body: `{"padding":"${padding}","value":${value}}` })),
    ));
    await saveListener({
      ...activeListener('large-rest', restUrls.map((url, i) => ({
        ...endpoint(String(i), url), transactionSubmissionEnabled: true,
      }))),
      blockchain: 'ergo', diagnosticResponses: true,
    } as RpcListener);
    expect((await app.inject({ url: '/rest/large-rest/blocks/chainSlice' })).statusCode).toBe(502);
    const restHistory = await app.inject({ url: '/api/listeners/large-rest/history', headers: managementHeaders });
    const restDiagnostic = await app.inject({
      url: `/api/listeners/large-rest/history/${restHistory.json().records[0].id}/diagnostics`, headers: managementHeaders,
    });
    expect(restDiagnostic.json().diagnostics.structuralDifferences).toMatchObject({
      baselineGroup: 1, differences: [
        { group: 2, path: '$["value"]', baseline: '9223372036854775807', value: '9223372036854775808' },
      ],
    });
    expect(restDiagnostic.body).not.toContain(padding);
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
    const single = await post('{"jsonrpc":"2.0","method":"eth_chainId","id":"one"}');
    expect(await single.json()).toEqual({
      jsonrpc: '2.0',
      id: 'one',
      result: '0x38',
    });
    const one = await post('[{"jsonrpc":"2.0","method":"eth_chainId","id":0}]');
    expect(await one.json()).toEqual([{ jsonrpc: '2.0', id: 0, result: '0x38' }]);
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
    expect(responses.map((response) => response.id)).toEqual(['ok', 42, null, null]);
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
    expect((await post('[{"jsonrpc":"2.0","method":"eth_chainId"}]')).statusCode).toBe(204);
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
    expect(responses.map((response: { id: number }) => response.id)).toEqual([0, 1, 2, 3]);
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
      ...activeListener('batch-quorum', [endpoint('a', first), endpoint('b', second)]),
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
    const urls = await Promise.all(sizes.map((size) => startUpstream(makeReply(size))));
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
      payload: '{"jsonrpc":"2.0","method":"eth_getBlockByNumber","params":["0x1b4",true],"id":11}',
    });
    expect(result.json().error).toBeDefined();
    expect(result.json().error.data.agreeing).toBe(2);
  });

  it('waits for BSC height votes and returns the original selected response', async () => {
    const values = ['0x844e7ed', '0x844e7ed', '0x844e7ec', '0x844e7ec', '0x844e7eb'];
    const bodies = values.map((value) => `{ "jsonrpc": "2.0", "id": 11, "result": "${value}" }\n`);
    const urls = await Promise.all(
      bodies.map((body, index) => startUpstream(() => ({ body }), index === 4 ? 120 : 0)),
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
      replies.map((body, index) => startUpstream(() => ({ body }), index === 4 ? 500 : 0)),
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
      replies.map((reply, index) => startUpstream(() => reply, index < 2 ? 0 : 50)),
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
      response.json().every((item: { error: { code: number } }) => item.error.code === -32001),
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
      activeListener('primary-down', [endpoint('p', badPrimary), endpoint('v', validator)]),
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
      bodies.map((body, index) => startUpstream(() => ({ body }), index === 0 ? 80 : 0)),
    );
    const endpoints = urls.map((url, index) => endpoint(String.fromCharCode(97 + index), url));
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
      ...activeListener('majority', [...endpoints.slice(0, 3), endpoint('d', four), endpoints[4]]),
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

        return startUpstream(() => ({ body: index === 0 ? firstBody : otherBody }), delayMs);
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
    await saveListener(activeListener('strict-duplicates', [endpoint('a', url)]));
    const invoke = (payload: string) =>
      app.inject({
        method: 'POST',
        url: '/rpc/strict-duplicates',
        headers: { 'content-type': 'application/json' },
        payload,
      });
    expect(
      (
        await invoke('{"jsonrpc":"2.0","id":11,"method":"eth_chainId","method":"eth_chainId"}')
      ).json().error.code,
    ).toBe(-32700);
    expect(
      (
        await invoke('[{"jsonrpc":"2.0","id":11,"method":"eth_chainId","method":"eth_chainId"}]')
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
    expect(repository.listListeners()[0].endpoints[0]).not.toHaveProperty('role');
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
      const requestBody = '{ "method":"eth_chainId", "jsonrpc":"2.0", "id":11 }';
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
        startUpstream(() => ({ body: '{"jsonrpc":"2.0","id":11,"result":"ok"}' }), 70),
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
      expect(metrics.queueWaitMaxMs).toBeGreaterThanOrEqual(metrics.queueWaitAverageMs);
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
      ...activeListener('timeouts', [endpoint('p', primary), endpoint('v', validator)]),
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
      payload: '{"jsonrpc":"2.0","method":"eth_sendRawTransaction","params":["0xdead"],"id":1}',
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
      activeListener('snapshot', [endpoint('p', primary), endpoint('v', oldValidator)]),
    );

    const request = rpc('snapshot');
    await new Promise((resolve) => setTimeout(resolve, 10));
    await saveListener(
      activeListener('snapshot', [endpoint('p', primary), endpoint('v', newValidator)]),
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
    const read = await app.inject({
      url: '/api/listener-config',
      headers: managementHeaders,
    });
    expect(read.headers['cache-control']).toBe('no-store');
    const snapshot = read.json();
    expect(snapshot.configuration.listeners[0].endpoints[0].authentication).toEqual({
      type: 'basic',
      username: 'name',
      password: 'pass',
    });
    const put = (text: string, revision = snapshot.revision) =>
      app.inject({
        method: 'PUT',
        url: '/api/listener-config',
        headers: managementHeaders,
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
      endpoints: [
        {
          authentication: {
            type: 'basic',
            username: 'name',
            password: 'new-password',
          },
        },
      ],
    });
    expect((await put(JSON.stringify(snapshot.configuration))).statusCode).toBe(409);
    expect(repository.listListeners()[0].name).toBe('Updated');
    expect(
      (await put(JSON.stringify({ version: 2, listeners: [] }), saved.json().revision)).statusCode,
    ).toBe(200);
    expect(repository.listListeners()).toEqual([]);
  });

  it('allows unchanged migrated invalid listeners while editing other configuration', async () => {
    repository.saveListeners([
      {
        ...activeListener('legacy-config', [
          endpoint('a', 'https://a.example'),
          endpoint('b', 'https://b.example'),
        ]),
        quorum: 1,
        blockchain: 'bsc',
      },
    ]);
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
      const read = await migratedApp.inject({
        url: '/api/listener-config',
        headers: managementHeaders,
      });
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
        payload: {
          revision: snapshot.revision,
          text: JSON.stringify(snapshot.configuration),
        },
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
        votes.map((vote, index) => startUpstream(() => reply(vote), delays[index])),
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
      const { body } = await verify('queued', ['X', 'X', 'Y', 'X', 'X'], [20, 20, 20, 20, 20], 2);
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
        const result = respond(body ? JSON.parse(body) : undefined, request.headers, body);
        setTimeout(() => {
          response.statusCode = result.status ?? 200;
          response.setHeader('content-type', 'application/json');
          response.end(result.body);
        }, delayMs);
      });
    });
    upstreams.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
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

function activeListener(slug: string, endpoints: ReturnType<typeof endpoint>[]) {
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
