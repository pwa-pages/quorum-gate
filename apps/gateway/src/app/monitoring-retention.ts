import type { DatabaseSync } from 'node:sqlite';

import type { GatewayConfig } from './config';
import { cleanupPerformance } from './performance-rollup-storage';
import { evictOldestPerformance } from './performance-rollup-eviction';
import { pruneFailureDiagnostics } from './failure-diagnostics';
import { compactFailureDiagnostics } from './failure-diagnostic-compaction';
import type { VerificationDiagnostics } from '@quorum-gate/shared-types';

const BATCH_SIZE = 10_000;
const DAY_MS = 86_400_000;
const TABLES = [
  'monitoring_event_snapshots',
  'monitoring_failure_diagnostics',
  'monitoring_health_snapshots',
  'verification_history',
  'failure_diagnostics',
  'provider_health',
  'performance_hourly',
  'performance_provider_hourly',
  'performance_daily',
  'performance_provider_daily',
  'performance_eviction_watermark',
] as const;

function cutoff(now: number, days: number): string {
  return new Date(
    Math.max(-8_640_000_000_000_000, now - days * DAY_MS),
  ).toISOString();
}

export function monitoringStorageBytes(db: DatabaseSync): number {
  const placeholders = TABLES.map(() => '?').join(', ');
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat
     WHERE name IN (SELECT name FROM sqlite_schema WHERE name IN (${placeholders})
       OR tbl_name IN (${placeholders}))`,
    )
    .get(...TABLES, ...TABLES) as { bytes: number };
  return row.bytes;
}

export function maintainMonitoring(
  db: DatabaseSync,
  config: GatewayConfig,
  now = Date.now(),
): { bytes: number; overBudget: boolean } {
  const embedded = db
    .prepare(
      `SELECT id, listener_id AS listenerId, timestamp,
       json_extract(event_json, '$.diagnostics') AS diagnostics
     FROM monitoring_event_snapshots
     WHERE json_type(event_json, '$.diagnostics') IS NOT NULL ORDER BY id LIMIT 1000`,
    )
    .all() as Array<{
    id: number;
    listenerId: string;
    timestamp: string;
    diagnostics: string;
  }>;
  const insertDiagnostic = db.prepare(
    'INSERT OR IGNORE INTO monitoring_failure_diagnostics(id, listener_id, timestamp, diagnostics_json) VALUES (?, ?, ?, ?)',
  );
  const stripDiagnostic = db.prepare(
    "UPDATE monitoring_event_snapshots SET event_json = json_remove(event_json, '$.diagnostics') WHERE id = ?",
  );
  for (const row of embedded) {
    const compact = compactFailureDiagnostics(
      JSON.parse(row.diagnostics) as VerificationDiagnostics,
      {
        maxBytes: config.diagnosticMaxBytes,
      },
    );
    insertDiagnostic.run(
      row.id,
      row.listenerId,
      row.timestamp,
      JSON.stringify(compact),
    );
    stripDiagnostic.run(row.id);
  }
  const legacyHistory = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'verification_history'",
    )
    .get();
  if (legacyHistory) {
    db.prepare(
      `DELETE FROM verification_history WHERE id IN
       (SELECT id FROM verification_history
        WHERE id <= COALESCE((SELECT id FROM verification_history ORDER BY id LIMIT 1 OFFSET 999), 9223372036854775807)
          AND timestamp < ? ORDER BY id LIMIT 1000)`,
    ).run(cutoff(now, config.monitoringRetention));
    db.prepare(
      `DELETE FROM verification_history WHERE id IN
       (SELECT id FROM verification_history WHERE id <= COALESCE(
         (SELECT id FROM verification_history ORDER BY id DESC LIMIT 1 OFFSET ?), 0)
        ORDER BY id LIMIT ?)`,
    ).run(config.monitoringMaxRecords, BATCH_SIZE);
  }
  const legacyDiagnostics = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'failure_diagnostics'",
    )
    .get();
  if (legacyDiagnostics) {
    pruneFailureDiagnostics(
      db,
      {
        retentionDays: Math.min(
          config.diagnosticRetentionDays,
          Math.floor((now + 8_640_000_000_000_000) / DAY_MS),
        ),
        maxRecords: config.diagnosticMaxRecords,
        maxBytes: config.diagnosticMaxBytes,
      },
      new Date(now),
    );
  }
  db.prepare(
    `DELETE FROM monitoring_event_snapshots WHERE id IN
     (SELECT id FROM monitoring_event_snapshots WHERE timestamp < ?
       AND json_type(event_json, '$.diagnostics') IS NULL ORDER BY timestamp LIMIT ?)`,
  ).run(cutoff(now, config.monitoringRetention), BATCH_SIZE);
  db.prepare(
    `DELETE FROM monitoring_event_snapshots WHERE id IN
     (SELECT id FROM monitoring_event_snapshots
       WHERE json_type(event_json, '$.diagnostics') IS NULL AND id <= COALESCE(
         (SELECT id FROM monitoring_event_snapshots ORDER BY id DESC LIMIT 1 OFFSET ?), 0)
       ORDER BY id LIMIT ?)`,
  ).run(config.monitoringMaxRecords, BATCH_SIZE);
  db.prepare(
    `DELETE FROM monitoring_failure_diagnostics WHERE id IN
     (SELECT id FROM monitoring_failure_diagnostics WHERE timestamp < ? ORDER BY timestamp LIMIT ?)`,
  ).run(cutoff(now, config.diagnosticRetentionDays), BATCH_SIZE);
  db.prepare(
    `DELETE FROM monitoring_failure_diagnostics WHERE id IN
     (SELECT id FROM monitoring_failure_diagnostics WHERE id <= COALESCE(
       (SELECT id FROM monitoring_failure_diagnostics ORDER BY id DESC LIMIT 1 OFFSET ?), 0)
      ORDER BY id LIMIT ?)`,
  ).run(config.diagnosticMaxRecords, BATCH_SIZE);
  db.prepare(
    `DELETE FROM monitoring_health_snapshots WHERE rowid IN
     (SELECT rowid FROM monitoring_health_snapshots ORDER BY timestamp DESC, rowid DESC LIMIT -1 OFFSET ?)`,
  ).run(2048);
  const maxDays = Math.floor((now + 8_640_000_000_000_000) / DAY_MS);
  cleanupPerformance(db, now, 1000, {
    hourlyDays: Math.min(config.hourlyAggregateRetentionDays, maxDays),
    dailyDays: Math.min(config.dailyAggregateRetentionDays, maxDays),
  });
  const bytes = monitoringStorageBytes(db);
  if (bytes > config.monitoringStorageBudgetBytes) {
    const count = db
      .prepare('SELECT COUNT(*) AS count FROM monitoring_event_snapshots')
      .get() as { count: number };
    const target =
      count.count > 0
        ? Math.min(
            BATCH_SIZE,
            Math.max(
              1,
              Math.ceil(
                (count.count * (bytes - config.monitoringStorageBudgetBytes)) /
                  bytes,
              ),
            ),
          )
        : 0;
    if (target > 0) {
      db.prepare(
        `DELETE FROM monitoring_event_snapshots WHERE id IN
         (SELECT id FROM monitoring_event_snapshots
          WHERE json_type(event_json, '$.diagnostics') IS NULL ORDER BY id LIMIT ?)`,
      ).run(target);
    }
    if (legacyHistory) {
      db.prepare(
        'DELETE FROM verification_history WHERE id IN (SELECT id FROM verification_history ORDER BY id LIMIT 1000)',
      ).run();
    }
    if (legacyDiagnostics) {
      db.prepare(
        'DELETE FROM failure_diagnostics WHERE id IN (SELECT id FROM failure_diagnostics ORDER BY id LIMIT 1000)',
      ).run();
    }
    db.prepare(
      'DELETE FROM monitoring_failure_diagnostics WHERE id IN (SELECT id FROM monitoring_failure_diagnostics ORDER BY id LIMIT 1000)',
    ).run();
    evictOldestPerformance(db, 1000);
    if (target === 0) {
      db.prepare(
        'DELETE FROM monitoring_health_snapshots WHERE rowid IN (SELECT rowid FROM monitoring_health_snapshots ORDER BY timestamp LIMIT 1000)',
      ).run();
      const legacyHealth = db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'provider_health'",
        )
        .get();
      if (legacyHealth) {
        db.prepare(
          'DELETE FROM provider_health WHERE rowid IN (SELECT rowid FROM provider_health LIMIT 1000)',
        ).run();
      }
    }
  }
  const remaining =
    bytes > config.monitoringStorageBudgetBytes
      ? monitoringStorageBytes(db)
      : bytes;
  return {
    bytes: remaining,
    overBudget: remaining > config.monitoringStorageBudgetBytes,
  };
}
