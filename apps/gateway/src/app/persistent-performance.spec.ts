import { DatabaseSync } from 'node:sqlite';
import type { RequestPerformanceSample } from '@quorum-gate/shared-types';
import { PersistentPerformance } from './persistent-performance';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function sample(
  timestamp: string,
  overrides: Partial<Omit<RequestPerformanceSample, 'id' | 'timestamp'>> = {},
): Omit<RequestPerformanceSample, 'id' | 'timestamp'> & { timestamp: string } {
  return {
    timestamp,
    listenerId: 'listener-a',
    blockchain: 'bsc',
    method: 'eth_blockNumber',
    consensusStrategy: 'strict-equality',
    quorum: 2,
    enabledProviders: 2,
    configurationRevision: 'revision-a',
    outcome: 'success',
    requestDurationMs: 100,
    validationDurationMs: 8,
    timeToQuorumMs: 30,
    timeToFinalDecisionMs: 40,
    waitingAfterQuorumMs: 10,
    responseSelectionWaitingMs: null,
    consensusEvaluationMs: 2,
    responsePreparationMs: 1,
    finalDecisionToResponseMs: 39,
    providerTimings: [{
      endpointId: 'provider-a',
      endpointName: 'Provider A',
      startedAtMs: 0,
      queueDurationMs: 3,
      httpDurationMs: 20,
      bodyDurationMs: 1,
      validationDurationMs: 2,
      normalizationDurationMs: 1,
      totalDurationMs: 25,
      outcome: 'success',
      completed: true,
    }],
    ...overrides,
  };
}

