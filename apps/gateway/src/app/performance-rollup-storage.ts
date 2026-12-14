import type { DatabaseSync } from 'node:sqlite';
import type { RequestPerformanceSample } from '@quorum-gate/shared-types';
import type {
  Granularity,
  MetricMap,
  RollupSampleInput,
} from './persistent-performance-types';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const CLEANUP_BATCH_SIZE = 1000;

export interface PerformanceRetentionDays {
  hourlyDays?: number;
  dailyDays?: number;
}

export { ensurePerformanceSchema } from './performance-rollup-schema';

export function recordPerformanceSample(
  db: DatabaseSync,
  input: RollupSampleInput,
): void {
  recordPerformanceSamples(db, [input]);
}

export function validatePerformanceSample(input: RollupSampleInput): void {
  const timestamp = input.timestamp ?? new Date().toISOString();
  if (!Number.isFinite(Date.parse(timestamp))) {
    throw new TypeError(
      'Performance sample timestamp must be a valid ISO date',
    );
  }
}

export function recordPerformanceSamples(
  db: DatabaseSync,
  inputs: RollupSampleInput[],
): void {
  type Provider = RequestPerformanceSample['providerTimings'][number];
  const requests = new Map<
    string,
    { granularity: Granularity; bucket: string; samples: RollupSampleInput[] }
  >();
  const providers = new Map<
    string,
    {
      granularity: Granularity;
      bucket: string;
      samples: Array<{ sample: RollupSampleInput; provider: Provider }>;
    }
  >();
  for (const input of inputs) {
    validatePerformanceSample(input);
    const timestampMs = Date.parse(input.timestamp ?? new Date().toISOString());
    for (const granularity of ['hourly', 'daily'] as const) {
      const bucketMs = granularity === 'hourly' ? HOUR_MS : DAY_MS;
      const bucket = new Date(
        Math.floor(timestampMs / bucketMs) * bucketMs,
      ).toISOString();
      const dimensions = getDimensions(bucket, input);
      const key = JSON.stringify([granularity, ...dimensions]);
      let request = requests.get(key);
      if (!request) {
        request = { granularity, bucket, samples: [] };
        requests.set(key, request);
      }
      request.samples.push(input);
      for (const provider of input.providerTimings) {
        const providerKey = JSON.stringify([
          granularity,
          ...dimensions,
          provider.endpointId,
        ]);
        let group = providers.get(providerKey);
        if (!group) {
          group = { granularity, bucket, samples: [] };
          providers.set(providerKey, group);
        }
        group.samples.push({ sample: input, provider });
      }
    }
  }

  db.exec('SAVEPOINT record_performance_sample');
  try {
    for (const group of requests.values()) {
      upsertRequest(db, group.granularity, group.bucket, group.samples);
    }
    for (const group of providers.values()) {
      upsertProvider(db, group.granularity, group.bucket, group.samples);
    }
    db.exec('RELEASE record_performance_sample');
  } catch (error) {
    db.exec(
      'ROLLBACK TO record_performance_sample; RELEASE record_performance_sample',
    );
    throw error;
  }
}

export function cleanupPerformance(
  db: DatabaseSync,
  now = Date.now(),
  batchSize = CLEANUP_BATCH_SIZE,
  retention: PerformanceRetentionDays = {},
): { hourly: number; daily: number } {
  if (
    !Number.isSafeInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > CLEANUP_BATCH_SIZE
  ) {
    throw new RangeError(
      `Cleanup batch size must be between 1 and ${CLEANUP_BATCH_SIZE}`,
    );
  }
  const hourlyDays = retention.hourlyDays ?? 30;
  const dailyDays = retention.dailyDays ?? 90;
  if (
    !Number.isSafeInteger(hourlyDays) ||
    hourlyDays < 1 ||
    !Number.isSafeInteger(dailyDays) ||
    dailyDays < 1
  ) {
    throw new RangeError(
      'Performance retention days must be positive safe integers',
    );
  }
  const hourlyCutoff = new Date(now - hourlyDays * DAY_MS).toISOString();
  const dailyCutoff = new Date(now - dailyDays * DAY_MS).toISOString();
  const hourly =
    deleteBatch(db, 'performance_hourly', hourlyCutoff, batchSize) +
    deleteBatch(db, 'performance_provider_hourly', hourlyCutoff, batchSize);
  const daily =
    deleteBatch(db, 'performance_daily', dailyCutoff, batchSize) +
    deleteBatch(db, 'performance_provider_daily', dailyCutoff, batchSize);

  return { hourly, daily };
}

