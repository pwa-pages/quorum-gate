import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { aggregateLegacyHistoryRow } from './legacy-performance-aggregation';
import { PersistentPerformance } from './persistent-performance';

const NOW = Date.parse('2026-12-12T12:34:00.000Z');

describe('legacy performance aggregation', () => {
  let directory: string;
  let db: DatabaseSync;
  let performance: PersistentPerformance;

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    directory = mkdtempSync(join(tmpdir(), 'quorumgate-legacy-performance-'));
    db = new DatabaseSync(join(directory, 'monitoring.sqlite'));
    db.exec(`
      CREATE TABLE verification_history (
        id INTEGER PRIMARY KEY,
        listener_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        duration_ms REAL NOT NULL,
        method TEXT,
        success INTEGER NOT NULL,
        outcome TEXT,
        details_json TEXT,
        aggregates_recorded INTEGER NOT NULL DEFAULT 0
      )
    `);
    performance = new PersistentPerformance(db);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    db.close();
    rmSync(directory, { recursive: true });
  });

  function insert(
    id: number,
    details: string | null,
    outcome: string | null = 'failed',
    timestamp = new Date(NOW).toISOString(),
    flag = 0,
  ): void {
    db.prepare(`
      INSERT INTO verification_history
        (id, listener_id, timestamp, duration_ms, method, success, outcome, details_json, aggregates_recorded)
      VALUES (?, 'listener-a', ?, 125, 'eth_call', 0, ?, ?, ?)
    `).run(id, timestamp, outcome, details, flag);
  }

  it('records available metadata once, persists the flag and rollups across reopen, and applies filters', () => {
    insert(1, JSON.stringify({
      agreedResponse: 'large response',
      consensus: { strategy: 'strict-equality', requiredQuorum: 2 },
    }));
    expect(aggregateLegacyHistoryRow(db, 1)).toEqual({ status: 'recorded', details: 'available' });
    expect(aggregateLegacyHistoryRow(db, 1)).toEqual({ status: 'already-recorded' });
    db.close();
    db = new DatabaseSync(join(directory, 'monitoring.sqlite'));
    performance = new PersistentPerformance(db);
    expect(aggregateLegacyHistoryRow(db, 1)).toEqual({ status: 'already-recorded' });

    for (const granularity of ['hourly', 'daily'] as const) {
      const result = performance.query(granularity, {
        listenerId: 'listener-a',
        method: 'eth_call',
        consensusStrategy: 'strict-equality',
        quorum: 2,
        outcome: 'failed',
      }, { now: NOW });
      expect(result.overview.requestDuration).toMatchObject({ count: 1, average: 125 });
      expect(result.overview.timeToQuorum.count).toBe(0);
      expect(result.byProvider).toEqual([]);
      expect(result.overview.failureRate).toBe(1);
      expect(performance.query(granularity, { providerId: 'provider-a' }, { now: NOW })
        .overview.requestDuration.count).toBe(0);
      expect(performance.query(granularity, { configurationRevision: 'revision-a' }, { now: NOW })
        .overview.requestDuration.count).toBe(0);
    }
    expect(db.prepare('SELECT aggregates_recorded FROM verification_history WHERE id = 1').get())
      .toEqual({ aggregates_recorded: 1 });
  });

  it('handles absent or malformed legacy details without guessing filters or provider timings', () => {
    insert(2, null, null);
    insert(3, '{broken', 'rejected');
    expect(aggregateLegacyHistoryRow(db, 2)).toEqual({ status: 'recorded', details: 'missing' });
    expect(aggregateLegacyHistoryRow(db, 3)).toEqual({ status: 'recorded', details: 'invalid' });
    const all = performance.query('hourly', { listenerId: 'listener-a' }, { now: NOW });
    expect(all.overview.requestDuration.count).toBe(2);
    expect(all.timeSeries[0]).toMatchObject({ failed: 1, rejected: 1 });
    expect(performance.query('hourly', { consensusStrategy: 'strict-equality' }, { now: NOW })
      .overview.requestDuration.count).toBe(0);
    expect(performance.query('hourly', { quorum: 2 }, { now: NOW })
      .overview.requestDuration.count).toBe(0);
  });

  it('rolls back both rollups and flag on failure and supports outer transactions', () => {
    insert(4, '{}');
    db.exec(`
      CREATE TRIGGER reject_flag BEFORE UPDATE OF aggregates_recorded ON verification_history
      BEGIN SELECT RAISE(ABORT, 'flag failure'); END
    `);
    expect(() => aggregateLegacyHistoryRow(db, 4)).toThrow('flag failure');
    expect(db.prepare('SELECT COUNT(*) AS count FROM performance_hourly').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM performance_daily').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT aggregates_recorded FROM verification_history WHERE id = 4').get())
      .toEqual({ aggregates_recorded: 0 });
    db.exec('DROP TRIGGER reject_flag; BEGIN');
    expect(aggregateLegacyHistoryRow(db, 4).status).toBe('recorded');
    db.exec('ROLLBACK');
    expect(db.prepare('SELECT COUNT(*) AS count FROM performance_hourly').get()).toEqual({ count: 0 });
    expect(aggregateLegacyHistoryRow(db, 4).status).toBe('recorded');
  });

  it('fails explicitly without marking invalid records and ignores missing or already flagged rows', () => {
    insert(5, '{}', 'failed', 'bad timestamp');
    insert(6, '{}', 'failed', new Date(NOW).toISOString(), 1);
    expect(() => aggregateLegacyHistoryRow(db, 5)).toThrow('invalid timestamp');
    expect(db.prepare('SELECT aggregates_recorded FROM verification_history WHERE id = 5').get())
      .toEqual({ aggregates_recorded: 0 });
    expect(aggregateLegacyHistoryRow(db, 6)).toEqual({ status: 'already-recorded' });
    expect(aggregateLegacyHistoryRow(db, 7)).toEqual({ status: 'missing' });
    expect(() => aggregateLegacyHistoryRow(db, 0)).toThrow(RangeError);
  });

  it('rolls back hourly writes if a daily write fails', () => {
    insert(8, '{}');
    db.exec(`
      CREATE TRIGGER reject_daily BEFORE INSERT ON performance_daily
      BEGIN SELECT RAISE(ABORT, 'daily failure'); END
    `);
    expect(() => aggregateLegacyHistoryRow(db, 8)).toThrow('daily failure');
    expect(db.prepare('SELECT COUNT(*) AS count FROM performance_hourly').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT aggregates_recorded FROM verification_history WHERE id = 8').get())
      .toEqual({ aggregates_recorded: 0 });
    db.exec('DROP TRIGGER reject_daily');
    expect(aggregateLegacyHistoryRow(db, 8).status).toBe('recorded');
  });

  it('marks records older than configured daily retention without creating rollups', () => {
    const day = 86_400_000;
    insert(9, '{invalid', 'failed', new Date(NOW - 7 * day - 1).toISOString());
    insert(10, '{}', 'failed', new Date(NOW - 7 * day).toISOString());
    expect(aggregateLegacyHistoryRow(db, 9, { now: NOW, dailyRetentionDays: 7 }))
      .toEqual({ status: 'expired' });
    expect(db.prepare('SELECT aggregates_recorded FROM verification_history WHERE id = 9').get())
      .toEqual({ aggregates_recorded: 1 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM performance_daily').get()).toEqual({ count: 0 });
    expect(db.prepare('SELECT COUNT(*) AS count FROM performance_hourly').get()).toEqual({ count: 0 });
    expect(aggregateLegacyHistoryRow(db, 9, { now: NOW, dailyRetentionDays: 100 }))
      .toEqual({ status: 'already-recorded' });
    expect(aggregateLegacyHistoryRow(db, 10, { now: NOW, dailyRetentionDays: 7 }).status)
      .toBe('recorded');
    expect(() => aggregateLegacyHistoryRow(db, 10, { dailyRetentionDays: 0 })).toThrow(RangeError);
  });

  it('rolls back the expired flag when the caller rolls back', () => {
    insert(11, null, 'failed', new Date(NOW - 91 * 86_400_000).toISOString());
    db.exec('BEGIN');
    expect(aggregateLegacyHistoryRow(db, 11, { now: NOW })).toEqual({ status: 'expired' });
    db.exec('ROLLBACK');
    expect(db.prepare('SELECT aggregates_recorded FROM verification_history WHERE id = 11').get())
      .toEqual({ aggregates_recorded: 0 });
    expect(aggregateLegacyHistoryRow(db, 11, { now: NOW })).toEqual({ status: 'expired' });
  });

  it('does not parse oversized details and reports unknown consensus dimensions', () => {
    insert(12, JSON.stringify({
      agreedResponse: 'x'.repeat(65_536),
      consensus: { strategy: 'strict-equality', requiredQuorum: 2 },
    }));
    expect(aggregateLegacyHistoryRow(db, 12, { now: NOW }))
      .toEqual({ status: 'recorded', details: 'oversized' });
    expect(performance.query('hourly', { listenerId: 'listener-a' }, { now: NOW })
      .overview.requestDuration.count).toBe(1);
    expect(performance.query('hourly', { consensusStrategy: 'strict-equality' }, { now: NOW })
      .overview.requestDuration.count).toBe(0);
  });

  it('applies the details limit in bytes at the exact boundary', () => {
    const prefix = '{"padding":"';
    const suffix = '"}';
    const paddingBytes = 65_536 - Buffer.byteLength(prefix + suffix);
    insert(13, prefix + 'a'.repeat(paddingBytes) + suffix);
    insert(14, prefix + 'a'.repeat(paddingBytes - 1) + 'é' + suffix);
    expect(aggregateLegacyHistoryRow(db, 13, { now: NOW }))
      .toEqual({ status: 'recorded', details: 'available' });
    expect(aggregateLegacyHistoryRow(db, 14, { now: NOW }))
      .toEqual({ status: 'recorded', details: 'oversized' });
  });
});
