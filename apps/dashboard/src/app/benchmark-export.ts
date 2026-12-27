import { aggregateMeasurements, requestTimings } from './benchmark-statistics';
import type { BenchmarkConfiguration, BenchmarkRun } from './benchmark-runner';

function safeError(value: string | undefined): string {
  if (
    value &&
    (/^HTTP [1-5][0-9]{2}$/.test(value) ||
      /^JSON-RPC -?[0-9]{1,16}$/.test(value) ||
      [
        'Cancelled',
        'Production request failed',
        'Network or management API error',
        'Missing production test result',
        'Empty management response',
      ].includes(value))
  ) {
    return value;
  }
  return 'Production request failed';
}

export function buildBenchmarkExport(input: {
  timestamp: string;
  method: string;
  params: unknown;
  configuration: BenchmarkConfiguration;
  run: BenchmarkRun;
  gatewayVersion?: string;
  fallbackListener?: BenchmarkRun['listener'];
}) {
  const { run } = input;
  const listener = run.listener ?? input.fallbackListener;
  const completed = run.measurements.filter(
    (sample) => sample.outcome !== 'cancelled',
  );
  const successes = completed.filter(
    (sample) => sample.outcome === 'success',
  ).length;
  const failures = completed.length - successes;
  const errors: Record<string, number> = {};
  for (const sample of completed) {
    if (sample.outcome === 'failure') {
      const error = safeError(sample.error);
      errors[error] = (errors[error] ?? 0) + 1;
    }
  }
  return {
    schemaVersion: 1,
    quorumGateVersion: input.gatewayVersion ?? null,
    timestamp: input.timestamp,
    listener: listener
      ? {
          blockchain: listener.blockchain,
          quorum: listener.quorum,
          enabledProviderCount: listener.enabledProviderCount,
          timeoutMs: listener.timeoutMs,
          consensusStrategy: run.consensusStrategy ?? null,
        }
      : null,
    rpc: {
      method: input.method,
      params: Array.isArray(input.params)
        ? input.params.map(() => '[redacted]')
        : '[redacted]',
    },
    benchmark: {
      measuredRequests: input.configuration.measuredRequests,
      warmupRequests: input.configuration.warmupRequests,
      concurrency: input.configuration.concurrency,
      warmupCompleted: run.warmupCompleted,
      cancelled: run.cancelled,
    },
    summary: {
      durationMs: run.durationMs,
      measuredDurationMs: run.measuredDurationMs,
      completed: completed.length,
      successes,
      failures,
      cancelled: run.measurements.length - completed.length,
      requestsPerSecond:
        run.measuredDurationMs > 0
          ? (completed.length * 1000) / run.measuredDurationMs
          : null,
      successRate: completed.length ? successes / completed.length : null,
      failureRate: completed.length ? failures / completed.length : null,
      errors,
    },
    measurements: run.measurements.map((sample) => ({
      method: sample.method,
      outcome: sample.outcome,
      endpointDurationMs: sample.endpointDurationMs,
      upstream: sample.upstream.map((upstream) => ({
        status: upstream.status,
        contacted: upstream.contacted,
        ...(upstream.durationMs === undefined
          ? {}
          : { durationMs: upstream.durationMs }),
      })),
      ...requestTimings(sample),
      ...(sample.upstreamWaitingMs === undefined
        ? {}
        : { upstreamWaitingMs: sample.upstreamWaitingMs }),
      ...(sample.error ? { error: safeError(sample.error) } : {}),
    })),
    statistics: aggregateMeasurements(run.measurements),
  };
}
