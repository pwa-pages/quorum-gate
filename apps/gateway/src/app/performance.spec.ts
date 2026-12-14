import type { RequestPerformanceSample } from '@quorum-gate/shared-types';

import {
  aggregatePerformance,
  numericStatistics,
  percentile,
} from './performance';

function sample(
  overrides: Partial<RequestPerformanceSample> = {},
): RequestPerformanceSample {
  return {
    id: 1,
    timestamp: '2026-01-01T00:00:00.000Z',
    listenerId: 'listener-1',
    blockchain: 'bsc',
    method: 'eth_blockNumber',
    consensusStrategy: 'strict-equality',
    quorum: 2,
    enabledProviders: 3,
    configurationRevision: 'revision-a',
    outcome: 'success',
    requestDurationMs: 100,
    validationDurationMs: 10,
    timeToQuorumMs: 40,
    timeToFinalDecisionMs: 50,
    waitingAfterQuorumMs: 10,
    responseSelectionWaitingMs: null,
    consensusEvaluationMs: 5,
    responsePreparationMs: 2,
    finalDecisionToResponseMs: 48,
    providerTimings: [],
    ...overrides,
  };
}

describe('performance monitoring', () => {
  it('calculates percentiles from numeric measurements', () => {
    expect(percentile([1, 2, 3, 4], 95)).toBe(4);
    expect(numericStatistics([1, 2, 3, 4]).average).toBe(2.5);
  });

  it('filters and aggregates supplied samples by configuration revision', () => {
    const result = aggregatePerformance(
      [
        sample({ configurationRevision: 'a', requestDurationMs: 20 }),
        sample({ configurationRevision: 'b', requestDurationMs: 30 }),
      ],
      { configurationRevision: 'a' },
      {},
      0,
    );

    expect(result.samples.map((item) => item.requestDurationMs)).toEqual([20]);
    expect(result.overview.requestDuration.average).toBe(20);
  });

  it('returns a valid empty aggregate with current runtime metrics', () => {
    const result = aggregatePerformance([], {}, { requests: 1 }, 0);

    expect(result.overview.requestDuration.count).toBe(0);
    expect(result.overview.successRate).toBeNull();
    expect(result.overview.requestsPerSecond).toBeNull();
    expect(result.timeSeries).toEqual([]);
    expect(result.samples).toEqual([]);
    expect(result.runtime).toEqual({ requests: 1 });
  });

  it('does not estimate throughput from a single retained sample', () => {
    const result = aggregatePerformance([sample()], {}, {}, 0);

    expect(result.overview.requestDuration.count).toBe(1);
    expect(result.overview.requestsPerSecond).toBeNull();
  });
});
