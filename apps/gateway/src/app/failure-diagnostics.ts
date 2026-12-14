import { Buffer } from 'node:buffer';
import type { DatabaseSync } from 'node:sqlite';
import type { VerificationDiagnostics } from '@quorum-gate/shared-types';
import { compactFailureDiagnostics } from './failure-diagnostic-compaction';
import type { CompactFailureDiagnostics } from './failure-diagnostic-compaction';
import {
  resolveFailureDiagnosticOptions,
  FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE,
} from './failure-diagnostic-options';
import type { FailureDiagnosticOptions } from './failure-diagnostic-options';

export { compactFailureDiagnostics } from './failure-diagnostic-compaction';
export { FAILURE_DIAGNOSTIC_MAX_BYTES } from './failure-diagnostic-options';
export type {
  CompactDiagnosticDifference,
  CompactFailureDiagnostics,
} from './failure-diagnostic-compaction';
export {
  FAILURE_DIAGNOSTIC_MAX_RECORDS,
  FAILURE_DIAGNOSTIC_MIN_BYTES,
  FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE,
  FAILURE_DIAGNOSTIC_RETENTION_DAYS,
  resolveFailureDiagnosticOptions,
} from './failure-diagnostic-options';
export type {
  FailureDiagnosticOptions,
  ResolvedFailureDiagnosticOptions,
} from './failure-diagnostic-options';

export interface FailureDiagnosticInput {
  listenerId: string;
  verificationId: number;
  timestamp: string;
  diagnostics: VerificationDiagnostics;
}

export interface StoredFailureDiagnostic {
  id: number;
  listenerId: string;
  verificationId: number;
  timestamp: string;
  diagnostics: CompactFailureDiagnostics;
}

export const FAILURE_DIAGNOSTICS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS failure_diagnostics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    listener_id TEXT NOT NULL,
    verification_id INTEGER NOT NULL,
    timestamp TEXT NOT NULL,
    diagnostics_json TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS failure_diagnostics_listener_verification
    ON failure_diagnostics(listener_id, verification_id);
  CREATE INDEX IF NOT EXISTS failure_diagnostics_timestamp_id
    ON failure_diagnostics(timestamp, id);
