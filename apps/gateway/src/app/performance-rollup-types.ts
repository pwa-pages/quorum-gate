import type {
  PerformanceAggregate,
  RequestPerformanceSample,
} from '@quorum-gate/shared-types';

export type Granularity = 'hourly' | 'daily';
export type MetricStats = {
  count: number;
  sum: number;
  min: number;
  max: number;
};
export type MetricMap = Record<string, MetricStats>;
export type SampleInput = Omit<RequestPerformanceSample, 'id' | 'timestamp'> & {
  timestamp?: string;
};
export type RollupSampleInput = Pick<
  SampleInput,
  | 'listenerId'
  | 'blockchain'
  | 'method'
  | 'consensusStrategy'
  | 'quorum'
  | 'configurationRevision'
  | 'outcome'
  | 'requestDurationMs'
  | 'validationDurationMs'
  | 'timeToQuorumMs'
  | 'timeToFinalDecisionMs'
  | 'waitingAfterQuorumMs'
  | 'providerTimings'
  | 'timestamp'
>;
export type RollupRow = {
  bucket_start: string;
  listener_id: string;
  method: string;
  outcome: RequestPerformanceSample['outcome'];
  requests: number;
  metrics_json: string;
};
export type ProviderRow = RollupRow & {
  endpoint_id: string;
  endpoint_name: string | null;
  completed: number;
  successes: number;
  timeouts: number;
  cancellations: number;
};

export interface PerformanceRollupResult extends PerformanceAggregate {
  aggregation: {
    granularity: Granularity;
    bucketMs: number;
    percentileStatisticsAvailable: false;
    samplesAvailable: false;
    budgetEvictedThrough: string | null;
  };
}
