import { Subject, of, throwError } from 'rxjs';
import {
  BenchmarkRunner,
  validBenchmarkConfiguration,
} from './benchmark-runner';
import { buildBenchmarkExport } from './benchmark-export';
import type { ProductionTestResult } from './playground-session';

const request = {
  jsonrpc: '2.0' as const,
  id: 1,
  method: 'eth_chainId',
  params: [],
};
const production = {
  status: 'accepted',
  listener: {
    blockchain: 'bsc',
    quorum: 1,
    enabledProviderCount: 1,
    timeoutMs: 1000,
  },
  upstreamTimings: [{ status: 'valid', contacted: true, durationMs: 5 }],
} as ProductionTestResult;

describe('client benchmark runner', () => {
  it('excludes warm-ups and separates failures', async () => {
    let calls = 0;
    const runner = new BenchmarkRunner(
      {
        execute: () =>
          ++calls === 3
            ? throwError(() => ({ status: 503 }))
            : of({ results: [production] }),
        cancel: jest.fn(),
      },
      () => calls * 10,
      () => String(calls),
    );
    const run = await runner.run(
      { warmupRequests: 2, measuredRequests: 2, concurrency: 1 },
      request,
    );
    expect(run.warmupCompleted).toBe(2);
    expect(run.measurements).toHaveLength(2);
    expect(run.measurements.map((sample) => sample.outcome)).toEqual([
      'failure',
      'success',
    ]);
    expect(run.measurements[0].error).toBe('HTTP 503');
  });

  it('limits concurrency and stops scheduling after cancellation', async () => {
    const subjects: Subject<{ results: ProductionTestResult[] }>[] = [];
    const cancel = jest.fn();
    const runner = new BenchmarkRunner(
      {
        execute: () => {
          const subject = new Subject<{ results: ProductionTestResult[] }>();
          subjects.push(subject);
          return subject;
        },
        cancel,
      },
      () => 10,
      (() => {
        let id = 0;
        return () => String(++id);
      })(),
    );
    const pending = runner.run(
      { warmupRequests: 0, measuredRequests: 10, concurrency: 2 },
      request,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(subjects).toHaveLength(2);
    subjects[0].next({ results: [production] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(subjects).toHaveLength(3);
    runner.cancel();
    const run = await pending;
    expect(subjects).toHaveLength(3);
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(run.cancelled).toBe(true);
    expect(run.measurements.map((sample) => sample.outcome).sort()).toEqual([
      'cancelled',
      'cancelled',
      'success',
    ]);
  });

  it('does not start measured requests when cancelled during warm-up', async () => {
    const subjects: Subject<{ results: ProductionTestResult[] }>[] = [];
    const runner = new BenchmarkRunner(
      {
        execute: () => {
          const subject = new Subject<{ results: ProductionTestResult[] }>();
          subjects.push(subject);
          return subject;
        },
        cancel: jest.fn(),
      },
      () => 10,
      () => 'warmup',
    );
    const pending = runner.run(
      { warmupRequests: 2, measuredRequests: 5, concurrency: 1 },
      request,
    );
    expect(subjects).toHaveLength(1);
    runner.cancel();
    const result = await pending;
    expect(subjects).toHaveLength(1);
    expect(result.measurements).toEqual([]);
    expect(result.warmupCompleted).toBe(0);
    expect(result.measuredDurationMs).toBe(0);
  });

  it('checks bounds and exports only whitelisted configuration and redacted parameters', () => {
    expect(
      validBenchmarkConfiguration({
        warmupRequests: 0,
        measuredRequests: 1,
        concurrency: 32,
      }),
    ).toBe(true);
    expect(
      validBenchmarkConfiguration({
        warmupRequests: 0,
        measuredRequests: 1,
        concurrency: 33,
      }),
    ).toBe(false);
    const listener = {
      blockchain: 'bsc',
      quorum: 1,
      enabledProviderCount: 1,
      timeoutMs: 1000,
      url: 'https://secret-host.example/path?token=secret',
      authentication: { token: 'secret-token' },
    };
    const upstream = {
      status: 'valid',
      contacted: true,
      durationMs: 5,
      url: 'https://secret-host.example/path',
    };
    const exported = buildBenchmarkExport({
      timestamp: '2026-01-01T00:00:00Z',
      method: 'eth_chainId',
      params: [
        'secret-token',
        {
          password: 'secret-password',
          url: 'https://user:pass@example.com/key?token=secret',
        },
      ],
      configuration: { warmupRequests: 0, measuredRequests: 1, concurrency: 1 },
      run: {
        warmupCompleted: 0,
        cancelled: false,
        durationMs: 10,
        measuredDurationMs: 10,
        listener,
        measurements: [
          {
            method: 'eth_chainId',
            outcome: 'success',
            endpointDurationMs: 10,
            upstream: [upstream],
          },
          {
            method: 'eth_chainId',
            outcome: 'failure',
            endpointDurationMs: 1,
            upstream: [],
            error:
              'secret-token https://user:pass@example.com/key?token=secret',
          },
        ],
      },
    });
    expect(exported.rpc.params).toEqual(['[redacted]', '[redacted]']);
    expect(exported.measurements[0].endpointMinusMaximumUpstreamMs).toBe(5);
    expect(exported.measurements[1].error).toBe('Production request failed');
    expect(JSON.stringify(exported)).not.toMatch(
      /secret|password|https:|user:pass/,
    );
  });
});