`;

const oversizedPruneCursors = new WeakMap<DatabaseSync, number>();

export function setupFailureDiagnostics(database: DatabaseSync): void {
  database.exec(FAILURE_DIAGNOSTICS_SCHEMA);
}

export function insertFailureDiagnostic(
  database: DatabaseSync,
  input: FailureDiagnosticInput,
  options: FailureDiagnosticOptions = {},
): number {
  const resolved = resolveFailureDiagnosticOptions(options);
  const timestampMs = Date.parse(input.timestamp);
  if (!Number.isFinite(timestampMs)) {
    throw new TypeError('Failure diagnostic timestamp must be a valid date');
  }
  if (!Number.isSafeInteger(input.verificationId) || input.verificationId < 1) {
    throw new TypeError(
      'Failure diagnostic verificationId must be a positive safe integer',
    );
  }

  const diagnostics = compactFailureDiagnostics(input.diagnostics, resolved);
  const diagnosticsJson = JSON.stringify(diagnostics);
  if (Buffer.byteLength(diagnosticsJson) > resolved.maxBytes) {
    throw new RangeError(
      `Compacted failure diagnostics exceed ${resolved.maxBytes} bytes`,
    );
  }

  const result = database
    .prepare(
      `INSERT INTO failure_diagnostics(
        listener_id, verification_id, timestamp, diagnostics_json
      ) VALUES (?, ?, ?, ?)`,
    )
    .run(
      input.listenerId,
      input.verificationId,
      new Date(timestampMs).toISOString(),
      diagnosticsJson,
    );

  return Number(result.lastInsertRowid);
}

export function readFailureDiagnostic(
  database: DatabaseSync,
  listenerId: string,
  verificationId: number,
  options: FailureDiagnosticOptions = {},
  now: Date = new Date(),
): StoredFailureDiagnostic | undefined {
  const resolved = resolveFailureDiagnosticOptions(options);
  if (!Number.isFinite(now.getTime())) {
    throw new TypeError('Failure diagnostic read time must be a valid date');
  }
  const row = database
    .prepare(
      `SELECT id, listener_id AS listenerId,
          verification_id AS verificationId, timestamp,
          diagnostics_json AS diagnosticsJson
       FROM failure_diagnostics
       WHERE listener_id = ? AND verification_id = ?
         AND length(CAST(diagnostics_json AS BLOB)) <= ?`,
    )
    .get(listenerId, verificationId, resolved.maxBytes) as
    | {
        id: number;
        listenerId: string;
        verificationId: number;
        timestamp: string;
        diagnosticsJson: string;
      }
    | undefined;
  if (!row) {
    return undefined;
  }

  const cutoff = now.getTime() - resolved.retentionDays * 86400000;
  if (Date.parse(row.timestamp) <= cutoff) {
    return undefined;
  }
  return {
    id: row.id,
    listenerId: row.listenerId,
    verificationId: row.verificationId,
    timestamp: row.timestamp,
    diagnostics: JSON.parse(row.diagnosticsJson) as CompactFailureDiagnostics,
  };
}

export function pruneFailureDiagnostics(
  database: DatabaseSync,
  options: FailureDiagnosticOptions = {},
  now: Date = new Date(),
): number {
  const resolved = resolveFailureDiagnosticOptions(options);
  if (!Number.isFinite(now.getTime())) {
    throw new TypeError('Failure diagnostic prune time must be a valid date');
  }
  const cutoff = new Date(
    now.getTime() - resolved.retentionDays * 86400000,
  ).toISOString();
  const expired = database
    .prepare(
      `DELETE FROM failure_diagnostics
       WHERE id IN (
         SELECT id FROM failure_diagnostics
         WHERE timestamp <= ?
         ORDER BY timestamp, id
         LIMIT ?
       )`,
    )
    .run(cutoff, FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE);
  const overBytes = pruneOversizedBatch(database, resolved.maxBytes);
  const overCount = database
    .prepare(
      `DELETE FROM failure_diagnostics
       WHERE id IN (
         SELECT id FROM failure_diagnostics
         ORDER BY id DESC
         LIMIT ? OFFSET ?
       )`,
    )
    .run(FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE, resolved.maxRecords);

  return Number(expired.changes) + overBytes + Number(overCount.changes);
}

function pruneOversizedBatch(database: DatabaseSync, maxBytes: number): number {
  let cursor = oversizedPruneCursors.get(database) ?? 0;
  const selectBatch = database.prepare(
    `SELECT id, length(CAST(diagnostics_json AS BLOB)) AS diagnosticsBytes
     FROM failure_diagnostics
     WHERE id > ?
     ORDER BY id
     LIMIT ?`,
  );
  let rows = selectBatch.all(
    cursor,
    FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE,
  ) as Array<{ id: number; diagnosticsBytes: number }>;

  if (rows.length === 0) {
    cursor = 0;
    rows = selectBatch.all(
      cursor,
      FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE,
    ) as Array<{ id: number; diagnosticsBytes: number }>;
  }
  if (rows.length === 0) {
    oversizedPruneCursors.delete(database);
    return 0;
  }

  oversizedPruneCursors.set(database, rows[rows.length - 1].id);
  const oversizedIds = rows
    .filter((row) => row.diagnosticsBytes > maxBytes)
    .map((row) => row.id);
  if (oversizedIds.length === 0) {
    return 0;
  }

  const placeholders = oversizedIds.map(() => '?').join(', ');
  const result = database
    .prepare(`DELETE FROM failure_diagnostics WHERE id IN (${placeholders})`)
    .run(...oversizedIds);

  return Number(result.changes);
}
