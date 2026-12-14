import { DecimalPipe, JsonPipe } from '@angular/common';
import {
  afterNextRender,
  Component,
  DestroyRef,
  ElementRef,
  inject,
  Injector,
  signal,
  viewChild,
  type OnDestroy,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { LucideArrowLeft } from '@lucide/angular';
import { Chart } from 'chart.js/auto';
import { BehaviorSubject, combineLatest, interval, merge, switchMap, catchError, of } from 'rxjs';

import type { PerformanceAggregate } from '@quorum-gate/shared-types';

import { GatewayApi } from '../gateway-api';
import { errorMessage } from '../page-state';

@Component({
  standalone: true,
  selector: 'app-performance',
  imports: [DecimalPipe, JsonPipe, LucideArrowLeft],
  templateUrl: './performance.html',
})
export class Performance implements OnDestroy {
  private readonly router = inject(Router);
  private readonly api = inject(GatewayApi);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);
  private readonly route = inject(ActivatedRoute);
  protected readonly data = signal<PerformanceAggregate | null>(null);
  protected readonly error = signal('');
  protected readonly granularity = signal<'recent' | 'hourly' | 'daily'>('recent');
  private readonly granularityChanges = new BehaviorSubject<'recent' | 'hourly' | 'daily'>('recent');
  private readonly windowChanges = new BehaviorSubject<number | null>(null);
  private readonly latencyCanvas = viewChild<ElementRef<HTMLCanvasElement>>('latencyChart');
  private readonly throughputCanvas = viewChild<ElementRef<HTMLCanvasElement>>('throughputChart');
  private latencyChart?: Chart;
  private throughputChart?: Chart;

  constructor() {
    const listenerId = this.route.snapshot.paramMap.get('listenerId') ?? '';
    combineLatest([this.granularityChanges, this.windowChanges]).pipe(
      switchMap(([granularity, days]) =>
        merge(of(0), interval(10_000)).pipe(
          switchMap(() =>
            this.api.performance(
              listenerId,
              1000,
              granularity === 'recent' ? undefined : granularity,
              days === null ? undefined : Date.now() - days * 86_400_000,
            ).pipe(catchError((error: unknown) => {
              this.error.set(errorMessage(error));
              return of(null);
            })),
          ),
        ),
      ),
      takeUntilDestroyed(this.destroyRef),
    ).subscribe((value) => {
      if (value) {
        this.data.set(value);
        this.error.set('');
        afterNextRender(
          () => {
            if (this.data() === value) {
              this.renderCharts(value);
            }
          },
          { injector: this.injector },
        );
      }
    });
  }

  protected setGranularity(event: Event): void {
    const target = event.target;
    if (
      target instanceof HTMLSelectElement &&
      (target.value === 'recent' || target.value === 'hourly' || target.value === 'daily')
    ) {
      this.data.set(null);
      this.error.set('');
      this.granularity.set(target.value);
      this.granularityChanges.next(target.value);
    }
  }

  protected setWindow(event: Event): void {
    const target = event.target;
    if (target instanceof HTMLSelectElement) {
      if (target.value === 'all') {
        this.data.set(null);
        this.error.set('');
        this.windowChanges.next(null);
      } else {
        const days = Number(target.value);
        if (days === 1 || days === 7 || days === 30) {
          this.data.set(null);
          this.error.set('');
          this.windowChanges.next(days);
        }
      }
    }
  }

  protected back(): void {
    void this.router.navigate(['/']);
  }

  private renderCharts(value: PerformanceAggregate): void {
    const latency = this.latencyCanvas()?.nativeElement;
    const throughput = this.throughputCanvas()?.nativeElement;
    if (latency) {
      this.latencyChart?.destroy();
      this.latencyChart = new Chart(latency, {
        type: 'line',
        data: { labels: value.timeSeries.map((item) => item.timestamp), datasets: [
          { label: 'Average duration', data: value.timeSeries.map((item) => item.requestDurationAverage), borderColor: '#3b82f6' },
          { label: 'P95 duration', data: value.timeSeries.map((item) => item.requestDurationP95), borderColor: '#f59e0b' },
          { label: 'Time to quorum', data: value.timeSeries.map((item) => item.timeToQuorumAverage), borderColor: '#10b981' },
          { label: 'Time to final decision', data: value.timeSeries.map((item) => item.timeToFinalDecisionAverage), borderColor: '#8b5cf6' },
        ] },
        options: { responsive: true, animation: false, maintainAspectRatio: false },
      });
    }
    if (throughput) {
      this.throughputChart?.destroy();
      this.throughputChart = new Chart(throughput, {
        type: 'line',
        data: { labels: value.timeSeries.map((item) => item.timestamp), datasets: [
          { label: 'Successful', data: value.timeSeries.map((item) => item.successful), borderColor: '#10b981' },
          { label: 'Rejected', data: value.timeSeries.map((item) => item.rejected), borderColor: '#f59e0b' },
          { label: 'Failed', data: value.timeSeries.map((item) => item.failed), borderColor: '#ef4444' },
        ] },
        options: { responsive: true, animation: false, maintainAspectRatio: false },
      });
    }
  }

  ngOnDestroy(): void {
    this.latencyChart?.destroy();
    this.throughputChart?.destroy();
  }
}
