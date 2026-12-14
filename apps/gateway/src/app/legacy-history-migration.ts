import type { DatabaseSync } from 'node:sqlite';

import type { VerificationDiagnostics } from '@quorum-gate/shared-types';

import {
  insertFailureDiagnostic,
  resolveFailureDiagnosticOptions,
} from './failure-diagnostics';

const DEFAULT_BATCH_SIZE = 8;
const MAX_BATCH_SIZE = 100;
const DAY_MS = 86_400_000;
const MAX_LEGACY_PAYLOAD_BYTES = 128 * 1024;
const LEGACY_COLUMNS = `
  id, listener_id, timestamp, success,
  CASE WHEN length(CAST(details_json AS BLOB)) <= ${MAX_LEGACY_PAYLOAD_BYTES}
       THEN details_json END AS details_json,
  CASE WHEN length(CAST(details_json AS BLOB)) > ${MAX_LEGACY_PAYLOAD_BYTES}
       THEN 1 ELSE 0 END AS details_oversized,
  CASE WHEN length(CAST(diagnostics_json AS BLOB)) <= ${MAX_LEGACY_PAYLOAD_BYTES}
       THEN diagnostics_json END AS diagnostics_json,
  CASE WHEN length(CAST(diagnostics_json AS BLOB)) > ${MAX_LEGACY_PAYLOAD_BYTES}
       THEN 1 ELSE 0 END AS diagnostics_oversized
`;

type LegacyRow = {
  id: number;
  listener_id: string;
  timestamp: string;
  success: number;
  details_json: string | null;
  diagnostics_json: string | null;
  details_oversized: number;
  diagnostics_oversized: number;
};

export interface LegacyMigrationSettings {
  now?: number;
  diagnosticRetentionDays?: number;
  diagnosticMaxBytes?: number;
}

export interface LegacyHistoryMigrationOptions extends LegacyMigrationSettings {
  afterId: number;
  throughId: number;
  limit?: number;
}

export interface LegacyHistoryMigrationCounts {
  scanned: number;
  detailsSanitized: number;
  diagnosticsMigrated: number;
  diagnosticsDropped: number;
}

export interface LegacyHistoryMigrationResult extends LegacyHistoryMigrationCounts {
  nextAfterId: number;
  complete: boolean;
}

export function migrateLegacyHistoryRow(
  db: DatabaseSync,
  id: number,
  options: LegacyMigrationSettings = {},
): LegacyHistoryMigrationCounts {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new RangeError('Legacy history id must be a positive safe integer');
  }
  const settings = validateSettings(options);

  return withSavepoint(db, () => {
    const row = db.prepare(
      `SELECT ${LEGACY_COLUMNS}
       FROM verification_history WHERE id = ?`,
    ).get(id) as LegacyRow | undefined;
    const counts = emptyCounts();
    if (row) {
      migrateRow(db, row, settings.now, settings.retentionDays, settings.maxBytes, counts);
    }

    return counts;
  });
}

export function migrateLegacyHistoryBatch(
  db: DatabaseSync,
  options: LegacyHistoryMigrationOptions,
): LegacyHistoryMigrationResult {
  const { afterId, throughId } = options;
  const limit = options.limit ?? DEFAULT_BATCH_SIZE;
  if (!Number.isSafeInteger(afterId) || afterId < 0
    || !Number.isSafeInteger(throughId) || throughId < afterId) {
    throw new RangeError('Legacy history migration range must use valid ordered ids');
  }
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BATCH_SIZE) {
    throw new RangeError(`Legacy history migration limit must be between 1 and ${MAX_BATCH_SIZE}`);
  }
  const settings = validateSettings(options);

  return withSavepoint(db, () => {
    const rows = db.prepare(
      `SELECT ${LEGACY_COLUMNS}
       FROM verification_history WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`,
    ).all(afterId, throughId, limit) as unknown as LegacyRow[];
    const counts = emptyCounts();
    for (const row of rows) {
      migrateRow(db, row, settings.now, settings.retentionDays, settings.maxBytes, counts);
    }
    const nextAfterId = rows.length ? rows[rows.length - 1].id : afterId;

    return {
      ...counts,
      nextAfterId,
      complete: rows.length < limit || nextAfterId >= throughId,
    };
  });
}

