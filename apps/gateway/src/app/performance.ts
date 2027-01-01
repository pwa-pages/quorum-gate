import { createHash } from 'node:crypto';
import type {
  NumericStatistics,
  PerformanceAggregate,
  PerformanceFilter,
  RequestPerformanceSample,
  RpcListener,
} from '@quorum-gate/shared-types';

export function configurationRevision(listener: RpcListener): string {
  const enabledEndpoints = listener.endpoints
    .filter((endpoint) => endpoint.enabled)
    .map((endpoint) => endpoint.id)
    .sort();
  return createHash('sha256')
    .update(
      JSON.stringify({
        quorum: listener.quorum,
        endpoints: enabledEndpoints,
        timeoutMs: listener.timeoutMs,
      }),
    )
    .digest('hex')
    .slice(0, 12);
}

export function percentile(
  values: number[],
  percentileValue: number,
): number | null {
  if (!values.length) {
    return null;
  }
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.max(
    0,
    Math.ceil((percentileValue / 100) * sorted.length) - 1,
  );
  return sorted[index] ?? null;
}

export function numericStatistics(values: number[]): NumericStatistics {
  if (!values.length) {
    return {
      count: 0,
      average: null,
      min: null,
      max: null,
      p50: null,
      p95: null,
      p99: null,
    };
  }
  return {
    count: values.length,
    average: values.reduce((sum, value) => sum + value, 0) / values.length,
    min: Math.min(...values),
    max: Math.max(...values),
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    p99: percentile(values, 99),
  };
}

