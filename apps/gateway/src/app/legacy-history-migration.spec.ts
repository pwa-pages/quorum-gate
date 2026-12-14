import { DatabaseSync } from 'node:sqlite';

import { setupFailureDiagnostics } from './failure-diagnostics';
import { migrateLegacyHistoryBatch, migrateLegacyHistoryRow } from './legacy-history-migration';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-12T12:00:00.000Z');

describe('incremental legacy history migration', () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE verification_history (
        id INTEGER PRIMARY KEY,
        listener_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        success INTEGER NOT NULL,
        details_json TEXT,
        diagnostics_json TEXT,
        diagnostics_status TEXT NOT NULL
      )
    `);
    setupFailureDiagnostics(db);
  });

  afterEach(() => db.close());

  function insertRow(id: number, ageDays: number, success: boolean, diagnostics?: string): void {
    db.prepare(
      `INSERT INTO verification_history VALUES (?, 'listener-a', ?, ?, ?, ?, 'available')`,
    ).run(
      id,
      new Date(NOW - ageDays * DAY).toISOString(),
      Number(success),
      JSON.stringify({ agreedResponse: 'large response', groups: [] }),
      diagnostics ?? JSON.stringify({ incomingRequest: 'secret-payload', endpoints: [] }),
    );
  }

  function source(id: number): { details_json: string; diagnostics_json: string | null; diagnostics_status: string } {
    return db.prepare('SELECT details_json, diagnostics_json, diagnostics_status FROM verification_history WHERE id = ?')
      .get(id) as { details_json: string; diagnostics_json: string | null; diagnostics_status: string };
  }

  it('migrates only unexpired failures, strips responses, and advances a bounded cursor', () => {
    insertRow(1, 1, false);
    insertRow(2, 1, true);
    insertRow(3, 10, false);
    const first = migrateLegacyHistoryBatch(db, { afterId: 0, throughId: 3, limit: 1, now: NOW });
    expect(first).toMatchObject({
      scanned: 1, nextAfterId: 1, complete: false, detailsSanitized: 1, diagnosticsMigrated: 1,
    });
    expect(JSON.parse(source(2).details_json)).toHaveProperty('agreedResponse');
    const second = migrateLegacyHistoryBatch(db, { afterId: 1, throughId: 3, limit: 2, now: NOW });
    expect(second).toMatchObject({
      scanned: 2, nextAfterId: 3, complete: true, detailsSanitized: 2, diagnosticsDropped: 2,
    });
    for (const id of [1, 2, 3]) {
      expect(JSON.parse(source(id).details_json)).not.toHaveProperty('agreedResponse');
      expect(source(id).diagnostics_json).toBeNull();
    }
    expect(source(1).diagnostics_status).toBe('available');
    expect(source(2).diagnostics_status).toBe('expired');
    const stored = db.prepare('SELECT timestamp, diagnostics_json FROM failure_diagnostics').get() as {
      timestamp: string; diagnostics_json: string;
    };
    expect(stored.timestamp).toBe(new Date(NOW - DAY).toISOString());
    expect(stored.diagnostics_json).not.toContain('secret-payload');
    expect(JSON.parse(stored.diagnostics_json)).toMatchObject({ format: 'quorumgate-compact-v1' });
    expect(Buffer.byteLength(stored.diagnostics_json)).toBeLessThanOrEqual(16 * 1024);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'legacy_history_diagnostics'").get()).toBeUndefined();
  });

  it('is idempotent inside an outer transaction and keeps diagnostics after source deletion', () => {
    insertRow(7, 2, false);
    db.exec('BEGIN');
    expect(migrateLegacyHistoryRow(db, 7, { now: NOW })).toMatchObject({
      scanned: 1, diagnosticsMigrated: 1, detailsSanitized: 1,
    });
    expect(migrateLegacyHistoryRow(db, 7, { now: NOW })).toMatchObject({
      scanned: 1, diagnosticsMigrated: 0, detailsSanitized: 0,
    });
    db.prepare('DELETE FROM verification_history WHERE id = ?').run(7);
    db.exec('COMMIT');
    expect(db.prepare('SELECT COUNT(*) AS count FROM failure_diagnostics').get()).toEqual({ count: 1 });
  });

  it('avoids duplicates when a failure diagnostic already exists', () => {
    insertRow(8, 1, false);
    db.prepare(
      `INSERT INTO failure_diagnostics(listener_id, verification_id, timestamp, diagnostics_json)
       VALUES ('listener-a', 8, ?, '{}')`,
    ).run(new Date(NOW - DAY).toISOString());
    expect(migrateLegacyHistoryRow(db, 8, { now: NOW }).diagnosticsMigrated).toBe(0);
    expect(source(8).diagnostics_json).toBeNull();
    expect(db.prepare('SELECT COUNT(*) AS count FROM failure_diagnostics').get()).toEqual({ count: 1 });
  });

  it('omits oversized legacy payloads without parsing or retaining them', () => {
    insertRow(12, 1, false, 'x'.repeat(200_000));
    db.prepare('UPDATE verification_history SET details_json = ? WHERE id = ?')
      .run('x'.repeat(200_000), 12);

    expect(migrateLegacyHistoryRow(db, 12, { now: NOW })).toMatchObject({
      detailsSanitized: 1,
      diagnosticsMigrated: 1,
    });
    expect(source(12).details_json).toBeNull();
    expect(source(12).diagnostics_json).toBeNull();
    const stored = db.prepare(
      'SELECT diagnostics_json FROM failure_diagnostics WHERE verification_id = 12',
    ).get() as { diagnostics_json: string };
    expect(JSON.parse(stored.diagnostics_json)).toMatchObject({
      truncated: true,
      omitted: 'Legacy diagnostic omitted because it exceeded the migration size limit.',
    });
    expect(Buffer.byteLength(stored.diagnostics_json)).toBeLessThanOrEqual(16 * 1024);
  });

  it.each([256, 512, 16_384])('applies the configured %i byte cap on legacy migration', (maxBytes) => {
    const diagnostics = JSON.stringify({
      endpoints: Array.from({ length: 10 }, (_, index) => ({
        endpointId: `provider-${index}`,
        state: 'completed',
        error: 'é'.repeat(300),
      })),
    });
    insertRow(30, 1, false, diagnostics);
    expect(migrateLegacyHistoryRow(db, 30, { now: NOW, diagnosticMaxBytes: maxBytes }))
      .toMatchObject({ diagnosticsMigrated: 1 });
    const stored = db.prepare('SELECT diagnostics_json FROM failure_diagnostics WHERE verification_id = 30')
      .get() as { diagnostics_json: string };
    expect(Buffer.byteLength(stored.diagnostics_json)).toBeLessThanOrEqual(maxBytes);
    expect(source(30).diagnostics_json).toBeNull();
    expect(migrateLegacyHistoryRow(db, 30, { now: NOW, diagnosticMaxBytes: maxBytes }))
      .toMatchObject({ diagnosticsMigrated: 0 });
  });

  it('replaces an existing oversized diagnostic using the current cap', () => {
    insertRow(31, 1, false);
    db.prepare(
      `INSERT INTO failure_diagnostics(listener_id, verification_id, timestamp, diagnostics_json)
       VALUES ('listener-a', 31, ?, ?)`,
    ).run(new Date(NOW - DAY).toISOString(), JSON.stringify({ payload: 'é'.repeat(200) }));
    expect(migrateLegacyHistoryRow(db, 31, { now: NOW, diagnosticMaxBytes: 256 }).diagnosticsMigrated)
      .toBe(1);
    const stored = db.prepare('SELECT diagnostics_json FROM failure_diagnostics WHERE verification_id = 31')
      .all() as { diagnostics_json: string }[];
    expect(stored).toHaveLength(1);
    expect(Buffer.byteLength(stored[0].diagnostics_json)).toBeLessThanOrEqual(256);
  });

  it('rolls back replacement when the legacy payload is invalid', () => {
    insertRow(33, 1, false, '{invalid');
    const original = JSON.stringify({ payload: 'x'.repeat(300) });
    db.prepare(
      `INSERT INTO failure_diagnostics(listener_id, verification_id, timestamp, diagnostics_json)
       VALUES ('listener-a', 33, ?, ?)`,
    ).run(new Date(NOW - DAY).toISOString(), original);
    expect(() => migrateLegacyHistoryRow(db, 33, { now: NOW, diagnosticMaxBytes: 256 })).toThrow();
    expect(db.prepare('SELECT diagnostics_json FROM failure_diagnostics WHERE verification_id = 33').get())
      .toEqual({ diagnostics_json: original });
    expect(source(33).diagnostics_json).toBe('{invalid');
  });

  it('honors the configured cap in batch migrations', () => {
    insertRow(32, 1, false, JSON.stringify({
      endpoints: Array.from({ length: 10 }, (_, index) => ({
        endpointId: `node-${index}`, state: 'completed', error: 'error'.repeat(100),
      })),
    }));
    const result = migrateLegacyHistoryBatch(db, {
      afterId: 31, throughId: 32, now: NOW, diagnosticMaxBytes: 256,
    });
    expect(result.diagnosticsMigrated).toBe(1);
    const stored = db.prepare('SELECT diagnostics_json FROM failure_diagnostics WHERE verification_id = 32')
      .get() as { diagnostics_json: string };
    expect(Buffer.byteLength(stored.diagnostics_json)).toBeLessThanOrEqual(256);
  });

  it('uses configured retention and rolls back a failed batch without clearing payloads', () => {
    insertRow(9, 3, false);
    expect(migrateLegacyHistoryRow(db, 9, { now: NOW, diagnosticRetentionDays: 2 }).diagnosticsDropped).toBe(1);
    insertRow(10, 1, false);
    insertRow(11, 1, false, '{invalid');
    expect(() => migrateLegacyHistoryBatch(db, { afterId: 9, throughId: 11, now: NOW })).toThrow();
    expect(source(10).diagnostics_json).not.toBeNull();
    expect(JSON.parse(source(10).details_json)).toHaveProperty('agreedResponse');
    expect(db.prepare('SELECT COUNT(*) AS count FROM failure_diagnostics').get()).toEqual({ count: 0 });
  });

  it('rejects invalid limits', () => {
    expect(() => migrateLegacyHistoryBatch(db, { afterId: -1, throughId: 20 })).toThrow(RangeError);
    expect(() => migrateLegacyHistoryBatch(db, { afterId: 0, throughId: 20, limit: 101 })).toThrow(RangeError);
    expect(() => migrateLegacyHistoryRow(db, 1, { diagnosticRetentionDays: 0 })).toThrow(RangeError);
    expect(() => migrateLegacyHistoryRow(db, 1, { diagnosticMaxBytes: 255 })).toThrow(RangeError);
    expect(() => migrateLegacyHistoryRow(db, 1, { diagnosticMaxBytes: 16_385 })).toThrow(RangeError);
    expect(() => migrateLegacyHistoryBatch(db, { afterId: 0, throughId: 1, diagnosticMaxBytes: 255 }))
      .toThrow(RangeError);
  });
});
