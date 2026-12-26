import { DatabaseSync } from 'node:sqlite';

import { DEFAULT_CONFIG } from './config';
import {
  InMemoryMonitoringStore,
  type MonitoringEvent,
} from './monitoring-store';
import { MonitoringPersistence } from './monitoring-persistence';
import { MonitoringQueries } from './monitoring-queries';
import { monitoringStorageBytes } from './monitoring-retention';

const logger = { error: jest.fn(), warn: jest.fn() };
const event: MonitoringEvent = {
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
  providers: [],
};

describe('historical monitoring', () => {
  it('uses the outcome index and preserves legacy, filtered and paginated history', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    const queries = new MonitoringQueries(
      db,
      store,
      persistence,
      DEFAULT_CONFIG,
    );
    try {
      const insert = db.prepare(
        'INSERT INTO monitoring_event_snapshots(id, listener_id, timestamp, event_json) VALUES (?, ?, ?, ?)',
      );
      const timestamp = '2026-01-01T00:00:00.000Z';
      for (const [id, outcome, success, method] of [
        [1, undefined, false, 'eth_call'],
        [2, undefined, true, 'eth_call'],
        [3, 'rejected', false, 'eth_call'],
        [4, 'rejected', false, 'eth_chainId'],
        [5, 'rejected', false, 'eth_call'],
      ] as const) {
        insert.run(
          id,
          'listener',
          timestamp,
          JSON.stringify({
            record: {
              id,
              listenerId: 'listener',
              timestamp,
              outcome,
              success,
              method,
            },
          }),
        );
      }
      insert.run(
        6,
        'other',
        timestamp,
        JSON.stringify({
          record: {
            id: 6,
            listenerId: 'other',
            timestamp,
            outcome: 'rejected',
            success: false,
          },
        }),
      );

      const prepare = jest.spyOn(db, 'prepare');
      const filter = {
        outcome: 'rejected' as const,
        method: 'eth_call',
        since: timestamp,
        until: timestamp,
      };
      expect(
        queries
          .history('listener', 1, Number.MAX_SAFE_INTEGER, filter)
          .map((record) => record.id),
      ).toEqual([5]);
      expect(
        queries.history('listener', 2, 5, filter).map((record) => record.id),
      ).toEqual([3]);
      const sql = prepare.mock.calls
        .map(([statement]) => statement)
        .find((statement) =>
          statement.includes(
            'SELECT event_json AS json FROM monitoring_event_snapshots',
          ),
        );
      expect(sql).toBeDefined();
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(
          'listener',
          Number.MAX_SAFE_INTEGER,
          'rejected',
          'eth_call',
          'eth_call',
          timestamp,
          timestamp,
          timestamp,
          timestamp,
          2,
        ) as Array<{ detail: string }>;
      expect(plan.map((row) => row.detail).join(' ')).toContain(
        'monitoring_event_snapshots_listener_outcome_id',
      );
      expect(plan.map((row) => row.detail).join(' ')).not.toContain(
        'TEMP B-TREE',
      );
      expect(
        queries
          .history('listener', 10, undefined, { outcome: 'failed' })
          .map((record) => record.id),
      ).toEqual([1]);
      expect(
        queries
          .history('listener', 10, undefined, { outcome: 'success' })
          .map((record) => record.id),
      ).toEqual([2]);
      expect(
        queries.history('listener', 10).map((record) => record.id),
      ).toEqual([5, 4, 3, 2, 1]);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('paginates filtered pending and persisted records across flushes and incoming events', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    const queries = new MonitoringQueries(
      db,
      store,
      persistence,
      DEFAULT_CONFIG,
    );
    try {
      for (let index = 0; index < 1300; index++) {
        store.record({
          ...event,
          listenerId: index % 7 === 0 ? 'other' : 'listener',
          method: index % 2 === 0 ? 'eth_call' : 'eth_chainId',
          outcome: index % 3 === 0 ? 'failed' : 'success',
          ...(index % 3 === 0 ? { diagnostics: { endpoints: [] } } : {}),
        });
        if (index === 599) {
          expect(persistence.flush()).toBe(true);
        }
      }
      const filter = { outcome: 'failed' as const, method: 'eth_call' };
      const expected = Array.from({ length: 1300 }, (_, index) => index)
        .filter(
          (index) => index % 7 !== 0 && index % 2 === 0 && index % 3 === 0,
        )
        .map((index) => index + 1)
        .reverse();
      const ids: number[] = [];
      let before = Number.MAX_SAFE_INTEGER;
      while (true) {
        const page = queries.history('listener', 37, before, filter);
        ids.push(...page.map((record) => record.id));
        if (page.length < 37) {
          break;
        }
        before = page[page.length - 1].id;
        if (ids.length === 37) {
          store.record({ ...event, method: 'eth_call', outcome: 'failed' });
          expect(persistence.flush()).toBe(true);
        }
      }
      expect(ids).toEqual(expected);
      expect(new Set(ids).size).toBe(ids.length);
      expect(
        queries.diagnostics('listener', expected[expected.length - 1])?.status,
      ).toBe('available');
      const timestamp = queries.history(
        'listener',
        1,
        Number.MAX_SAFE_INTEGER,
        filter,
      )[0].timestamp;
      expect(
        queries
          .history('listener', 10, Number.MAX_SAFE_INTEGER, {
            ...filter,
            since: timestamp,
            until: timestamp,
          })
          .every((record) => record.timestamp === timestamp),
      ).toBe(true);
      expect(
        queries.history('listener', 10, Number.MAX_SAFE_INTEGER, {
          since: '9999-01-01T00:00:00.000Z',
        }),
      ).toEqual([]);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('merges unflushed, evicted and persisted samples without duplicates across flush and restart', () => {
    const db = new DatabaseSync(':memory:');
    let store = new InMemoryMonitoringStore();
    let persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    let queries = new MonitoringQueries(db, store, persistence, DEFAULT_CONFIG);
    try {
      for (let index = 0; index < 1005; index++) {
        store.record(event);
      }
      const read = () => queries.performance('listener', {}, 'hourly', {});
      expect(read().overview.requestDuration.count).toBe(1005);
      expect(
        queries.history('listener', 100, 6).map((item) => item.id),
      ).toEqual([5, 4, 3, 2, 1]);
      expect(persistence.flush()).toBe(true);
      expect(read().overview.requestDuration.count).toBe(1005);
      store.record({ ...event, durationMs: 20 });
      expect(read().overview.requestDuration).toMatchObject({
        count: 1006,
        average: expect.closeTo(10070 / 1006),
      });
      expect(persistence.flush()).toBe(true);
      expect(read().overview.requestDuration.count).toBe(1006);
      persistence.close();
      store = new InMemoryMonitoringStore();
      persistence = new MonitoringPersistence(
        db,
        store,
        DEFAULT_CONFIG,
        logger,
      );
      queries = new MonitoringQueries(db, store, persistence, DEFAULT_CONFIG);
      expect(read().overview.requestDuration.count).toBe(1006);
      expect(queries.history('listener', 100, 6)).toHaveLength(5);
      persistence.clear();
      expect(read().overview.requestDuration.count).toBe(0);
      expect(queries.history('listener', 100)).toEqual([]);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('returns historical recent samples and diagnostics outside the memory window', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    const queries = new MonitoringQueries(
      db,
      store,
      persistence,
      DEFAULT_CONFIG,
    );
    try {
      const since = Date.now() - 10_000;
      store.record({
        ...event,
        outcome: 'failed',
        diagnostics: { endpoints: [] },
      });
      for (let index = 0; index < 1001; index++) {
        store.record(event);
      }
      expect(persistence.flush()).toBe(true);
      expect(
        queries.recentPerformance('listener', { since }, {}).overview
          .requestDuration.count,
      ).toBe(1002);
      expect(queries.diagnostics('listener', 1)?.status).toBe('available');
      expect(queries.listDiagnostics('listener', 2)).toEqual([
        { id: 1, timestamp: expect.any(String) },
      ]);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('filters live and persisted rollups identically and caches the persisted rows', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const persistence = new MonitoringPersistence(
      db,
      store,
      DEFAULT_CONFIG,
      logger,
    );
    const queries = new MonitoringQueries(
      db,
      store,
      persistence,
      DEFAULT_CONFIG,
    );
    const provider = {
      endpoint: {
        id: 'provider',
        name: 'Provider',
        url: 'https://example.test',
        enabled: true,
      },
      contacted: true,
      status: 'valid' as const,
      latencyMs: 5,
    };
    try {
      store.record({ ...event, providers: [provider] });
      store.record({ ...event, method: 'different', providers: [provider] });
      const filter = {
        method: 'eth_chainId',
        providerId: 'provider',
        since: Date.now() - 1000,
      };
      const read = () => queries.performance('listener', filter, 'hourly', {});
      expect(read().overview.requestDuration.count).toBe(1);
      expect(read().byProvider[0].requestCount).toBe(1);
      expect(persistence.flush()).toBe(true);
      expect(read().overview.requestDuration.count).toBe(1);
      const prepare = jest.spyOn(db, 'prepare');
      expect(read().overview.requestDuration.count).toBe(1);
      expect(
        prepare.mock.calls.some(([sql]) =>
          sql.includes('FROM performance_provider_hourly WHERE'),
        ),
      ).toBe(false);
      store.record({ ...event, providers: [provider] });
      expect(read().overview.requestDuration.count).toBe(2);
      expect(persistence.flush()).toBe(true);
      expect(read().overview.requestDuration.count).toBe(2);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('disables persisted performance rollups without losing live statistics across flush and restart', () => {
    const db = new DatabaseSync(':memory:');
    let store = new InMemoryMonitoringStore();
    const config = { ...DEFAULT_CONFIG, performanceMonitoringEnabled: false };
    let persistence = new MonitoringPersistence(db, store, config, logger);
    let queries = new MonitoringQueries(db, store, persistence, config);
    try {
      store.record(event);
      expect(
        queries.performance('listener', {}, 'hourly', {}).overview
          .requestDuration.count,
      ).toBe(1);
      expect(persistence.flush()).toBe(true);
      expect(
        db.prepare('SELECT COUNT(*) AS count FROM performance_hourly').get()
          ?.count,
      ).toBe(0);
      expect(
        queries.performance('listener', {}, 'hourly', {}).overview
          .requestDuration.count,
      ).toBe(1);
      persistence.close();
      store = new InMemoryMonitoringStore();
      persistence = new MonitoringPersistence(db, store, config, logger);
      queries = new MonitoringQueries(db, store, persistence, config);
      expect(
        queries.performance('listener', {}, 'hourly', {}).overview
          .requestDuration.count,
      ).toBe(1);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('limits history and diagnostic retention', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const config = {
      ...DEFAULT_CONFIG,
      monitoringMaxRecords: 3,
      diagnosticMaxRecords: 1,
    };
    const persistence = new MonitoringPersistence(db, store, config, logger);
    try {
      for (let index = 0; index < 5; index++) {
        store.record({
          ...event,
          outcome: 'failed',
          diagnostics: { endpoints: [] },
        });
      }
      expect(persistence.flush()).toBe(true);
      expect(
        db
          .prepare('SELECT COUNT(*) AS count FROM monitoring_event_snapshots')
          .get()?.count,
      ).toBe(3);
      expect(
        db
          .prepare(
            'SELECT COUNT(*) AS count FROM monitoring_failure_diagnostics',
          )
          .get()?.count,
      ).toBe(1);
      expect(monitoringStorageBytes(db)).toBeGreaterThan(0);
    } finally {
      persistence.close();
      db.close();
    }
  });

  it('retains archived diagnostics after history expires, then expires them independently', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-12-01T12:00:00Z'));
    const db = new DatabaseSync(':memory:');
    let store = new InMemoryMonitoringStore();
    const config = {
      ...DEFAULT_CONFIG,
      monitoringRetention: 1,
      diagnosticRetentionDays: 3,
    };
    let persistence = new MonitoringPersistence(db, store, config, logger);
    try {
      store.record({
        ...event,
        outcome: 'failed',
        diagnostics: { endpoints: [] },
      });
      expect(persistence.flush()).toBe(true);
      jest.setSystemTime(new Date('2026-12-03T12:00:00Z'));
      expect(persistence.flush()).toBe(true);
      expect(
        db
          .prepare('SELECT COUNT(*) AS count FROM monitoring_event_snapshots')
          .get()?.count,
      ).toBe(0);
      persistence.close();
      store = new InMemoryMonitoringStore();
      persistence = new MonitoringPersistence(db, store, config, logger);
      const queries = new MonitoringQueries(db, store, persistence, config);
      expect(queries.diagnostics('listener', 1)?.status).toBe('available');
      expect(queries.listDiagnostics('listener', 2)).toHaveLength(1);
      store.record(event);
      expect(store.history('listener')[0].id).toBe(2);
      jest.setSystemTime(new Date('2026-12-05T12:00:00Z'));
      expect(persistence.flush()).toBe(true);
      expect(queries.diagnostics('listener', 1)).toBeUndefined();
    } finally {
      persistence.close();
      db.close();
      jest.useRealTimers();
    }
  });

  it('reduces monitoring storage toward the configured budget in bounded maintenance batches', () => {
    const db = new DatabaseSync(':memory:');
    const store = new InMemoryMonitoringStore();
    const config = { ...DEFAULT_CONFIG, monitoringStorageBudgetBytes: 200_000 };
    const persistence = new MonitoringPersistence(db, store, config, logger);
    try {
      for (let index = 0; index < 3000; index++) {
        store.record(event);
      }
      expect(persistence.flush()).toBe(true);
      for (
        let index = 0;
        index < 12 &&
        monitoringStorageBytes(db) > config.monitoringStorageBudgetBytes;
        index++
      ) {
        expect(persistence.flush()).toBe(true);
      }
      expect(monitoringStorageBytes(db)).toBeLessThanOrEqual(
        config.monitoringStorageBudgetBytes,
      );
    } finally {
      persistence.close();
      db.close();
    }
  });
});