function upsertRequest(
  db: DatabaseSync,
  granularity: Granularity,
  bucketStart: string,
  samples: RollupSampleInput[],
): void {
  const table = `performance_${granularity}`;
  const dimensions = getDimensions(bucketStart, samples[0]);
  const existing = db
    .prepare(
      `SELECT id, requests, metrics_json FROM ${table}
     WHERE bucket_start = ? AND listener_id = ? AND blockchain = ? AND method = ?
       AND consensus_strategy = ? AND quorum = ? AND configuration_revision = ? AND outcome = ?`,
    )
    .get(...dimensions) as
    { id: number; requests: number; metrics_json: string } | undefined;
  const metrics = existing
    ? (JSON.parse(existing.metrics_json) as MetricMap)
    : {};
  for (const sample of samples) {
    addRequestMetrics(metrics, sample);
  }
  if (existing) {
    db.prepare(
      `UPDATE ${table} SET requests = ?, metrics_json = ? WHERE id = ?`,
    ).run(
      existing.requests + samples.length,
      JSON.stringify(metrics),
      existing.id,
    );
  } else {
    db.prepare(
      `INSERT INTO ${table}(bucket_start, listener_id, blockchain, method, consensus_strategy,
        quorum, configuration_revision, outcome, requests, metrics_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(...dimensions, samples.length, JSON.stringify(metrics));
  }
}

function upsertProvider(
  db: DatabaseSync,
  granularity: Granularity,
  bucketStart: string,
  samples: Array<{
    sample: RollupSampleInput;
    provider: RequestPerformanceSample['providerTimings'][number];
  }>,
): void {
  const { sample, provider } = samples[0];
  const table = `performance_provider_${granularity}`;
  const dimensions = [
    ...getDimensions(bucketStart, sample),
    provider.endpointId,
  ];
  const existing = db
    .prepare(
      `SELECT id, requests, completed, successes, timeouts, cancellations, metrics_json
     FROM ${table} WHERE bucket_start = ? AND listener_id = ? AND blockchain = ? AND method = ?
       AND consensus_strategy = ? AND quorum = ? AND configuration_revision = ?
       AND outcome = ? AND endpoint_id = ?`,
    )
    .get(...dimensions) as
    | {
        id: number;
        requests: number;
        completed: number;
        successes: number;
        timeouts: number;
        cancellations: number;
        metrics_json: string;
      }
    | undefined;
  const metrics = existing
    ? (JSON.parse(existing.metrics_json) as MetricMap)
    : {};
  const increments = {
    completed: 0,
    successes: 0,
    timeouts: 0,
    cancellations: 0,
  };
  for (const entry of samples) {
    addRequestMetrics(metrics, entry.sample);
    addMetric(
      metrics,
      'httpDurationMs',
      entry.provider.completed ? entry.provider.httpDurationMs : null,
    );
    addMetric(metrics, 'queueDurationMs', entry.provider.queueDurationMs);
    addMetric(
      metrics,
      'providerValidationDurationMs',
      entry.provider.validationDurationMs,
    );
    addMetric(
      metrics,
      'normalizationDurationMs',
      entry.provider.normalizationDurationMs,
    );
    increments.completed += Number(entry.provider.completed);
    increments.successes += Number(entry.provider.outcome === 'success');
    increments.timeouts += Number(entry.provider.outcome === 'timeout');
    increments.cancellations += Number(
      entry.provider.outcome === 'cancellation',
    );
  }
  const lastProvider = samples[samples.length - 1].provider;
  if (existing) {
    db.prepare(
      `UPDATE ${table} SET requests = ?, completed = ?, successes = ?, timeouts = ?,
        cancellations = ?, endpoint_name = ?, metrics_json = ? WHERE id = ?`,
    ).run(
      existing.requests + samples.length,
      existing.completed + increments.completed,
      existing.successes + increments.successes,
      existing.timeouts + increments.timeouts,
      existing.cancellations + increments.cancellations,
      lastProvider.endpointName ?? null,
      JSON.stringify(metrics),
      existing.id,
    );
  } else {
    db.prepare(
      `INSERT INTO ${table}(bucket_start, listener_id, blockchain, method, consensus_strategy,
        quorum, configuration_revision, outcome, endpoint_id, endpoint_name, requests, completed,
        successes, timeouts, cancellations, metrics_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ...getDimensions(bucketStart, sample),
      provider.endpointId,
      lastProvider.endpointName ?? null,
      samples.length,
      increments.completed,
      increments.successes,
      increments.timeouts,
      increments.cancellations,
      JSON.stringify(metrics),
    );
  }
}

function getDimensions(
  bucketStart: string,
  sample: RollupSampleInput,
): (string | number)[] {
  return [
    bucketStart,
    sample.listenerId,
    sample.blockchain,
    sample.method ?? '',
    sample.consensusStrategy,
    sample.quorum,
    sample.configurationRevision,
    sample.outcome,
  ];
}

export function addRequestMetrics(
  metrics: MetricMap,
  sample: RollupSampleInput,
): void {
  for (const key of [
    'requestDurationMs',
    'validationDurationMs',
    'timeToQuorumMs',
    'timeToFinalDecisionMs',
    'waitingAfterQuorumMs',
  ] as const) {
    addMetric(metrics, key, sample[key]);
  }
}

export function addMetric(
  metrics: MetricMap,
  name: string,
  value: number | null,
): void {
  if (value === null || !Number.isFinite(value)) {
    return;
  }
  const current = metrics[name];
  if (current) {
    current.count++;
    current.sum += value;
    current.min = Math.min(current.min, value);
    current.max = Math.max(current.max, value);
  } else {
    metrics[name] = { count: 1, sum: value, min: value, max: value };
  }
}

function deleteBatch(
  db: DatabaseSync,
  table: string,
  cutoff: string,
  batchSize: number,
): number {
  const result = db
    .prepare(
      `DELETE FROM ${table} WHERE id IN (
      SELECT id FROM ${table} WHERE bucket_start < ? ORDER BY bucket_start LIMIT ?
    )`,
    )
    .run(cutoff, batchSize);
  return Number(result.changes);
}
