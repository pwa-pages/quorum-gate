import type { DatabaseSync } from 'node:sqlite';
import type {
  NumericStatistics,
  PerformanceAggregate,
  PerformanceFilter,
  RequestPerformanceSample,
} from '@quorum-gate/shared-types';
import { livePerformanceRows } from './live-performance-rows';
import type {
  Granularity,
  MetricMap,
  PersistentPerformanceResult,
  ProviderRow,
  RollupRow,
} from './persistent-performance-types';
import { BadRequestError } from './errors';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const MAX_QUERY_ROWS = 10_000;

export type PerformanceRowsCache = Map<string, { rows: RollupRow[]; providerRows: ProviderRow[] }>;

export function queryPerformance(
  db: DatabaseSync,
  granularity: Granularity,
  filter: PerformanceFilter = {},
  options: {
    runtime?: Record<string, unknown>;
    droppedMonitoringEvents?: number;
    now?: number;
    retentionDays?: number;
    liveSamples?: readonly RequestPerformanceSample[];
    cache?: PerformanceRowsCache;
    includePartialBucket?: boolean;
  } = {},
): PersistentPerformanceResult {
  const bucketMs = granularity === 'hourly' ? HOUR_MS : DAY_MS;
  const now = options.now ?? Date.now();
  const retentionDays = options.retentionDays ?? (granularity === 'hourly' ? 30 : 90);
  if (!Number.isSafeInteger(retentionDays) || retentionDays < 1) {
    throw new RangeError('Performance retention days must be a positive safe integer');
  }
  const retentionMs = retentionDays * DAY_MS;
  if (!Number.isFinite(now) || (filter.since !== undefined && !Number.isFinite(filter.since))) {
    throw new RangeError('Performance query timestamps must be finite');
  }
  const requestedSince = Math.max(filter.since ?? now - retentionMs, now - retentionMs, -8_639_999_900_000_000);
  const firstBucket = (options.includePartialBucket ? Math.floor : Math.ceil)(requestedSince / bucketMs) * bucketMs;
  const lastBucket = Math.floor(now / bucketMs) * bucketMs;
  const where = buildWhere(filter, new Date(firstBucket).toISOString(), new Date(lastBucket).toISOString());
  const watermark = db.prepare(
    'SELECT bucket_start FROM performance_eviction_watermark WHERE granularity = ?',
  ).get(granularity) as { bucket_start: string } | undefined;
  if (watermark) {
    where.sql += ' AND bucket_start > ?';
    where.parameters.push(watermark.bucket_start);
  }
  const source = filter.providerId
    ? `performance_provider_${granularity}`
    : `performance_${granularity}`;
  const key = JSON.stringify([granularity, where.sql, where.parameters]);
  let cached = options.cache?.get(key);
  if (!cached) {
    const rows = db.prepare(
      `SELECT bucket_start, listener_id, method, outcome, requests, metrics_json
       FROM ${source} WHERE ${where.sql} ORDER BY bucket_start LIMIT ?`,
    ).all(...where.parameters, MAX_QUERY_ROWS + 1) as unknown as RollupRow[];
    const providerRows = db.prepare(
      `SELECT bucket_start, listener_id, method, outcome, requests, metrics_json,
              endpoint_id, endpoint_name, completed, successes, timeouts, cancellations
       FROM performance_provider_${granularity} WHERE ${where.sql}
       ORDER BY bucket_start, endpoint_id LIMIT ?`,
    ).all(...where.parameters, MAX_QUERY_ROWS + 1) as unknown as ProviderRow[];
    cached = { rows, providerRows };
    if (options.cache && rows.length + providerRows.length <= 2000) {
      if (options.cache.size >= 2) {
        options.cache.clear();
      }
      options.cache.set(key, cached);
    }
  }
  const rows = [...cached.rows];
  const providerRows = [...cached.providerRows];
  if (rows.length > MAX_QUERY_ROWS || providerRows.length > MAX_QUERY_ROWS) {
    throw new BadRequestError(
      'Performance query exceeds the result limit; narrow the time range or filters',
    );
  }
  const live = livePerformanceRows(
    options.liveSamples ?? [],
    filter,
    bucketMs,
    firstBucket,
    lastBucket,
    watermark?.bucket_start,
  );
  rows.push(...live.rows);
  providerRows.push(...live.providerRows);

  const counts = countOutcomes(rows);
  const byMethod = groupRows(rows, (row) => row.method || 'unknown').map(([method, group]) => {
    const outcomes = countOutcomes(group);
    return {
      method,
      requestDuration: combine(group, 'requestDurationMs'),
      timeToQuorum: combine(group, 'timeToQuorumMs'),
      timeToFinalDecision: combine(group, 'timeToFinalDecisionMs'),
      waitingAfterQuorum: combine(group, 'waitingAfterQuorumMs'),
      successRate: outcomes.total ? outcomes.successful / outcomes.total : null,
    };
  });
  const byProvider = providerStatistics(providerRows);
  const timeSeries = groupRows(rows, (row) => row.bucket_start).map(([bucket, group]) => {
    const outcomes = countOutcomes(group);
    return {
      timestamp: bucket,
      requestDurationAverage: combine(group, 'requestDurationMs').average,
      requestDurationP95: null,
      timeToQuorumAverage: combine(group, 'timeToQuorumMs').average,
      timeToFinalDecisionAverage: combine(group, 'timeToFinalDecisionMs').average,
      successful: outcomes.successful,
      rejected: outcomes.rejected,
      failed: outcomes.failed,
    };
  });

  let firstActiveBucket = Number.POSITIVE_INFINITY;
  let lastActiveBucket = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const bucketTimestamp = Date.parse(row.bucket_start);
    firstActiveBucket = Math.min(firstActiveBucket, bucketTimestamp);
    lastActiveBucket = Math.max(lastActiveBucket, bucketTimestamp);
  }
  const elapsedSeconds = Number.isFinite(firstActiveBucket)
    ? (lastActiveBucket + bucketMs - firstActiveBucket) / 1000
    : 0;

  return {
    overview: {
      requestsPerSecond: elapsedSeconds ? counts.total / elapsedSeconds : 0,
      requestDuration: combine(rows, 'requestDurationMs'),
      timeToQuorum: combine(rows, 'timeToQuorumMs'),
      timeToFinalDecision: combine(rows, 'timeToFinalDecisionMs'),
      waitingAfterQuorum: combine(rows, 'waitingAfterQuorumMs'),
      successRate: counts.total ? counts.successful / counts.total : null,
      failureRate: counts.total ? (counts.rejected + counts.failed) / counts.total : null,
    },
    byMethod,
    byProvider,
    timeSeries,
    runtime: options.runtime ?? {},
    droppedMonitoringEvents: options.droppedMonitoringEvents ?? 0,
    samples: [],
    aggregation: {
      granularity,
      bucketMs,
      percentileStatisticsAvailable: false,
      samplesAvailable: false,
      budgetEvictedThrough: watermark?.bucket_start ?? null,
    },
  };
}

