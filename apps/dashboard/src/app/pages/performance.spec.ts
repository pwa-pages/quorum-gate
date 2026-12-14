import { fakeAsync, TestBed, tick } from '@angular/core/testing';
import { ActivatedRoute, Router } from '@angular/router';
import { Chart } from 'chart.js/auto';
import { Subject } from 'rxjs';

import type { PerformanceAggregate } from '@quorum-gate/shared-types';

import { GatewayApi } from '../gateway-api';
import { Performance } from './performance';

jest.mock('chart.js/auto', () => ({
  Chart: jest.fn().mockImplementation(() => ({ destroy: jest.fn() })),
}));

describe('performance filters', () => {
  it('loads and renders each selection immediately and continues polling', fakeAsync(() => {
    const responses: Subject<PerformanceAggregate>[] = [];
    const performance = jest.fn(() => {
      const response = new Subject<PerformanceAggregate>();
      responses.push(response);
      return response;
    });
    const statistics = {
      count: 1,
      average: 10,
      min: 10,
      max: 10,
      p50: 10,
      p95: 10,
      p99: 10,
    };
    const aggregate: PerformanceAggregate = {
      overview: {
        requestsPerSecond: 1,
        requestDuration: statistics,
        timeToQuorum: statistics,
        timeToFinalDecision: statistics,
        waitingAfterQuorum: statistics,
        successRate: 1,
        failureRate: 0,
      },
      byMethod: [],
      byProvider: [],
      timeSeries: [],
      runtime: {},
      droppedMonitoringEvents: 0,
      samples: [],
    };

    TestBed.configureTestingModule({
      imports: [Performance],
      providers: [
        { provide: GatewayApi, useValue: { performance } },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { paramMap: new Map([['listenerId', 'one']]) },
          },
        },
        { provide: Router, useValue: { navigate: jest.fn() } },
      ],
    });

    const fixture = TestBed.createComponent(Performance);
    fixture.detectChanges();
    expect(performance).toHaveBeenCalledTimes(1);
    responses[0].next(aggregate);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Requests/s');
    expect(Chart).toHaveBeenCalledTimes(2);

    const resolution: HTMLSelectElement = fixture.nativeElement.querySelector(
      '#performance-granularity',
    );
    resolution.value = 'hourly';
    resolution.dispatchEvent(new Event('change'));
    expect(performance).toHaveBeenLastCalledWith(
      'one',
      1000,
      'hourly',
      undefined,
    );
    fixture.detectChanges();

    const range: HTMLSelectElement = fixture.nativeElement.querySelector(
      '#performance-window',
    );
    range.value = '7';
    range.dispatchEvent(new Event('change'));
    expect(performance).toHaveBeenLastCalledWith(
      'one',
      1000,
      'hourly',
      expect.any(Number),
    );
    responses[1].next(aggregate);
    expect(Chart).toHaveBeenCalledTimes(2);
    responses[2].next({ ...aggregate });
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Requests/s');
    expect(Chart).toHaveBeenCalledTimes(4);

    tick(10_000);
    expect(performance).toHaveBeenCalledTimes(4);
    fixture.destroy();
  }));
});