export function aggregatePerformance(
  samples: RequestPerformanceSample[],
  filter: PerformanceFilter,
  runtime: Record<string, unknown>,
  dropped: number,
  granularity: 'recent' | 'hourly' | 'daily' = 'recent',
): PerformanceAggregate {
  const recent = samples.filter((sample) => {
    if (filter.listenerId && sample.listenerId !== filter.listenerId) {
      return false;
    }
    if (filter.method && sample.method !== filter.method) {
      return false;
    }
    if (
      filter.consensusStrategy &&
      sample.consensusStrategy !== filter.consensusStrategy
    ) {
      return false;
    }
    if (filter.quorum !== undefined && sample.quorum !== filter.quorum) {
      return false;
    }
    if (
      filter.configurationRevision &&
      sample.configurationRevision !== filter.configurationRevision
    ) {
      return false;
    }
    if (filter.outcome && sample.outcome !== filter.outcome) {
      return false;
    }
    if (
      filter.since !== undefined &&
      Date.parse(sample.timestamp) < filter.since
    ) {
      return false;
    }
    if (
      filter.providerId &&
      !sample.providerTimings.some(
        (provider) => provider.endpointId === filter.providerId && provider.outcome !== 'not-dispatched',
      )
    ) {
      return false;
    }
    return true;
  });
  const duration = numericStatistics(
    recent.map((sample) => sample.requestDurationMs),
  );
  const timeToQuorum = numericStatistics(
    recent.flatMap((sample) =>
      sample.timeToQuorumMs === null ? [] : [sample.timeToQuorumMs],
    ),
  );
  const timeToFinal = numericStatistics(
    recent.flatMap((sample) =>
      sample.timeToFinalDecisionMs === null
        ? []
        : [sample.timeToFinalDecisionMs],
    ),
  );
  const waiting = numericStatistics(
    recent.flatMap((sample) =>
      sample.waitingAfterQuorumMs === null ? [] : [sample.waitingAfterQuorumMs],
    ),
  );
  const successful = recent.filter(
    (sample) => sample.outcome === 'success',
  ).length;
  const rejected = recent.filter(
    (sample) => sample.outcome === 'rejected',
  ).length;
  const failed = recent.filter((sample) => sample.outcome === 'failed').length;
  const elapsedSeconds =
    recent.length > 1
      ? (Date.parse(recent[recent.length - 1].timestamp) -
          Date.parse(recent[0].timestamp)) /
        1000
      : 0;

  const byMethod = group(recent, (sample) => sample.method ?? 'unknown').map(
    ([method, methodSamples]) => ({
      method,
      requestDuration: numericStatistics(
        methodSamples.map((sample) => sample.requestDurationMs),
      ),
      timeToQuorum: numericStatistics(
        methodSamples.flatMap((sample) =>
          sample.timeToQuorumMs === null ? [] : [sample.timeToQuorumMs],
        ),
      ),
      timeToFinalDecision: numericStatistics(
        methodSamples.flatMap((sample) =>
          sample.timeToFinalDecisionMs === null
            ? []
            : [sample.timeToFinalDecisionMs],
        ),
      ),
      waitingAfterQuorum: numericStatistics(
        methodSamples.flatMap((sample) =>
          sample.waitingAfterQuorumMs === null
            ? []
            : [sample.waitingAfterQuorumMs],
        ),
      ),
      successRate: methodSamples.length
        ? methodSamples.filter((sample) => sample.outcome === 'success')
            .length / methodSamples.length
        : null,
    }),
  );

  const providers = new Map<
    string,
    RequestPerformanceSample['providerTimings'][number][] & { name?: string }
  >();
  for (const sample of recent) {
    for (const provider of sample.providerTimings) {
      if (provider.outcome === 'not-dispatched') {
        continue;
      }
      const values =
        providers.get(provider.endpointId) ??
        Object.assign([], { name: provider.endpointName });
      values.push(provider);
      providers.set(provider.endpointId, values);
    }
  }
  const byProvider = [...providers.entries()].map(([providerId, timings]) => {
    const completed = timings.filter((timing) => timing.completed);
    const count = timings.length;
    return {
      providerId,
      providerName: timings.name,
      requestCount: count,
      completedCount: completed.length,
      responseDuration: numericStatistics(
        completed.flatMap((timing) =>
          timing.httpDurationMs === null ? [] : [timing.httpDurationMs],
        ),
      ),
      queueDuration: numericStatistics(
        timings.flatMap((timing) =>
          timing.queueDurationMs === null ? [] : [timing.queueDurationMs],
        ),
      ),
      validationDuration: numericStatistics(
        timings.flatMap((timing) =>
          timing.validationDurationMs === null
            ? []
            : [timing.validationDurationMs],
        ),
      ),
      normalizationDuration: numericStatistics(
        timings.flatMap((timing) =>
          timing.normalizationDurationMs === null
            ? []
            : [timing.normalizationDurationMs],
        ),
      ),
      successRate: count
        ? timings.filter((timing) => timing.outcome === 'success').length /
          count
        : null,
      timeoutRate: count
        ? timings.filter((timing) => timing.outcome === 'timeout').length /
          count
        : null,
      cancellationRate: count
        ? timings.filter((timing) => timing.outcome === 'cancellation').length /
          count
        : null,
    };
  });

  const buckets = new Map<string, RequestPerformanceSample[]>();
  for (const sample of recent) {
    let bucketKey = sample.timestamp.slice(0, 16);
    if (granularity === 'hourly') {
      bucketKey = sample.timestamp.slice(0, 13);
    } else if (granularity === 'daily') {
      bucketKey = sample.timestamp.slice(0, 10);
    }
    const bucket = buckets.get(bucketKey) ?? [];
    bucket.push(sample);
    buckets.set(bucketKey, bucket);
  }
  const timeSeries = [...buckets.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([bucketKey, bucket]) => {
      const successfulCount = bucket.filter(
        (sample) => sample.outcome === 'success',
      ).length;
      const rejectedCount = bucket.filter(
        (sample) => sample.outcome === 'rejected',
      ).length;
      const failedCount = bucket.filter(
        (sample) => sample.outcome === 'failed',
      ).length;
      let timestamp = `${bucketKey}:00.000Z`;
      if (granularity === 'hourly') {
        timestamp = `${bucketKey}:00:00.000Z`;
      } else if (granularity === 'daily') {
        timestamp = `${bucketKey}T00:00:00.000Z`;
      }
      return {
        timestamp,
        requestDurationAverage: numericStatistics(
          bucket.map((sample) => sample.requestDurationMs),
        ).average,
        requestDurationP95: numericStatistics(
          bucket.map((sample) => sample.requestDurationMs),
        ).p95,
        timeToQuorumAverage: numericStatistics(
          bucket.flatMap((sample) =>
            sample.timeToQuorumMs === null ? [] : [sample.timeToQuorumMs],
          ),
        ).average,
        timeToFinalDecisionAverage: numericStatistics(
          bucket.flatMap((sample) =>
            sample.timeToFinalDecisionMs === null
              ? []
              : [sample.timeToFinalDecisionMs],
          ),
        ).average,
        successful: successfulCount,
        rejected: rejectedCount,
        failed: failedCount,
      };
    });

  const aggregate: PerformanceAggregate = {
    overview: {
      requestsPerSecond:
        elapsedSeconds > 0 ? recent.length / elapsedSeconds : null,
      requestDuration: duration,
      timeToQuorum,
      timeToFinalDecision: timeToFinal,
      waitingAfterQuorum: waiting,
      successRate: recent.length ? successful / recent.length : null,
      failureRate: recent.length ? (failed + rejected) / recent.length : null,
    },
    byMethod,
    byProvider,
    timeSeries,
    runtime,
    droppedMonitoringEvents: dropped,
    samples: recent,
  };
  return aggregate;
}

function group<T>(
  values: T[],
  keyFor: (value: T) => string,
): Array<[string, T[]]> {
  const groups = new Map<string, T[]>();
  for (const value of values) {
    const key = keyFor(value);
    const group = groups.get(key) ?? [];
    group.push(value);
    groups.set(key, group);
  }
  return [...groups.entries()].sort(([left], [right]) =>
    left.localeCompare(right),
  );
}
