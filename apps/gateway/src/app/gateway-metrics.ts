import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

import { MONITORING_LIMITS, type MonitoringStoreApi } from './monitoring-store';
import type { MonitoringWorkerClient } from './monitoring-worker-client';
import type { UpstreamSemaphore } from './upstream-semaphore';

export class GatewayMetrics {
  private readonly eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  private readonly eventLoopStart: ReturnType<
    typeof performance.eventLoopUtilization
  >;
  private httpRequestCount = 0;
  private httpRequestDurationTotalMs = 0;
  private httpRequestDurationMaxMs = 0;

  constructor(
    private readonly monitoringStore: MonitoringStoreApi,
    private readonly semaphore: UpstreamSemaphore,
    private readonly monitoringPersistence?: MonitoringWorkerClient,
  ) {
    this.eventLoopDelay.enable();
    this.eventLoopStart = performance.eventLoopUtilization();
  }

  recordRpcHttpResponse(durationMs: number): void {
    this.httpRequestCount++;
    this.httpRequestDurationTotalMs += durationMs;
    this.httpRequestDurationMaxMs = Math.max(
      this.httpRequestDurationMaxMs,
      durationMs,
    );
  }

  snapshot(): Record<string, unknown> {
    const utilization = performance.eventLoopUtilization(this.eventLoopStart);
    return {
      eventLoop: {
        utilization: utilization.utilization,
        delayMeanMs: this.eventLoopDelay.count
          ? this.eventLoopDelay.mean / 1e6
          : null,
        delayMaxMs: this.eventLoopDelay.count
          ? this.eventLoopDelay.max / 1e6
          : null,
        delayP99Ms: this.eventLoopDelay.count
          ? this.eventLoopDelay.percentile(99) / 1e6
          : null,
        delaySamples: this.eventLoopDelay.count,
      },
      rpcHttpRequests: {
        count: this.httpRequestCount,
        averageDurationMs: this.httpRequestCount
          ? this.httpRequestDurationTotalMs / this.httpRequestCount
          : null,
        maxDurationMs: this.httpRequestCount
          ? this.httpRequestDurationMaxMs
          : null,
      },
      monitoring: {
        queued: 0,
        ...this.monitoringStore.metrics(),
        ...this.monitoringPersistence?.metrics(),
        capacity: MONITORING_LIMITS.records,
        storage: 'in-memory',
      },
      upstream: this.semaphore.metrics(),
    };
  }

  close(): void {
    this.eventLoopDelay.disable();
  }
}
