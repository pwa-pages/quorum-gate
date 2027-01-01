import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createApp } from './app';
import { DEFAULT_CONFIG } from './config';
import {
  MonitoringPersistence,
  PENDING_BYTE_LIMIT,
  PENDING_RECORD_LIMIT,
} from './monitoring-persistence';
import {
  InMemoryMonitoringStore,
  type MonitoringEvent,
} from './monitoring-store';
import { GatewayRepository } from './repository';
import { createDiagnostics, type ProviderOutcome } from './diagnostics';

const logger = { error: jest.fn(), warn: jest.fn() };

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
    providers: [
      {
        endpoint: {
          id: 'provider',
          name: 'Provider',
          url: 'https://example.test',
          enabled: true,
        },
        contacted: true,
        status: 'valid',
        latencyMs: 5,
      },
    ],
    ...overrides,
  };
}

function count(db: DatabaseSync, table: string): number {
  return Number(
    db.prepare(`SELECT count(*) AS count FROM ${table}`).get()?.count,
  );
}

function bytesWritten(): number | undefined {
  if (!existsSync('/proc/self/io')) {
    return undefined;
  }
  const match = /^wchar:\s+(\d+)$/m.exec(readFileSync('/proc/self/io', 'utf8'));

  return match ? Number(match[1]) : undefined;
}

