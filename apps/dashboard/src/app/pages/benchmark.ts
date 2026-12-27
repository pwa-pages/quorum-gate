import { CommonModule } from '@angular/common';
import { Component, NgZone, OnDestroy, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GatewayApi } from '../gateway-api';
import { Playground } from './playground';
import {
  BenchmarkRunner,
  validBenchmarkConfiguration,
  type BenchmarkConfiguration,
} from '../benchmark-runner';
import { buildBenchmarkExport } from '../benchmark-export';
import type { TimingStatistics } from '../benchmark-statistics';

type ExportDocument = ReturnType<typeof buildBenchmarkExport>;

@Component({
  standalone: true,
  selector: 'app-benchmark',
  imports: [CommonModule, FormsModule],
  templateUrl: './benchmark.html',
  styleUrl: './benchmark.scss',
})
export class Benchmark extends Playground implements OnDestroy {
  private readonly benchmarkApi = inject(GatewayApi);
  private readonly zone = inject(NgZone);
  readonly available = signal(false);
  readonly serverConcurrency = signal<number | null>(null);
  readonly benchmarkRunning = signal(false);
  readonly progress = signal({
    warmup: 0,
    completed: 0,
    success: 0,
    failure: 0,
    elapsedMs: 0,
  });
  readonly result = signal<ExportDocument | null>(null);
  readonly cancellationMessage = signal('');
  selectedCaseId = '';
  measuredRequests = 100;
  warmupRequests = 5;
  concurrency = 4;
  private runner?: BenchmarkRunner;
  private refreshTimer?: ReturnType<typeof setInterval>;
  private destroyed = false;
  private gatewayVersion?: string;

  override ngOnInit(): void {
    super.ngOnInit();
    this.benchmarkApi.developerPlaygroundStatus().subscribe({
      next: (status) => {
        this.available.set(status.developerMode === true);
        this.gatewayVersion = status.gatewayVersion;
        this.serverConcurrency.set(status.maxConcurrency);
      },
      error: () => this.available.set(false),
    });
  }

  ngOnDestroy(): void {
    this.destroyed = true;
    this.runner?.cancel();
    if (this.refreshTimer) {
      clearInterval(this.refreshTimer);
    }
  }

  changeListener(id: string): void {
    this.selectedCaseId = '';
    this.selectListener(id);
  }

  selectedCase() {
    return this.session
      .testCases()
      .find((item) => item.id === this.selectedCaseId);
  }

  configuration(): BenchmarkConfiguration {
    return {
      measuredRequests: this.measuredRequests,
      warmupRequests: this.warmupRequests,
      concurrency: this.concurrency,
    };
  }

  canStart(): boolean {
    const testCase = this.selectedCase();
    if (
      !this.available() ||
      this.benchmarkRunning() ||
      this.session.running() ||
      !this.currentListener() ||
      !testCase ||
      testCase.unavailableReason ||
      this.session.requestValidationErrors()[testCase.id] ||
      !validBenchmarkConfiguration(this.configuration())
    ) {
      return false;
    }
    const request = testCase.request;
    return (
      request.jsonrpc === '2.0' &&
      request.method === testCase.method &&
      (request.id === null ||
        typeof request.id === 'string' ||
        Number.isSafeInteger(request.id)) &&
      (request.params === undefined || Array.isArray(request.params))
    );
  }

