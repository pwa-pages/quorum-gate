import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';

import { HistoryRetention } from './history-retention';

describe('history retention', () => {
  it('enforces the actual default cap of 100,000 records', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE verification_history (id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL)');
    const insert = db.prepare('INSERT INTO verification_history VALUES (?, ?)');
    db.exec('BEGIN');
    for (let id = 1; id <= 100_001; id++) {
      insert.run(id, '2026-01-03T00:00:00.000Z');
    }
    db.exec('COMMIT');
    const retention = new HistoryRetention(
      db,
      { retentionDays: 1, maxRecords: 100_000, storageBudgetBytes: 250_000_000 },
      () => undefined,
    );
    retention.step(Date.parse('2026-01-03T00:00:00.000Z'));
    expect(db.prepare('SELECT count(*) AS count FROM verification_history').get()?.count).toBe(100_000);
    expect(db.prepare('SELECT min(id) AS id FROM verification_history').get()?.id).toBe(2);
    db.close();
  });

  it('enforces count and age in bounded windows without touching configuration', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE listeners (id TEXT PRIMARY KEY);
      INSERT INTO listeners VALUES ('preserved');
      CREATE TABLE verification_history (
        id INTEGER PRIMARY KEY,
        timestamp TEXT NOT NULL
      );
    `);
    const insert = db.prepare(
      'INSERT INTO verification_history(id, timestamp) VALUES (?, ?)',
    );
    const now = Date.parse('2026-01-03T00:00:00.000Z');
    for (let id = 1; id <= 100; id++) {
      insert.run(id, id === 99 ? '2000-01-01' : '2026-01-03');
    }

    const migrated: number[] = [];
    const retention = new HistoryRetention(
      db,
      { retentionDays: 1, maxRecords: 50, storageBudgetBytes: 1024 * 1024 },
      (id) => migrated.push(id),
    );
    for (let step = 0; step < 25; step++) {
      expect(retention.step(now + step * 1100).deleted).toBeLessThanOrEqual(8);
    }
    const count = db.prepare('SELECT count(*) AS count FROM verification_history').get();
    expect(count?.count).toBe(49);
    expect(migrated).toContain(99);
    expect(db.prepare('SELECT id FROM listeners').get()?.id).toBe('preserved');
    db.close();
  });

  it('expires a verification at the 24-hour boundary', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE verification_history (id INTEGER PRIMARY KEY, timestamp TEXT NOT NULL);
      INSERT INTO verification_history VALUES (1, '2026-01-02T00:00:00.000Z');
      INSERT INTO verification_history VALUES (2, '2026-01-02T00:00:00.001Z');
    `);
    const retention = new HistoryRetention(
      db,
      { retentionDays: 1, maxRecords: 100_000, storageBudgetBytes: 250_000_000 },
      () => undefined,
    );
    retention.step(Date.parse('2026-01-03T00:00:00.000Z'));
    expect(db.prepare('SELECT id FROM verification_history').get()?.id).toBe(2);
    db.close();
  });

  it('uses allocated pages less freelist pages for budget enforcement', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE verification_history (id INTEGER PRIMARY KEY, timestamp TEXT, payload TEXT)');
    const insert = db.prepare(
      'INSERT INTO verification_history VALUES (?, ?, ?)',
    );
    for (let id = 1; id <= 100; id++) {
      insert.run(id, '2026-01-03', 'x'.repeat(4096));
    }
    const retention = new HistoryRetention(
      db,
      { retentionDays: 1, maxRecords: 1000, storageBudgetBytes: 128 * 1024 },
      () => undefined,
    );
    expect(retention.usedDatabaseBytes()).toBeGreaterThan(128 * 1024);
    for (let step = 0; step < 20; step++) {
      retention.step(Date.parse('2026-01-03') + step * 1100);
    }
    expect(retention.usedDatabaseBytes()).toBeLessThanOrEqual(128 * 1024);
    db.close();
  });

  it('enforces the actual default 250 MB page budget without shrinking the file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-budget-'));
    const path = join(directory, 'monitoring.sqlite');
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA synchronous = OFF;
        CREATE TABLE verification_history (
          id INTEGER PRIMARY KEY,
          timestamp TEXT NOT NULL,
          payload TEXT NOT NULL
        );
        BEGIN;
      `);
      const insert = db.prepare('INSERT INTO verification_history VALUES (?, ?, ?)');
      const payload = 'x'.repeat(256 * 1024);
      for (let id = 1; id <= 1020; id++) {
        insert.run(id, '2026-01-03T00:00:00.000Z', payload);
      }
      db.exec('COMMIT');
      const retention = new HistoryRetention(
        db,
        { retentionDays: 1, maxRecords: 100_000, storageBudgetBytes: 250_000_000 },
        () => undefined,
      );
      const initialSize = statSync(path).size;
      expect(retention.usedDatabaseBytes()).toBeGreaterThan(250_000_000);
      for (let step = 0; step < 20; step++) {
        retention.step(Date.parse('2026-01-03T00:00:00.000Z'));
      }
      expect(retention.usedDatabaseBytes()).toBeLessThanOrEqual(250_000_000);
      expect(statSync(path).size).toBe(initialSize);
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  }, 30_000);

  it('reuses pages during sustained writes to a file-backed database', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-retention-'));
    const path = join(directory, 'monitoring.sqlite');
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE listeners (id TEXT PRIMARY KEY);
        INSERT INTO listeners VALUES ('preserved');
        CREATE TABLE verification_history (
          id INTEGER PRIMARY KEY,
          timestamp TEXT NOT NULL,
          payload TEXT NOT NULL
        );
      `);
      const insert = db.prepare(
        'INSERT INTO verification_history VALUES (?, ?, ?)',
      );
      const retention = new HistoryRetention(
        db,
        { retentionDays: 1, maxRecords: 500, storageBudgetBytes: 2 * 1024 * 1024 },
        () => undefined,
      );
      const used: number[] = [];
      const physical: number[] = [];
      let maxStepMs = 0;
      const start = performance.now();
      for (let id = 1; id <= 6000; id++) {
        insert.run(id, '2026-01-03T00:00:00.000Z', 'x'.repeat(1024));
        if (id % 8 === 0) {
          const before = performance.now();
          retention.step(Date.parse('2026-01-03') + id * 1000);
          maxStepMs = Math.max(maxStepMs, performance.now() - before);
        }
        if (id % 2000 === 0) {
          db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get();
          used.push(retention.usedDatabaseBytes());
          physical.push(statSync(path).size);
        }
      }
      const durationMs = performance.now() - start;
      const count = db.prepare('SELECT count(*) AS count FROM verification_history').get();
      expect(count?.count).toBeLessThanOrEqual(500);
      expect(used[2]).toBeLessThanOrEqual(used[0] + 64 * 1024);
      expect(physical[2]).toBeLessThanOrEqual(physical[0] + 64 * 1024);
      expect(db.prepare('SELECT id FROM listeners').get()?.id).toBe('preserved');
      console.info({ records: 6000, durationMs, maxStepMs, used, physical });
    } finally {
      db.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