describe('periodic monitoring persistence', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('persists queue rejection details without adding a provider performance row', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, DEFAULT_CONFIG, logger);
    try {
      const base = event();
      store.record(event({
        outcome: 'failed',
        providers: [{
          ...base.providers[0], contacted: false, status: 'unavailable',
          failureKind: 'queue-full', error: 'Upstream concurrency queue is full',
        }],
        details: { groups: [], outcomes: [{ endpointId: 'provider', status: 'unavailable' }] },
      }));
      expect(persistence.flush()).toBe(true);
      expect(count(db, 'performance_provider_hourly')).toBe(0);
      expect(count(db, 'performance_hourly')).toBe(1);
      persistence.close();
      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(db, restored, DEFAULT_CONFIG, logger);
      try {
        expect(restored.history('listener')[0].details?.outcomes[0]).toMatchObject({
          status: 'not-dispatched', failureKind: 'queue-full', contacted: false,
        });
      } finally {
        next.close();
      }
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('retains successful request JSON across persistence and restore within the diagnostic limit', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, DEFAULT_CONFIG, logger);
    try {
      const diagnostics = {
        incomingRequest: '{"method":"test"}',
        outgoingResponse: '{"result":9223372036854775807}',
        endpoints: [{ endpointId: 'provider', state: 'completed' as const, original: '{"result":9223372036854775807}' }],
      };
      store.record(event({ diagnostics, diagnosticsEnabled: true }));
      expect(store.diagnostics('listener', 1)).toEqual({ status: 'available', diagnostics });
      expect(persistence.flush()).toBe(true);
      persistence.close();
      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(db, restored, DEFAULT_CONFIG, logger);
      try {
        expect(restored.diagnostics('listener', 1)).toEqual({ status: 'available', diagnostics });
      } finally {
        next.close();
      }
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('compacts diagnostics exceeding the configured storage limit', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, {
      ...DEFAULT_CONFIG, diagnosticMaxBytes: 256,
    }, logger);
    try {
      store.record(event({
        diagnostics: { incomingRequest: JSON.stringify({ value: 'x'.repeat(500) }), endpoints: [] },
        diagnosticsEnabled: true,
      }));
      expect(persistence.flush()).toBe(true);
      const row = db.prepare('SELECT diagnostics_json AS json FROM monitoring_failure_diagnostics').get() as { json: string };
      expect(Buffer.byteLength(row.json)).toBeLessThanOrEqual(256);
      expect(JSON.parse(row.json)).toMatchObject({ format: 'quorumgate-compact-v1', payloadsOmitted: true });
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('persists and restores a precomputed difference after large payloads are omitted', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, DEFAULT_CONFIG, logger);
    try {
      const providers: ProviderOutcome[] = ['9223372036854775807', '9223372036854775808'].map((value, index) => {
        const body = `{"padding":"${'x'.repeat(150000)}","value":${value}}`;
        return {
          endpoint: { id: String(index), name: String(index), url: `https://${index}.example`, enabled: true },
          body, normalized: body, status: 'valid', contacted: true,
        };
      });
      const diagnostics = createDiagnostics(providers, [{ endpointIds: ['0'] }, { endpointIds: ['1'] }],
        [], '{"padding":"' + 'q'.repeat(20000) + '"}', undefined, undefined, true);
      store.record(event({ outcome: 'rejected', providers, diagnostics, diagnosticsEnabled: true }));
      expect(persistence.flush()).toBe(true);
      const row = db.prepare('SELECT diagnostics_json AS json FROM monitoring_failure_diagnostics').get() as { json: string };
      expect(Buffer.byteLength(row.json)).toBeLessThanOrEqual(DEFAULT_CONFIG.diagnosticMaxBytes);
      expect(row.json).not.toContain('x'.repeat(1000));
      expect(JSON.parse(row.json)).toMatchObject({
        format: 'quorumgate-compact-v1', baselineGroup: 1,
        differences: [{ group: 2, path: '$["value"]', baseline: '9223372036854775807', value: '9223372036854775808' }],
      });
      persistence.close();
      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(db, restored, DEFAULT_CONFIG, logger);
      try {
        expect(restored.diagnostics('listener', 1).diagnostics).toMatchObject({
          differences: [{ group: 2, path: '$["value"]', baseline: '9223372036854775807', value: '9223372036854775808' }],
        });
      } finally {
        next.close();
      }
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('persists fair group summaries within the complete diagnostic byte budget', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, { ...DEFAULT_CONFIG, diagnosticMaxBytes: 3000 }, logger);
    try {
      const providers: ProviderOutcome[] = ['a', 'b', 'c', 'd'].map((id, index) => {
        const body = JSON.stringify({ id, height: index, values: Array.from({ length: 60 }, () => id) });
        return { endpoint: { id, name: id, url: `https://${id}.example`, enabled: true },
          body, normalized: body, status: 'valid', contacted: true };
      });
      const diagnostics = createDiagnostics(providers, providers.map(({ endpoint }) => ({ endpointIds: [endpoint.id] })),
        [], undefined, undefined, undefined, true, { maxBytes: 3000 });
      store.record(event({ outcome: 'rejected', providers, diagnostics, diagnosticsEnabled: true }));
      expect(persistence.flush()).toBe(true);
      const row = db.prepare('SELECT diagnostics_json AS json FROM monitoring_failure_diagnostics').get() as { json: string };
      expect(Buffer.byteLength(row.json)).toBeLessThanOrEqual(3000);
      const saved = JSON.parse(row.json);
      expect(new Set(saved.structuralDifferences.differences.map((item: { group: number }) => item.group)))
        .toEqual(new Set([2, 3, 4]));
      expect(saved.structuralDifferences.groupTruncation).toMatchObject({ '2': true, '3': true, '4': true });
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('flushes every 30 seconds, restores memory and does not write duplicates', () => {
    jest.useFakeTimers();
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      store.record(
        event({
          outcome: 'failed', diagnostics: { endpoints: [] },
          details: {
            restRequest: { method: 'GET', incomingPath: '/rest/[redacted]/info' },
            groups: [],
            outcomes: [{ endpointId: 'provider', status: 'invalid', upstreamUrls: ['https://[redacted]/info'] }],
          },
        }),
      );
      expect(count(db, 'monitoring_event_snapshots')).toBe(0);
      jest.advanceTimersByTime(29_999);
      expect(count(db, 'monitoring_event_snapshots')).toBe(0);
      jest.advanceTimersByTime(1);
      expect(count(db, 'monitoring_event_snapshots')).toBe(1);
      jest.advanceTimersByTime(30_000);
      expect(count(db, 'monitoring_event_snapshots')).toBe(1);
      expect(
        db.prepare('SELECT requests FROM performance_hourly').get()?.requests,
      ).toBe(1);
      persistence.close();

      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(
        db,
        restored,
        DEFAULT_CONFIG,
        logger,
      );
      expect(restored.history('listener')[0]).toMatchObject({
        id: 1,
        outcome: 'failed',
        details: {
          restRequest: { method: 'GET', incomingPath: '/rest/[redacted]/info' },
          outcomes: [{ endpointId: 'provider', upstreamUrls: ['https://[redacted]/info'] }],
        },
      });
      expect(restored.providerHealth('listener')[0].endpointId).toBe(
        'provider',
      );
      expect(restored.diagnostics('listener', 1).status).toBe('available');
      expect(
        restored.performance('listener').overview.requestDuration.count,
      ).toBe(1);
      restored.record(event());
      next.close();
      expect(count(db, 'monitoring_event_snapshots')).toBe(2);
      expect(
        db
          .prepare('SELECT SUM(requests) AS requests FROM performance_hourly')
          .get()?.requests,
      ).toBe(2);
    } finally {
      persistence.close();
      db.close();
      jest.useRealTimers();
    }
  });

  it('retains evicted records until a successful transaction and retries without duplicates', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      for (let index = 0; index < 1001; index++) {
        store.record(event({ providers: [] }));
      }
      expect(store.history('listener')).toHaveLength(1000);
      db.exec(`CREATE TRIGGER fail_flush BEFORE INSERT ON monitoring_event_snapshots
        WHEN NEW.id = 2 BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(persistence.flush()).toBe(false);
      expect(count(db, 'monitoring_event_snapshots')).toBe(0);
      expect(persistence.metrics()).toMatchObject({
        pending: 1001,
        persistenceFailures: 1,
      });
      expect(logger.error).toHaveBeenCalled();
      store.record(event({ providers: [] }));
      expect(store.history('listener')[0].id).toBe(1002);
      db.exec('DROP TRIGGER fail_flush');
      expect(persistence.flush()).toBe(true);
      expect(count(db, 'monitoring_event_snapshots')).toBe(1002);
      expect(
        db.prepare('SELECT requests FROM performance_hourly').get()?.requests,
      ).toBe(1002);
      expect(persistence.flush()).toBe(true);
      expect(
        db.prepare('SELECT requests FROM performance_hourly').get()?.requests,
      ).toBe(1002);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('does not restore expired snapshots and advances IDs past them', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      store.record(event());
      persistence.close();
      db.exec(
        "UPDATE monitoring_event_snapshots SET timestamp = '2000-01-01T00:00:00.000Z'",
      );
      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(
        db,
        restored,
        DEFAULT_CONFIG,
        logger,
      );
      expect(restored.history('listener')).toEqual([]);
      restored.record(event());
      expect(restored.history('listener')[0].id).toBe(2);
      next.close();
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('accepts valid retention periods beyond the JavaScript date range', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      {
        ...DEFAULT_CONFIG,
        monitoringRetention: Number.MAX_SAFE_INTEGER,
        hourlyAggregateRetentionDays: Number.MAX_SAFE_INTEGER,
        dailyAggregateRetentionDays: Number.MAX_SAFE_INTEGER,
      },
      logger,
    );
    try {
      store.record(event());
      expect(persistence.flush()).toBe(true);
      expect(count(db, 'monitoring_event_snapshots')).toBe(1);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('restores quieter listeners when a busy listener has more than a global window of records', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      store.record(event({ listenerId: 'quiet', providers: [] }));
      expect(persistence.flush()).toBe(true);
      for (let index = 0; index < 10_000; index++) {
        store.record(event({ listenerId: 'busy', providers: [] }));
      }
      expect(persistence.flush()).toBe(true);
      persistence.close();
      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(
        db,
        restored,
        DEFAULT_CONFIG,
        logger,
      );
      expect(restored.history('quiet')).toHaveLength(1);
      expect(restored.history('busy')).toHaveLength(1000);
      next.close();
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('bounds pending bytes and reports drops without preventing in-memory monitoring', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      store.record(
        event({
          outcome: 'failed',
          diagnostics: {
            endpoints: [],
            incomingRequest: 'x'.repeat(PENDING_BYTE_LIMIT),
          },
        }),
      );
      expect(store.history('listener')).toHaveLength(1);
      expect(persistence.metrics()).toMatchObject({
        pending: 0,
        pendingBytes: 0,
        persistenceDropped: 1,
      });
      expect(logger.warn).toHaveBeenCalled();
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('bounds the number of pending records during a prolonged outage', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      for (let index = 0; index <= PENDING_RECORD_LIMIT; index++) {
        store.record(event({ providers: [] }));
      }
      expect(persistence.metrics()).toMatchObject({
        pending: PENDING_RECORD_LIMIT,
        persistenceDropped: 1,
      });
      expect(store.history('listener')[0].id).toBe(PENDING_RECORD_LIMIT + 1);
      expect(logger.warn).toHaveBeenCalled();
      persistence.clear();
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('clears one listener history and diagnostics across pending data and restarts', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, DEFAULT_CONFIG, logger);
    try {
      store.record(event({ outcome: 'failed', diagnostics: { endpoints: [] } }));
      store.record(event({ listenerId: 'other' }));
      expect(persistence.flush()).toBe(true);
      store.record(event({ outcome: 'failed', diagnostics: { endpoints: [] } }));
      store.record(event({ listenerId: 'other' }));
      persistence.clearHistory('listener');
      expect(store.history('listener')).toEqual([]);
      expect(store.failureDiagnostics('listener')).toEqual([]);
      expect(store.providerHealth('listener')).toHaveLength(1);
      expect(store.history('other')).toHaveLength(2);
      expect(count(db, 'monitoring_event_snapshots')).toBe(2);
      expect(count(db, 'monitoring_failure_diagnostics')).toBe(0);
      expect(count(db, 'performance_hourly')).toBeGreaterThan(0);
      persistence.close();
      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(db, restored, DEFAULT_CONFIG, logger);
      expect(restored.history('listener')).toEqual([]);
      expect(restored.history('other')).toHaveLength(2);
      expect(restored.providerHealth('listener')).toHaveLength(1);
      next.close();
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('retains listener history if a scoped clear fails', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, DEFAULT_CONFIG, logger);
    try {
      store.record(event());
      expect(persistence.flush()).toBe(true);
      db.exec(`CREATE TRIGGER fail_history_clear BEFORE DELETE ON monitoring_failure_diagnostics
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      // The trigger needs a diagnostic row to fire.
      db.prepare(`INSERT INTO monitoring_failure_diagnostics VALUES (1, 'listener', ?, '{}')`)
        .run(new Date().toISOString());
      expect(() => persistence.clearHistory('listener')).toThrow('injected failure');
      expect(store.history('listener')).toHaveLength(1);
      expect(count(db, 'monitoring_event_snapshots')).toBe(1);
      db.exec('DROP TRIGGER fail_history_clear');
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('retains pending history if flushing before a scoped clear fails', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(db, store, DEFAULT_CONFIG, logger);
    try {
      store.record(event());
      db.exec(`CREATE TRIGGER fail_history_flush BEFORE INSERT ON monitoring_event_snapshots
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() => persistence.clearHistory('listener')).toThrow('could not be persisted');
      expect(store.history('listener')).toHaveLength(1);
      expect(persistence.metrics().pending).toBe(1);
      db.exec('DROP TRIGGER fail_history_flush');
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('clears committed and pending state atomically and does not resurrect it', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      store.record(event());
      expect(persistence.flush()).toBe(true);
      store.record(event());
      db.exec(`CREATE TRIGGER fail_clear BEFORE DELETE ON monitoring_event_snapshots
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      expect(() => persistence.clear()).toThrow('injected failure');
      expect(store.history('listener')).toHaveLength(2);
      expect(persistence.metrics().pending).toBe(1);
      db.exec('DROP TRIGGER fail_clear');
      persistence.clear();
      persistence.close();
      const restored = new InMemoryMonitoringStore();
      const next = new MonitoringPersistence(
        db,
        restored,
        DEFAULT_CONFIG,
        logger,
      );
      expect(restored.history('listener')).toEqual([]);
      expect(restored.providerHealth('listener')).toEqual([]);
      expect(count(db, 'performance_hourly')).toBe(0);
      next.close();
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('flushes pending data on application shutdown', async () => {
    const repository = new GatewayRepository(':memory:');
    const monitoringDb = new DatabaseSync(':memory:');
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
    const config = {
      logLevel: 'silent' as const,
      managementApi: { bearerToken: 'test-token', allowPrivateUpstreams: true },
    };
    const app = createApp({ repository, monitoringDatabase: monitoringDb, config });
    const headers = { authorization: 'Bearer test-token' };
    try {
      await app.ready();
      // Exercise the real monitoring sink through the RPC route.
      await app.inject({
        method: 'POST',
        url: '/rpc/listener',
        payload: { jsonrpc: '2.0', id: 1, method: 'invalid_method' },
      });
      expect(count(monitoringDb, 'monitoring_event_snapshots')).toBe(0);
      const livePerformance = await app.inject({
        url: '/api/listeners/listener/performance?granularity=hourly',
        headers,
      });
      expect(livePerformance.json().overview.requestDuration.count).toBe(1);
      await app.close();
      expect(count(monitoringDb, 'monitoring_event_snapshots')).toBe(1);
      const restarted = createApp({ repository, monitoringDatabase: monitoringDb, config });
      try {
        const history = await restarted.inject({
          url: '/api/listeners/listener/monitoring',
          headers,
        });
        expect(history.json().history).toHaveLength(1);
        const restoredPerformance = await restarted.inject({
          url: '/api/listeners/listener/performance?granularity=hourly',
          headers,
        });
        expect(restoredPerformance.json().overview.requestDuration.count).toBe(
          1,
        );
        const historyClear = await restarted.inject({
          method: 'DELETE',
          url: '/api/listeners/listener/history',
          headers,
        });
        expect(historyClear.statusCode).toBe(204);
        const clearedHistory = await restarted.inject({
          url: '/api/listeners/listener/history',
          headers,
        });
        expect(clearedHistory.json().records).toEqual([]);
        const retainedPerformance = await restarted.inject({
          url: '/api/listeners/listener/performance?granularity=hourly',
          headers,
        });
        expect(retainedPerformance.json().overview.requestDuration.count).toBe(1);
        await restarted.inject({
          method: 'POST',
          url: '/rpc/listener',
          payload: { jsonrpc: '2.0', id: 2, method: 'invalid_method' },
        });
        const combinedPerformance = await restarted.inject({
          url: '/api/listeners/listener/performance?granularity=hourly',
          headers,
        });
        expect(combinedPerformance.json().overview.requestDuration.count).toBe(
          2,
        );
        const cleared = await restarted.inject({
          method: 'DELETE',
          url: '/api/monitoring',
          headers,
        });
        expect(cleared.statusCode).toBe(200);
      } finally {
        await restarted.close();
      }
      expect(count(monitoringDb, 'monitoring_event_snapshots')).toBe(0);
      const afterClear = createApp({ repository, monitoringDatabase: monitoringDb, config });
      try {
        const history = await afterClear.inject({
          url: '/api/listeners/listener/monitoring',
          headers,
        });
        expect(history.json().history).toEqual([]);
      } finally {
        await afterClear.close();
      }
    } finally {
      await app.close();
      monitoringDb.close();
      repository.close();
    }
  });

  it('measures WAL growth for a representative 30-second batch', () => {
    const dir = mkdtempSync(join(tmpdir(), 'quorum-monitoring-'));
    const path = join(dir, 'monitor.sqlite');
    const db = new DatabaseSync(path);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    try {
      const before = statSync(`${path}-wal`).size;
      const exec = jest.spyOn(db, 'exec');
      for (let index = 0; index < 3000; index++) {
        store.record(
          event({
            method: index % 5 === 0 ? 'eth_blockNumber' : 'eth_chainId',
            outcome: index % 20 === 0 ? 'failed' : 'success',
          }),
        );
      }
      const writtenBefore = bytesWritten();
      expect(persistence.flush()).toBe(true);
      expect(
        exec.mock.calls.filter(([sql]) => sql === 'BEGIN IMMEDIATE'),
      ).toHaveLength(1);
      expect(exec.mock.calls.filter(([sql]) => sql === 'COMMIT')).toHaveLength(
        1,
      );
      const bytes = statSync(`${path}-wal`).size - before;
      db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      const writtenAfter = bytesWritten();
      if (writtenBefore !== undefined && writtenAfter !== undefined) {
        const total = writtenAfter - writtenBefore;
        console.log(
          `SQLite writes including checkpoint: ${total} bytes/30s, ${(total / 30).toFixed(1)} bytes/s, ${(total / 3000).toFixed(1)} bytes/event`,
        );
      }
      console.log(
        `Monitoring WAL: ${bytes} bytes/30s, ${(bytes / 30).toFixed(1)} bytes/s, ${(bytes / 3000).toFixed(1)} bytes/event, 2 transactions/min`,
      );
      expect(bytes).toBeGreaterThan(0);
      const idleWalSize = statSync(`${path}-wal`).size;
      const idleBytes = bytesWritten();
      expect(persistence.flush()).toBe(true);
      expect(statSync(`${path}-wal`).size).toBe(idleWalSize);
      if (idleBytes !== undefined) {
        expect(bytesWritten()).toBe(idleBytes);
      }
    } finally {
      persistence.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