  start(): void {
    const testCase = this.selectedCase();
    if (!testCase || !this.canStart()) {
      return;
    }
    const request = structuredClone(testCase.request);
    const listenerId = this.session.selectedListenerId();
    const listener = this.currentListener();
    const fallbackListener =
      listener && listener.timeoutMs !== undefined
        ? {
            blockchain: listener.blockchain,
            quorum: listener.quorum,
            enabledProviderCount: listener.endpoints.filter(
              (endpoint) => endpoint.enabled,
            ).length,
            timeoutMs: listener.timeoutMs,
          }
        : undefined;
    const configuration = this.configuration();
    const timestamp = new Date().toISOString();
    const started = performance.now();
    this.result.set(null);
    this.cancellationMessage.set('');
    this.benchmarkRunning.set(true);
    this.progress.set({
      warmup: 0,
      completed: 0,
      success: 0,
      failure: 0,
      elapsedMs: 0,
    });
    const runner = new BenchmarkRunner({
      execute: (executionId) =>
        this.benchmarkApi.playgroundTestProduction({
          listenerId,
          executionId,
          includeUpstreamTimings: true,
          testCases: [{ id: 'benchmark', request }],
        }),
      cancel: (executionId) => {
        this.benchmarkApi
          .playgroundCancelProductionTest(executionId)
          .subscribe({
            error: (error: { status?: number }) => {
              if (error.status !== 404 && !this.destroyed) {
                this.zone.run(() =>
                  this.cancellationMessage.set(
                    'Some cancellation requests could not be confirmed; outstanding requests will time out.',
                  ),
                );
              }
            },
          });
      },
    });
    this.runner = runner;
    const updateProgress = () => {
      const completed = runner.measurements.filter(
        (sample) => sample.outcome !== 'cancelled',
      );
      this.progress.set({
        warmup: runner.warmupCompleted,
        completed: completed.length,
        success: completed.filter((sample) => sample.outcome === 'success')
          .length,
        failure: completed.filter((sample) => sample.outcome === 'failure')
          .length,
        elapsedMs: performance.now() - started,
      });
    };
    this.zone.runOutsideAngular(() => {
      this.refreshTimer = setInterval(() => this.zone.run(updateProgress), 300);
      void runner
        .run(configuration, request)
        .then((run) => {
          this.zone.run(() => {
            if (this.refreshTimer) {
              clearInterval(this.refreshTimer);
            }
            this.refreshTimer = undefined;
            this.runner = undefined;
            if (this.destroyed) {
              return;
            }
            updateProgress();
            this.result.set(
              buildBenchmarkExport({
                timestamp,
                method: request.method,
                params: request.params,
                configuration,
                run,
                fallbackListener,
                gatewayVersion: this.gatewayVersion,
              }),
            );
            this.benchmarkRunning.set(false);
          });
        })
        .catch(() =>
          this.zone.run(() => {
            if (this.refreshTimer) {
              clearInterval(this.refreshTimer);
            }
            this.refreshTimer = undefined;
            this.runner = undefined;
            if (!this.destroyed) {
              this.benchmarkRunning.set(false);
              this.cancellationMessage.set('Benchmark could not be completed.');
            }
          }),
        );
    });
  }

  cancelBenchmark(): void {
    this.runner?.cancel();
  }

  rows(
    result: ExportDocument,
  ): Array<{ outcome: string; name: string; stats: TimingStatistics | null }> {
    const names = [
      ['endpoint', 'Full HTTP endpoint'],
      ['maximumUpstream', 'Maximum upstream per request'],
      ['endpointMinusMaximumUpstream', 'Endpoint minus maximum upstream'],
      ['upstreamWaiting', 'Actual upstream waiting'],
      ['individualUpstream', 'Individual upstream requests'],
    ] as const;
    return (['success', 'failure', 'cancelled'] as const).flatMap((outcome) =>
      names.map(([key, name]) => ({
        outcome,
        name,
        stats: result.statistics[outcome][key],
      })),
    );
  }

  comparisons(result: ExportDocument) {
    const scale = Math.max(
      result.statistics.success.endpoint?.max ?? 0,
      result.statistics.failure.endpoint?.max ?? 0,
      0.001,
    );
    return (['success', 'failure'] as const).flatMap((outcome) => {
      const stats = result.statistics[outcome].endpoint;
      return stats ? [{ outcome, stats, scale }] : [];
    });
  }

  exportBenchmark(): void {
    const result = this.result();
    if (!result) {
      return;
    }
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(result, null, 2)], { type: 'application/json' }),
    );
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = 'quorumgate-benchmark.json';
    anchor.click();
    URL.revokeObjectURL(url);
  }
}
