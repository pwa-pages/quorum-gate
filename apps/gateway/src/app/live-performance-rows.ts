import type {
  PerformanceFilter,
  RequestPerformanceSample,
} from '@quorum-gate/shared-types';

import type {
  MetricMap,
  ProviderRow,
  RollupRow,
} from './performance-rollup-types';
import { addMetric, addRequestMetrics } from './performance-rollup-storage';

export function livePerformanceRows(
  samples: readonly RequestPerformanceSample[],
  filter: PerformanceFilter,
  bucketMs: number,
  from: number,
  through: number,
  watermark?: string,
): { rows: RollupRow[]; providerRows: ProviderRow[] } {
  const rows: RollupRow[] = [];
  const providerRows: ProviderRow[] = [];
  for (const sample of samples) {
    const bucket =
      Math.floor(Date.parse(sample.timestamp) / bucketMs) * bucketMs;
    const timestamp = new Date(bucket).toISOString();
    if (
      bucket < from ||
      bucket > through ||
      (watermark !== undefined && timestamp <= watermark) ||
      (filter.listenerId && sample.listenerId !== filter.listenerId) ||
      (filter.method && sample.method !== filter.method) ||
      (filter.consensusStrategy &&
        sample.consensusStrategy !== filter.consensusStrategy) ||
      (filter.quorum !== undefined && sample.quorum !== filter.quorum) ||
      (filter.configurationRevision &&
        sample.configurationRevision !== filter.configurationRevision) ||
      (filter.outcome && sample.outcome !== filter.outcome)
    ) {
      continue;
    }
    const matchingProviders = sample.providerTimings.filter(
      (provider) => provider.outcome !== 'not-dispatched' &&
        (!filter.providerId || provider.endpointId === filter.providerId),
    );
    if (filter.providerId && matchingProviders.length === 0) {
      continue;
    }
    const metrics: MetricMap = {};
    addRequestMetrics(metrics, sample);
    const base: RollupRow = {
      bucket_start: timestamp,
      listener_id: sample.listenerId,
      method: sample.method ?? '',
      outcome: sample.outcome,
      requests: 1,
      metrics_json: JSON.stringify(metrics),
    };
    rows.push(base);
    for (const provider of matchingProviders) {
      const providerMetrics: MetricMap = {};
      addRequestMetrics(providerMetrics, sample);
      addMetric(
        providerMetrics,
        'httpDurationMs',
        provider.completed ? provider.httpDurationMs : null,
      );
      addMetric(providerMetrics, 'queueDurationMs', provider.queueDurationMs);
      addMetric(
        providerMetrics,
        'providerValidationDurationMs',
        provider.validationDurationMs,
      );
      addMetric(
        providerMetrics,
        'normalizationDurationMs',
        provider.normalizationDurationMs,
      );
      providerRows.push({
        ...base,
        endpoint_id: provider.endpointId,
        endpoint_name: provider.endpointName ?? null,
        completed: Number(provider.completed),
        successes: Number(provider.outcome === 'success'),
        timeouts: Number(provider.outcome === 'timeout'),
        cancellations: Number(provider.outcome === 'cancellation'),
        metrics_json: JSON.stringify(providerMetrics),
      });
    }
  }
  return { rows, providerRows };
}
