import type { DatabaseSync } from 'node:sqlite';

import type {
  DiagnosticStatus,
  VerificationDiagnostics,
} from '@quorum-gate/shared-types';

import { compactFailureDiagnostics, readFailureDiagnostic } from './failure-diagnostics';
import type { FailureDiagnosticOptions } from './failure-diagnostic-options';

export function diagnosticStatus(
  db: DatabaseSync,
  listenerId: string,
  id: number,
  options: FailureDiagnosticOptions,
): DiagnosticStatus | undefined {
  if (readFailureDiagnostic(db, listenerId, id, options)) {
    return 'available';
  }
  const row = db.prepare(
    `SELECT diagnostics_status AS status, diagnostics_json AS diagnosticsJson,
            timestamp, success
     FROM verification_history WHERE listener_id = ? AND id = ?`,
  ).get(listenerId, id) as
    | {
        status: DiagnosticStatus;
        diagnosticsJson: string | null;
        timestamp: string;
        success: number;
      }
    | undefined;

  const expired = row && (
    !row.diagnosticsJson ||
    Boolean(row.success) ||
    Date.parse(row.timestamp) <= Date.now() - (options.retentionDays ?? 7) * 86400000
  );
  return row?.status === 'available' && expired
    ? 'expired'
    : row?.status;
}

export function getDiagnostic(
  db: DatabaseSync,
  listenerId: string,
  id: number,
  options: FailureDiagnosticOptions,
): VerificationDiagnostics | null | undefined {
  const stored = readFailureDiagnostic(db, listenerId, id, options);
  if (stored) {
    return stored.diagnostics;
  }
  const row = db.prepare(
    `SELECT diagnostics_json AS diagnosticsJson, timestamp, success
     FROM verification_history WHERE listener_id = ? AND id = ?`,
  ).get(listenerId, id) as
    | { diagnosticsJson: string | null; timestamp: string; success: number }
    | undefined;
  if (!row) {
    return undefined;
  }
  return row.diagnosticsJson === null ||
    Boolean(row.success) ||
    Date.parse(row.timestamp) <= Date.now() - (options.retentionDays ?? 7) * 86400000
    ? null
    : compactFailureDiagnostics(
        JSON.parse(row.diagnosticsJson) as VerificationDiagnostics,
        options,
      );
}

export function listDiagnostics(
  db: DatabaseSync,
  listenerId: string,
  before: number,
  retentionDays: number,
): Array<{ id: number; timestamp: string }> {
  const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
  return db.prepare(
    `SELECT verification_id AS id, timestamp FROM failure_diagnostics
     WHERE listener_id = ? AND timestamp > ? AND verification_id < ?
     ORDER BY verification_id DESC LIMIT 100`,
  ).all(listenerId, cutoff, before) as Array<{ id: number; timestamp: string }>;
}