describe('persistent performance aggregation', () => {
  let db: DatabaseSync;
  let store: PersistentPerformance;

  beforeEach(() => {
    db = new DatabaseSync(':memory:');
    store = new PersistentPerformance(db);
  });

  afterEach(() => db.close());

  it('persists each sample into hourly and daily buckets and restores it after reopening the module', () => {
    const now = Date.parse('2026-12-12T12:34:00.000Z');
    store.recordSample(sample(new Date(now).toISOString()));
    store.recordSample(sample(new Date(now + 5_000).toISOString(), {
      requestDurationMs: 200,
      outcome: 'failed',
    }));

    store = new PersistentPerformance(db);
    const hourly = store.query('hourly', {}, { now });
    const daily = store.query('daily', {}, { now });

    expect(hourly.overview.requestDuration).toMatchObject({
      count: 2,
      average: 150,
      min: 100,
      max: 200,
      p50: null,
      p95: null,
      p99: null,
    });
    expect(hourly.overview.successRate).toBe(0.5);
    expect(hourly.overview.failureRate).toBe(0.5);
    expect(hourly.timeSeries).toHaveLength(1);
    expect(hourly.timeSeries[0]).toMatchObject({
      timestamp: '2026-12-12T12:00:00.000Z',
      successful: 1,
      failed: 1,
      requestDurationP95: null,
    });
    expect(hourly.samples).toEqual([]);
    expect(hourly.aggregation).toMatchObject({
      granularity: 'hourly',
      percentileStatisticsAvailable: false,
      samplesAvailable: false,
    });
    expect(daily.overview.requestDuration.count).toBe(2);
  });

  it('applies the existing dimensions and provider filter to persisted data', () => {
    const now = Date.parse('2026-12-12T12:34:00.000Z');
    store.recordSample(sample(new Date(now).toISOString()));
    store.recordSample(sample(new Date(now + HOUR).toISOString(), {
      listenerId: 'listener-b',
      method: 'eth_chainId',
      configurationRevision: 'revision-b',
      providerTimings: [],
    }));

    const filtered = store.query('hourly', {
      listenerId: 'listener-a',
      method: 'eth_blockNumber',
      consensusStrategy: 'strict-equality',
      quorum: 2,
      configurationRevision: 'revision-a',
      outcome: 'success',
      providerId: 'provider-a',
    }, { now: now + HOUR });

    expect(filtered.overview.requestDuration.count).toBe(1);
    expect(filtered.overview.requestDuration.average).toBe(100);
    expect(filtered.byMethod.map((item) => item.method)).toEqual(['eth_blockNumber']);
    expect(filtered.byProvider).toHaveLength(1);
    expect(filtered.byProvider[0]).toMatchObject({
      providerId: 'provider-a',
      providerName: 'Provider A',
      requestCount: 1,
      completedCount: 1,
      successRate: 1,
    });
    expect(filtered.byProvider[0].validationDuration.average).toBe(2);
  });

  it('rounds since forward to a complete bucket and bounds indexed cleanup batches', () => {
    const now = Date.parse('2026-12-12T12:34:00.000Z');
    const first = now - 31 * DAY;
    const second = now - 91 * DAY;
    store.recordSample(sample(new Date(first).toISOString()));
    store.recordSample(sample(new Date(second).toISOString()));
    store.recordSample(sample(new Date(now).toISOString()));

    const currentPeriod = store.query('hourly', { since: now - 5 * DAY }, { now });
    expect(currentPeriod.overview.requestDuration.count).toBe(1);
    expect(store.query('hourly', { since: now - 100 * DAY }, { now }).overview.requestDuration.count).toBe(1);
    const cleanupPlan = db.prepare(
      `EXPLAIN QUERY PLAN SELECT id FROM performance_hourly
       WHERE bucket_start < ? ORDER BY bucket_start LIMIT ?`,
    ).all(new Date(now - 30 * DAY).toISOString(), 1) as unknown as { detail: string }[];
    expect(cleanupPlan.some((row) => row.detail.includes('performance_hourly_bucket'))).toBe(true);

    expect(store.cleanup(now, 1)).toEqual({ hourly: 2, daily: 2 });
    expect(store.cleanup(now, 1)).toEqual({ hourly: 2, daily: 0 });
    expect(store.cleanup(now, 1)).toEqual({ hourly: 0, daily: 0 });

    const daily = store.query('daily', {}, { now });
    expect(daily.overview.requestDuration.count).toBe(2);
  });

  it('rejects invalid timestamps and cleanup limits', () => {
    expect(() => store.recordSample(sample('invalid-date'))).toThrow(TypeError);
    expect(() => store.cleanup(Date.now(), 0)).toThrow(RangeError);
    expect(() => store.query('hourly', { since: Number.NaN })).toThrow(RangeError);
  });

  it('uses configurable hourly and daily retention in cleanup and queries', () => {
    const now = Date.parse('2026-12-12T12:34:00.000Z');
    store.recordSample(sample(new Date(now - 5 * DAY).toISOString()));
    store.recordSample(sample(new Date(now - 35 * DAY).toISOString()));
    expect(store.query('hourly', {}, { now, retentionDays: 40 }).overview.requestDuration.count).toBe(2);
    expect(store.cleanup(now, 10, { hourlyDays: 40, dailyDays: 3 })).toEqual({ hourly: 0, daily: 4 });
    expect(store.query('daily', {}, { now, retentionDays: 3 }).overview.requestDuration.count).toBe(0);
    expect(() => store.cleanup(now, 10, { hourlyDays: 0 })).toThrow(RangeError);
  });

  it('evicts bounded oldest rows per table and hides partially evicted buckets from queries', () => {
    const now = Date.parse('2026-12-12T12:34:00.000Z');
    store.recordSample(sample(new Date(now - 2 * DAY).toISOString()));
    store.recordSample(sample(new Date(now - 2 * DAY).toISOString(), { method: 'second-method' }));
    store.recordSample(sample(new Date(now).toISOString()));
    expect(store.evictOldest(1)).toEqual({ hourly: 2, daily: 2 });
    const hourly = store.query('hourly', {}, { now });
    expect(hourly.overview.requestDuration.count).toBe(1);
    expect(hourly.aggregation.budgetEvictedThrough).toBe('2026-12-10T12:00:00.000Z');
    expect(store.query('daily', {}, { now }).overview.requestDuration.count).toBe(1);
    const plan = db.prepare(
      'EXPLAIN QUERY PLAN SELECT id FROM performance_hourly ORDER BY bucket_start LIMIT ?',
    ).all(1) as unknown as { detail: string }[];
    expect(plan.some((row) => row.detail.includes('performance_hourly_bucket'))).toBe(true);
    expect(store.evictOldest(1)).toEqual({ hourly: 2, daily: 2 });
    expect(() => store.evictOldest(1001)).toThrow(RangeError);
  });
});
