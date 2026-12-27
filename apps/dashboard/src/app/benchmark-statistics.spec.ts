import {
  aggregateMeasurements,
  percentile,
  requestTimings,
  timingStatistics,
  type BenchmarkMeasurement,
} from './benchmark-statistics';

describe('benchmark timing statistics', () => {
  it('calculates interpolated percentiles and population standard deviation', () => {
    expect(timingStatistics([40, 10, 30, 20])).toEqual({
      count: 4,
      min: 10,
      max: 40,
      mean: 25,
      p50: 25,
      p95: 38.5,
      p99: expect.closeTo(39.7),
      standardDeviation: Math.sqrt(125),
    });
    expect(percentile([5], 0.99)).toBe(5);
    expect(() => percentile([], 0.5)).toThrow(RangeError);
    expect(timingStatistics([])).toBeNull();
    expect(timingStatistics([Number.NaN, Infinity])).toBeNull();
  });

  it('computes maxima and differences per request before aggregation', () => {
    const samples: BenchmarkMeasurement[] = [
      {
        method: 'a',
        outcome: 'success',
        endpointDurationMs: 100,
        upstream: [
          { status: 'valid', contacted: true, durationMs: 90 },
          { status: 'valid', contacted: true, durationMs: 20 },
        ],
      },
      {
        method: 'a',
        outcome: 'success',
        endpointDurationMs: 200,
        upstream: [{ status: 'valid', contacted: true, durationMs: 100 }],
      },
      { method: 'a', outcome: 'failure', endpointDurationMs: 3, upstream: [] },
    ];
    const result = aggregateMeasurements(samples);
    expect(result.success.maximumUpstream?.p50).toBe(95);
    expect(result.success.endpointMinusMaximumUpstream?.p50).toBe(55);
    expect(result.success.individualUpstream?.count).toBe(3);
    expect(result.failure.endpoint?.mean).toBe(3);
  });

  it('does not invent maxima for missing or cancelled upstream timings', () => {
    const sample: BenchmarkMeasurement = {
      method: 'a',
      outcome: 'success',
      endpointDurationMs: 100,
      upstream: [
        { status: 'valid', contacted: true, durationMs: 25 },
        { status: 'cancelled', contacted: true, durationMs: 20 },
        { status: 'valid', contacted: true },
        { status: 'cancelled', contacted: false },
      ],
    };
    expect(requestTimings(sample)).toEqual({ upstreamDurations: [25] });
    expect(requestTimings({ ...sample, upstream: [] })).toEqual({
      upstreamDurations: [],
    });
    expect(
      requestTimings({
        ...sample,
        endpointDurationMs: 10,
        upstream: [{ status: 'valid', contacted: true, durationMs: 25 }],
      }),
    ).toEqual({
      upstreamDurations: [25],
      maximumUpstreamMs: 25,
      endpointMinusMaximumUpstreamMs: -15,
    });
  });
});
