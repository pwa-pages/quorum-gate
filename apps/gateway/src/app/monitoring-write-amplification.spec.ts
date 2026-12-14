import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { DEFAULT_CONFIG } from './config';
import { HistoryRetention } from './history-retention';
import {
  ensurePerformanceSchema,
  recordPerformanceSample,
  recordPerformanceSamples,
} from './performance-rollup-storage';
import type { RollupSampleInput } from './persistent-performance-types';
import { GatewayRepository } from './repository';

const sample: RollupSampleInput = {
  timestamp: '2026-12-13T21:05:00.000Z',
  listenerId: 'listener',
  blockchain: 'bsc',
  method: 'eth_chainId',
  consensusStrategy: 'strict-equality',
  quorum: 2,
  configurationRevision: 'revision',
  outcome: 'success',
  requestDurationMs: 1.1,
  validationDurationMs: 2,
  timeToQuorumMs: 3,
  timeToFinalDecisionMs: 4,
  waitingAfterQuorumMs: 1,
  providerTimings: [
    {
      endpointId: 'one',
      endpointName: 'One',
      startedAtMs: 0,
      queueDurationMs: 1,
      httpDurationMs: 2,
      bodyDurationMs: 1,
      validationDurationMs: 3,
      normalizationDurationMs: 4,
      totalDurationMs: 5,
      outcome: 'success',
      completed: true,
    },
  ],
};

describe('batched monitoring persistence', () => {
  it('matches sequential rollups across dimensions and ordered floating point sums', () => {
    const first = new DatabaseSync(':memory:');
    const second = new DatabaseSync(':memory:');
    try {
      ensurePerformanceSchema(first);
      ensurePerformanceSchema(second);
      const inputs: RollupSampleInput[] = [
        sample,
        { ...sample, requestDurationMs: 0.2 },
        { ...sample, method: 'eth_blockNumber', outcome: 'failed' },
        { ...sample, timestamp: '2026-12-14T00:05:00.000Z' },
        {
          ...sample,
          requestDurationMs: 7.3,
          providerTimings: [
            {
              ...sample.providerTimings[0],
              endpointName: 'Renamed',
              outcome: 'timeout',
              completed: false,
            },
          ],
        },
      ];
      for (const input of inputs) {
        recordPerformanceSample(first, input);
      }
      recordPerformanceSamples(second, inputs);
      for (const table of [
        'performance_hourly',
        'performance_daily',
        'performance_provider_hourly',
        'performance_provider_daily',
      ]) {
        const sql = `SELECT * FROM ${table} ORDER BY bucket_start, method, outcome`;
        expect(second.prepare(sql).all()).toEqual(first.prepare(sql).all());
      }
    } finally {
      first.close();
      second.close();
    }
  });

  it('writes each aggregate dimension once per batch', () => {
    const db = new DatabaseSync(':memory:');
    try {
      ensurePerformanceSchema(db);
      const prepare = jest.spyOn(db, 'prepare');
      recordPerformanceSamples(db, [
        sample,
        { ...sample, requestDurationMs: 3 },
      ]);
      const writes = prepare.mock.calls
        .map(([sql]) => sql.trim())
        .filter((sql) => /^(INSERT INTO|UPDATE) performance_/i.test(sql));
      expect(writes).toHaveLength(4);
    } finally {
      db.close();
    }
  });

  it('rolls back a retention batch and retries all rows after a failed visit', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE verification_history(id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL);
        INSERT INTO verification_history VALUES (1, '2000-01-01'), (2, '2000-01-01');`);
      let fail = true;
      const retention = new HistoryRetention(
        db,
        {
          retentionDays: 1,
          maxRecords: 100,
          storageBudgetBytes: 1000000,
        },
        (id) => {
          if (id === 2 && fail) {
            throw new Error('test failure');
          }
        },
      );
      expect(() => retention.step()).toThrow('test failure');
      expect(
        db.prepare('SELECT count(*) AS count FROM verification_history').get()
          ?.count,
      ).toBe(2);
      fail = false;
      expect(retention.step().deleted).toBe(2);
    } finally {
      db.close();
    }
  });

  it('deletes a bounded retention window within one transaction', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(
        'CREATE TABLE verification_history(id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL)',
      );
      const insert = db.prepare(
        'INSERT INTO verification_history VALUES (?, ?)',
      );
      for (let id = 1; id <= 10; id++) {
        insert.run(id, '2000-01-01');
      }
      const exec = jest.spyOn(db, 'exec');
      const retention = new HistoryRetention(
        db,
        {
          retentionDays: 1,
          maxRecords: 100,
          storageBudgetBytes: 1000000,
        },
        () => undefined,
      );
      expect(retention.step().deleted).toBe(8);
      expect(exec.mock.calls.map(([sql]) => sql)).toEqual([
        'SAVEPOINT history_retention',
        'RELEASE history_retention',
      ]);
      expect(
        db.prepare('SELECT count(*) AS count FROM verification_history').get()
          ?.count,
      ).toBe(2);
    } finally {
      db.close();
    }
  });

  it('preserves committed history and rollups and resumes retention after restart', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-restart-'));
    const path = join(directory, 'db.sqlite');
    const timestamp = new Date().toISOString();
    const record = {
      listenerId: 'listener',
      timestamp,
      success: true,
      agreeingProviders: 2,
      totalProviders: 2,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 0,
      details: null,
    };
    try {
      const first = new GatewayRepository(path);
      first.configureRetention({ ...DEFAULT_CONFIG, monitoringMaxRecords: 2 });
      for (let index = 0; index < 3; index++) {
        first.recordVerification(record, undefined, true);
      }
      first.close();
      const seed = new DatabaseSync(path);
      try {
        recordPerformanceSamples(
          seed,
          Array.from({ length: 3 }, () => ({ ...sample, timestamp })),
        );
      } finally {
        seed.close();
      }
      const second = new GatewayRepository(path);
      try {
        second.configureRetention({
          ...DEFAULT_CONFIG,
          monitoringMaxRecords: 2,
        });
        expect(second.getHistory('listener', 10)).toHaveLength(3);
        expect(
          second.getPersistentPerformance('hourly', {}, {}, 0).overview
            .requestDuration.count,
        ).toBe(3);
        second.maintainMonitoring();
        expect(second.getHistory('listener', 10)).toHaveLength(2);
        expect(
          second.getPersistentPerformance('hourly', {}, {}, 0).overview
            .requestDuration.count,
        ).toBe(3);
      } finally {
        second.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not repeat legacy migration checks on rows already visited during a run', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-legacy-scan-'));
    const path = join(directory, 'db.sqlite');
    try {
      const first = new GatewayRepository(path);
      first.recordVerification({
        listenerId: 'listener',
        timestamp: new Date().toISOString(),
        success: true,
        agreeingProviders: 1,
        totalProviders: 1,
        durationMs: 1,
        timedOutProviders: 0,
        disagreements: 0,
        details: null,
      });
      first.close();
      const second = new GatewayRepository(path);
      try {
        second.configureRetention(DEFAULT_CONFIG);
        const prepare = jest.spyOn(DatabaseSync.prototype, 'prepare');
        try {
          for (let index = 0; index < 5; index++) {
            second.maintainMonitoring();
          }
          const legacyChecks = prepare.mock.calls.filter(([sql]) =>
            sql.includes(
              'SELECT aggregates_recorded, timestamp FROM verification_history',
            ),
          );
          expect(legacyChecks).toHaveLength(1);
        } finally {
          prepare.mockRestore();
        }
      } finally {
        second.close();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