function migrateRow(
  db: DatabaseSync,
  row: LegacyRow,
  now: number,
  retentionDays: number,
  maxBytes: number,
  counts: LegacyHistoryMigrationCounts,
): void {
  counts.scanned++;
  if (row.details_oversized) {
    db.prepare('UPDATE verification_history SET details_json = NULL WHERE id = ?')
      .run(row.id);
    counts.detailsSanitized++;
  } else if (row.details_json !== null) {
    const details: unknown = JSON.parse(row.details_json);
    if (details && typeof details === 'object' && !Array.isArray(details)
      && Object.prototype.hasOwnProperty.call(details, 'agreedResponse')) {
      const object = details as Record<string, unknown>;
      delete object.agreedResponse;
      db.prepare('UPDATE verification_history SET details_json = ? WHERE id = ?')
        .run(JSON.stringify(object), row.id);
      counts.detailsSanitized++;
    }
  }
  if (row.diagnostics_json === null && !row.diagnostics_oversized) {
    return;
  }
  let timestamp = 0;
  if (!row.success) {
    timestamp = Date.parse(row.timestamp);
    if (!Number.isFinite(timestamp)) {
      throw new TypeError(`Legacy history row ${row.id} has an invalid timestamp`);
    }
  }

  if (!row.success && timestamp >= now - retentionDays * DAY_MS) {
    db.prepare(
      `DELETE FROM failure_diagnostics
       WHERE listener_id = ? AND verification_id = ?
         AND length(CAST(diagnostics_json AS BLOB)) > ?`,
    ).run(row.listener_id, row.id, maxBytes);
    const existing = db.prepare(
      'SELECT 1 FROM failure_diagnostics WHERE listener_id = ? AND verification_id = ? LIMIT 1',
    ).get(row.listener_id, row.id);
    if (!existing) {
      const diagnostics: VerificationDiagnostics = row.diagnostics_oversized
        ? {
            endpoints: [],
            omitted: 'Legacy diagnostic omitted because it exceeded the migration size limit.',
          }
        : JSON.parse(row.diagnostics_json ?? '') as VerificationDiagnostics;
      insertFailureDiagnostic(db, {
        listenerId: row.listener_id,
        verificationId: row.id,
        timestamp: row.timestamp,
        diagnostics,
      }, { maxBytes });
      counts.diagnosticsMigrated++;
    }
    db.prepare(
      `UPDATE verification_history SET diagnostics_json = NULL, diagnostics_status = 'available'
       WHERE id = ?`,
    ).run(row.id);
  } else {
    db.prepare(
      `UPDATE verification_history SET diagnostics_json = NULL, diagnostics_status = 'expired'
       WHERE id = ?`,
    ).run(row.id);
    counts.diagnosticsDropped++;
  }
}

function emptyCounts(): LegacyHistoryMigrationCounts {
  return { scanned: 0, detailsSanitized: 0, diagnosticsMigrated: 0, diagnosticsDropped: 0 };
}

function validateSettings(
  options: LegacyMigrationSettings,
): { now: number; retentionDays: number; maxBytes: number } {
  const now = options.now ?? Date.now();
  const { retentionDays, maxBytes } = resolveFailureDiagnosticOptions({
    retentionDays: options.diagnosticRetentionDays,
    maxBytes: options.diagnosticMaxBytes,
  });
  if (!Number.isFinite(now)) {
    throw new RangeError('Migration timestamp must be finite');
  }

  return { now, retentionDays, maxBytes };
}

function withSavepoint<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('SAVEPOINT legacy_history_migration');
  try {
    const result = operation();
    db.exec('RELEASE legacy_history_migration');
    return result;
  } catch (error) {
    db.exec('ROLLBACK TO legacy_history_migration; RELEASE legacy_history_migration');
    throw error;
  }
}
