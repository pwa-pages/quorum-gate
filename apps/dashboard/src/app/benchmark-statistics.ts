export interface BenchmarkUpstreamTiming {
  status: string;
  contacted: boolean;
  durationMs?: number;
}

export interface BenchmarkMeasurement {
  method: string;
  outcome: 'success' | 'failure' | 'cancelled';
  endpointDurationMs: number;
  upstream: BenchmarkUpstreamTiming[];
  upstreamWaitingMs?: number;
  error?: string;
}

export interface TimingStatistics {
  count: number;
  min: number;
  max: number;
  mean: number;
  p50: number;
  p95: number;
  p99: number;
  standardDeviation: number;
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Linear interpolation between adjacent ranks, using zero-based rank (n - 1) * p. */
export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length || !Number.isFinite(p) || p < 0 || p > 1) {
    throw new RangeError(
      'Percentile requires samples and a probability between 0 and 1',
    );
  }
  const rank = (sorted.length - 1) * p;
  const lower = Math.floor(rank);
  const upper = Math.ceil(rank);
  return sorted[lower] + (sorted[upper] - sorted[lower]) * (rank - lower);
}

export function timingStatistics(
  values: readonly number[],
): TimingStatistics | null {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) {
    return null;
  }
  const mean = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  const variance =
    sorted.reduce((sum, value) => sum + (value - mean) ** 2, 0) / sorted.length;
  return {
    count: sorted.length,
    min: sorted[0],
    max: sorted[sorted.length - 1],
    mean,
    p50: percentile(sorted, 0.5),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    standardDeviation: Math.sqrt(variance),
  };
}

export function requestTimings(measurement: BenchmarkMeasurement): {
  upstreamDurations: number[];
  maximumUpstreamMs?: number;
  endpointMinusMaximumUpstreamMs?: number;
} {
  const contacted = measurement.upstream.filter(
    (upstream) => upstream.contacted,
  );
  const complete = contacted.filter(
    (upstream): upstream is BenchmarkUpstreamTiming & { durationMs: number } =>
      upstream.status !== 'cancelled' && isDuration(upstream.durationMs),
  );
  const upstreamDurations = complete.map((upstream) => upstream.durationMs);
  if (!contacted.length || complete.length !== contacted.length) {
    return { upstreamDurations };
  }
  const maximumUpstreamMs = Math.max(...upstreamDurations);
  const difference = measurement.endpointDurationMs - maximumUpstreamMs;
  return {
    upstreamDurations,
    maximumUpstreamMs,
    ...(isDuration(measurement.endpointDurationMs) &&
    Number.isFinite(difference)
      ? { endpointMinusMaximumUpstreamMs: difference }
      : {}),
  };
}

export function aggregateMeasurements(
  measurements: readonly BenchmarkMeasurement[],
) {
  const aggregate = (outcome: BenchmarkMeasurement['outcome']) => {
    const selected = measurements.filter(
      (measurement) => measurement.outcome === outcome,
    );
    const timings = selected.map(requestTimings);
    return {
      endpoint: timingStatistics(
        selected
          .map((measurement) => measurement.endpointDurationMs)
          .filter(isDuration),
      ),
      maximumUpstream: timingStatistics(
        timings.flatMap((timing) =>
          timing.maximumUpstreamMs === undefined
            ? []
            : [timing.maximumUpstreamMs],
        ),
      ),
      endpointMinusMaximumUpstream: timingStatistics(
        timings.flatMap((timing) =>
          timing.endpointMinusMaximumUpstreamMs === undefined
            ? []
            : [timing.endpointMinusMaximumUpstreamMs],
        ),
      ),
      upstreamWaiting: timingStatistics(
        selected.flatMap((measurement) =>
          isDuration(measurement.upstreamWaitingMs)
            ? [measurement.upstreamWaitingMs]
            : [],
        ),
      ),
      individualUpstream: timingStatistics(
        timings.flatMap((timing) => timing.upstreamDurations),
      ),
    };
  };
  return {
    success: aggregate('success'),
    failure: aggregate('failure'),
    cancelled: aggregate('cancelled'),
  };
}
