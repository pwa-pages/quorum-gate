import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

import { createApp } from './app';
import { GatewayRepository } from './repository';

describe('oversized legacy monitoring data', () => {
  it('starts and serves RPC without migrating or deleting old payloads', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-legacy-traffic-'));
    const path = join(directory, 'gateway.sqlite');
    const upstream = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        response.setHeader('content-type', 'application/json');
        response.end('{"jsonrpc":"2.0","id":1,"result":"0x38"}');
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, '127.0.0.1', resolve),
    );
    const address = upstream.address();
    if (!address || typeof address === 'string') {
      throw new Error('Upstream did not bind');
    }

    const listener = {
      id: 'traffic',
      slug: 'traffic',
      name: 'Traffic',
      blockchain: 'bsc' as const,
      enabled: true,
      quorum: 1,
      timeoutMs: 2000,
      endpoints: [
        {
          id: 'provider',
          name: 'Provider',
          url: `http://127.0.0.1:${address.port}`,
          enabled: true,
        },
      ],
    };
    const initial = new GatewayRepository(path);
    initial.saveListeners([listener]);
    initial.close();
    const seed = new DatabaseSync(path);
    const insert = seed.prepare(`
      INSERT INTO verification_history(
        listener_id, timestamp, success, agreeing_providers, total_providers,
        duration_ms, timed_out_providers, disagreements, details_json,
        outcome, aggregates_recorded
      ) VALUES ('legacy', ?, 1, 1, 1, 10, 0, 0, ?, 'success', 0)
    `);
    const details = JSON.stringify({
      groups: [],
      outcomes: [],
      agreedResponse: 'x'.repeat(1024 * 1024),
    });
    seed.exec('BEGIN');
    for (let index = 0; index < 32; index++) {
      insert.run(new Date(Date.now() - 2 * 86400000).toISOString(), details);
    }
    seed.exec('COMMIT');
    seed
      .prepare(
        `INSERT INTO provider_health(
        endpoint_id, listener_id, last_success_at, last_error, last_latency_ms
      ) VALUES ('provider', 'traffic', '2000-01-01', NULL, 42)`,
      )
      .run();
    seed.close();
    const initialFileBytes = statSync(path).size;
    const startup = performance.now();
    const repository = new GatewayRepository(path);
    const app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        managementApi: { bearerToken: '', allowPrivateUpstreams: true },
      },
    });
    const startupMs = performance.now() - startup;
    const latencies: number[] = [];
    try {
      for (let index = 0; index < 80; index++) {
        const started = performance.now();
        const response = await app.inject({
          method: 'POST',
          url: '/rpc/traffic',
          payload: { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
        });
        latencies.push(performance.now() - started);
        expect(response.statusCode).toBe(200);
        expect(response.json().result).toBe('0x38');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      const check = new DatabaseSync(path, { readOnly: true });
      try {
        expect(
          check
            .prepare(
              `SELECT count(*) AS count FROM verification_history
           WHERE listener_id = 'legacy' AND details_json = ? AND aggregates_recorded = 0`,
            )
            .get(details)?.count,
        ).toBe(32);
      } finally {
        check.close();
      }
      expect(repository.listListeners()).toEqual([listener]);
      expect(repository.getProviderHealth('traffic')).toEqual([
        {
          endpointId: 'provider',
          lastSuccessAt: '2000-01-01',
          lastError: null,
          lastLatencyMs: 42,
        },
      ]);
      expect(
        repository.getPersistentPerformance(
          'daily',
          { listenerId: 'legacy' },
          {},
          0,
        ).overview.requestDuration.count,
      ).toBe(0);
      latencies.sort((left, right) => left - right);
      expect(latencies[latencies.length - 1]).toBeLessThan(2000);
      console.info({
        legacyRows: 32,
        initialFileBytes,
        startupMs,
        p95RpcMs: latencies[Math.ceil(latencies.length * 0.95) - 1],
        maxRpcMs: latencies[latencies.length - 1],
        usedDatabaseBytesAfter: repository.monitoringStorageBytes(),
      });
    } finally {
      await app.close();
      repository.close();
      upstream.closeAllConnections();
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);
});