function buildWhere(
  filter: PerformanceFilter,
  from: string,
  through: string,
): { sql: string; parameters: (string | number)[] } {
  const conditions = ['bucket_start >= ?', 'bucket_start <= ?'];
  const parameters: (string | number)[] = [from, through];
  for (const [field, column] of [
    ['listenerId', 'listener_id'],
    ['method', 'method'],
    ['consensusStrategy', 'consensus_strategy'],
    ['quorum', 'quorum'],
    ['configurationRevision', 'configuration_revision'],
    ['outcome', 'outcome'],
  ] as const) {
    const value = filter[field];
    if (value !== undefined) {
      conditions.push(`${column} = ?`);
      parameters.push(field === 'method' ? value || '' : value);
    }
  }
  if (filter.providerId) {
    conditions.push('endpoint_id = ?');
    parameters.push(filter.providerId);
  }

  return { sql: conditions.join(' AND '), parameters };
}

function combine(rows: RollupRow[], metric: string): NumericStatistics {
  let count = 0;
  let sum = 0;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const row of rows) {
    const value = (JSON.parse(row.metrics_json) as MetricMap)[metric];
    if (value) {
      count += value.count;
      sum += value.sum;
      min = Math.min(min, value.min);
      max = Math.max(max, value.max);
    }
  }
  return {
    count,
    average: count ? sum / count : null,
    min: count ? min : null,
    max: count ? max : null,
    p50: null,
    p95: null,
    p99: null,
  };
}

function countOutcomes(rows: RollupRow[]): {
  total: number;
  successful: number;
  rejected: number;
  failed: number;
} {
  return rows.reduce((counts, row) => {
    counts.total += row.requests;
    if (row.outcome === 'success') {
      counts.successful += row.requests;
    }
    if (row.outcome === 'rejected') {
      counts.rejected += row.requests;
    }
    if (row.outcome === 'failed') {
      counts.failed += row.requests;
    }
    return counts;
  }, { total: 0, successful: 0, rejected: 0, failed: 0 });
}

function providerStatistics(rows: ProviderRow[]): PerformanceAggregate['byProvider'] {
  return groupRows(rows, (row) => row.endpoint_id).map(([providerId, group]) => {
    const first = group[0];
    const requestCount = group.reduce((total, row) => total + row.requests, 0);
    const completedCount = group.reduce((total, row) => total + row.completed, 0);
    const successes = group.reduce((total, row) => total + row.successes, 0);
    const timeouts = group.reduce((total, row) => total + row.timeouts, 0);
    const cancellations = group.reduce((total, row) => total + row.cancellations, 0);
    return {
      providerId,
      providerName: first.endpoint_name ?? undefined,
      requestCount,
      completedCount,
      responseDuration: combine(group, 'httpDurationMs'),
      queueDuration: combine(group, 'queueDurationMs'),
      validationDuration: combine(group, 'providerValidationDurationMs'),
      normalizationDuration: combine(group, 'normalizationDurationMs'),
      successRate: requestCount ? successes / requestCount : null,
      timeoutRate: requestCount ? timeouts / requestCount : null,
      cancellationRate: requestCount ? cancellations / requestCount : null,
    };
  });
}

function groupRows<T extends RollupRow>(
  rows: T[],
  keyFor: (row: T) => string,
): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyFor(row);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }

  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
}
