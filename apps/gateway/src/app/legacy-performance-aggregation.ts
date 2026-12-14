import type { DatabaseSync } from 'node:sqlite';

import type { RequestPerformanceSample } from '@quorum-gate/shared-types';

import { recordPerformanceSample } from './performance-rollup-storage';
import type { RollupSampleInput } from './persistent-performance-types';

const DAY_MS = 86_400_000;
const MAX_DETAILS_BYTES = 64 * 1024;

export interface LegacyPerformanceAggregationOptions {
  now?: number;
  dailyRetentionDays?: number;
}

export type LegacyPerformanceAggregationResult =
  | { status: 'missing' | 'already-recorded' | 'expired' }
  | { status: 'recorded'; details: 'available' | 'missing' | 'invalid' | 'oversized' };

type LegacyRow = {
  id: number;
  listener_id: string;
  timestamp: string;
  duration_ms: number;
  method: string | null;
  success: number;
  outcome: string | null;
};
type LegacyDetails = {
  state: 'available' | 'missing' | 'invalid' | 'oversized';
  strategy?: unknown;
  quorum?: unknown;
};

/**
 * Backfills one history row before it is deleted. Call after the history column
 * and performance schema have been created; neither is initialized here.
 */
export function aggregateLegacyHistoryRow(
  db: DatabaseSync,
  id: number,
  options: LegacyPerformanceAggregationOptions = {},
): LegacyPerformanceAggregationResult {
  if (!Number.isSafeInteger(id) || id < 1) {
    throw new RangeError('Legacy history id must be a positive safe integer');
  }
  const now = options.now ?? Date.now();
  const retentionDays = options.dailyRetentionDays ?? 90;
  if (!Number.isFinite(now) || !Number.isSafeInteger(retentionDays) || retentionDays < 1
    || !Number.isFinite(now - retentionDays * DAY_MS)) {
    throw new RangeError('Invalid legacy performance retention settings');
  }
  db.exec('SAVEPOINT legacy_performance_aggregation');
  try {
    const state = db.prepare(
      'SELECT aggregates_recorded, timestamp FROM verification_history WHERE id = ?',
    ).get(id) as { aggregates_recorded: number; timestamp: string } | undefined;
    if (!state) {
      db.exec('RELEASE legacy_performance_aggregation');
      return { status: 'missing' };
    }
    if (state.aggregates_recorded === 1) {
      db.exec('RELEASE legacy_performance_aggregation');
      return { status: 'already-recorded' };
    }
    if (state.aggregates_recorded !== 0) {
      throw new Error(`Invalid aggregate flag for history row ${id}`);
    }
    const timestamp = Date.parse(state.timestamp);
    if (!Number.isFinite(timestamp)) {
      throw new TypeError(`History row ${id} has an invalid timestamp`);
    }
    if (timestamp < now - retentionDays * DAY_MS) {
      markRecorded(db, id);
      db.exec('RELEASE legacy_performance_aggregation');
      return { status: 'expired' };
    }

    const row = db.prepare(`
      SELECT id, listener_id, timestamp, duration_ms, method, success, outcome
      FROM verification_history WHERE id = ?
    `).get(id) as LegacyRow | undefined;
    if (!row) {
      throw new Error(`History row ${id} disappeared during aggregation`);
    }

    const details = readDetails(db, id);
    recordPerformanceSample(db, toSample(row, details));
    markRecorded(db, id);
    db.exec('RELEASE legacy_performance_aggregation');

    return { status: 'recorded', details: details.state };
  } catch (error) {
    db.exec('ROLLBACK TO legacy_performance_aggregation; RELEASE legacy_performance_aggregation');
    throw error;
  }
}

function readDetails(db: DatabaseSync, id: number): LegacyDetails {
  const row = db.prepare(`
    SELECT CASE WHEN details_json IS NULL THEN 'missing'
           WHEN length(substr(CAST(details_json AS BLOB), 1, ?)) > ? THEN 'oversized'
           ELSE 'present' END AS state,
      CASE WHEN length(substr(CAST(details_json AS BLOB), 1, ?)) <= ?
           THEN details_json END AS details
    FROM verification_history WHERE id = ?
  `).get(MAX_DETAILS_BYTES + 1, MAX_DETAILS_BYTES, MAX_DETAILS_BYTES + 1, MAX_DETAILS_BYTES, id) as {
    state: 'missing' | 'oversized' | 'present';
    details: string | null;
  };
  if (row.state !== 'present') {
    return { state: row.state };
  }
  let value: unknown;
  try {
    value = JSON.parse(row.details ?? '');
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return { state: 'invalid' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { state: 'available' };
  }
  const consensus = (value as Record<string, unknown>).consensus;
  if (!consensus || typeof consensus !== 'object' || Array.isArray(consensus)) {
    return { state: 'available' };
  }
  const metadata = consensus as Record<string, unknown>;

  return { state: 'available', strategy: metadata.strategy, quorum: metadata.requiredQuorum };
}

function markRecorded(db: DatabaseSync, id: number): void {
  const updated = db.prepare(
    'UPDATE verification_history SET aggregates_recorded = 1 WHERE id = ? AND aggregates_recorded = 0',
  ).run(id);
  if (Number(updated.changes) !== 1) {
    throw new Error(`Could not mark history row ${id} as aggregated`);
  }
}

function toSample(row: LegacyRow, details: LegacyDetails): RollupSampleInput {
  if (!Number.isFinite(row.duration_ms) || row.duration_ms < 0) {
    throw new TypeError(`History row ${row.id} has an invalid duration`);
  }
  if (row.success !== 0 && row.success !== 1) {
    throw new TypeError(`History row ${row.id} has an invalid success flag`);
  }

  let outcome: RequestPerformanceSample['outcome'];
  if (row.outcome === null) {
    outcome = row.success ? 'success' : 'failed';
  } else if (row.outcome === 'success' || row.outcome === 'failed' || row.outcome === 'rejected') {
    outcome = row.outcome;
  } else {
    throw new TypeError(`History row ${row.id} has an invalid outcome`);
  }

  return {
    timestamp: row.timestamp,
    listenerId: row.listener_id,
    blockchain: '',
    method: row.method,
    consensusStrategy: typeof details.strategy === 'string' ? details.strategy : '',
    quorum: typeof details.quorum === 'number' && Number.isSafeInteger(details.quorum) && details.quorum > 0
      ? details.quorum : 0,
    configurationRevision: '',
    outcome,
    requestDurationMs: row.duration_ms,
    validationDurationMs: null,
    timeToQuorumMs: null,
    timeToFinalDecisionMs: null,
    waitingAfterQuorumMs: null,
    providerTimings: [],
  };
}
