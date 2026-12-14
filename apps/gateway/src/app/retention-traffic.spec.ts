import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createApp } from './app';
import { GatewayRepository } from './repository';

describe('monitoring under RPC traffic', () => {
  it('authenticates monitoring deletion and preserves listener configuration', async () => {
    const repository = new GatewayRepository(':memory:');
    const listener = {
      id: 'saved',
      slug: 'saved',
      name: 'Saved',
      blockchain: 'bsc' as const,
      enabled: false,
      quorum: 1,
      timeoutMs: 2000,
      endpoints: [],
    };
    repository.saveListeners([listener]);
    repository.recordVerification({
      listenerId: 'saved',
      timestamp: new Date().toISOString(),
      success: true,
      agreeingProviders: 1,
      totalProviders: 1,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 0,
      details: null,
    });
    const token = 'monitoring-test-token-at-least-32-characters';
    const app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        managementApi: { bearerToken: token, allowPrivateUpstreams: true },
      },
    });
    try {
      expect(
        (await app.inject({ method: 'DELETE', url: '/api/monitoring' }))
          .statusCode,
      ).toBe(401);
      const response = await app.inject({
        method: 'DELETE',
        url: '/api/monitoring',
        headers: { authorization: `Bearer ${token}` },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().deleted).toBe(1);
      expect(repository.getHistory('saved', 10)).toHaveLength(0);
      expect(repository.listListeners()).toEqual([listener]);
    } finally {
      await app.close();
      repository.close();
    }
  });

  it('does not write monitoring before the periodic flush and preserves listener configuration', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-traffic-'));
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

    const repository = new GatewayRepository(path);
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
    repository.saveListeners([listener]);
    const app = createApp({
      repository,
      config: {
        logLevel: 'silent',
        monitoringMaxRecords: 100,
        monitoringStorageBudgetBytes: 2 * 1024 * 1024,
        managementApi: { bearerToken: '', allowPrivateUpstreams: true },
      },
    });
    const sizes: number[] = [];
    const used: number[] = [];
    const counts: number[] = [];
    const durations: number[] = [];
    try {
      for (let phase = 0; phase < 3; phase++) {
        for (let index = 0; index < 400; index++) {
          const started = performance.now();
          const response = await app.inject({
            method: 'POST',
            url: '/rpc/traffic',
            payload: {
              jsonrpc: '2.0',
              id: 1,
              method: 'eth_chainId',
              params: [],
            },
          });
          durations.push(performance.now() - started);
          expect(response.statusCode).toBe(200);
          expect(response.json().result).toBe('0x38');
        }
        await new Promise((resolve) => setTimeout(resolve, 1500));
        const walPath = `${path}-wal`;
        sizes.push(
          statSync(path).size +
            (existsSync(walPath) ? statSync(walPath).size : 0),
        );
        used.push(repository.monitoringStorageBytes());
        counts.push(repository.getHistory('traffic', 1000).length);
        expect(counts[phase]).toBeLessThanOrEqual(100);
        expect(used[phase]).toBeLessThanOrEqual(2 * 1024 * 1024);
      }
      expect(sizes[2]).toBeLessThanOrEqual(sizes[1] + 512 * 1024);
      expect(repository.listListeners()).toEqual([listener]);
      expect(
        repository.getPersistentPerformance(
          'hourly',
          { listenerId: 'traffic' },
          {},
          0,
        ).overview.requestDuration.count,
      ).toBe(0);
      expect(
        repository.getPersistentPerformance(
          'daily',
          { listenerId: 'traffic' },
          {},
          0,
        ).overview.requestDuration.count,
      ).toBe(0);
      durations.sort((a, b) => a - b);
      console.info({
        requests: durations.length,
        p95Ms: durations[Math.ceil(durations.length * 0.95) - 1],
        maxMs: durations[durations.length - 1],
        databaseAndWalBytes: sizes,
        usedDatabaseBytes: used,
        historyRecords: counts,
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
