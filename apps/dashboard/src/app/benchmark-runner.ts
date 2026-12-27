import { Observable, Subscription } from 'rxjs';
import type {
  PlaygroundTestCase,
  ProductionTestResult,
} from './playground-session';
import type { BenchmarkMeasurement } from './benchmark-statistics';

export interface BenchmarkConfiguration {
  measuredRequests: number;
  warmupRequests: number;
  concurrency: number;
}

export interface BenchmarkRun {
  measurements: BenchmarkMeasurement[];
  warmupCompleted: number;
  durationMs: number;
  measuredDurationMs: number;
  cancelled: boolean;
  listener?: Pick<
    ProductionTestResult['listener'],
    'blockchain' | 'quorum' | 'enabledProviderCount' | 'timeoutMs'
  >;
  consensusStrategy?: string;
}

export interface BenchmarkTransport {
  execute(executionId: string): Observable<{ results: ProductionTestResult[] }>;
  cancel(executionId: string): void;
}

export function validBenchmarkConfiguration(
  config: BenchmarkConfiguration,
): boolean {
  return (
    Number.isSafeInteger(config.measuredRequests) &&
    config.measuredRequests >= 1 &&
    config.measuredRequests <= 10000 &&
    Number.isSafeInteger(config.warmupRequests) &&
    config.warmupRequests >= 0 &&
    config.warmupRequests <= 1000 &&
    Number.isSafeInteger(config.concurrency) &&
    config.concurrency >= 1 &&
    config.concurrency <= 32
  );
}

function failureDescription(error: unknown): string {
  if (
    error &&
    typeof error === 'object' &&
    'status' in error &&
    typeof error.status === 'number' &&
    Number.isInteger(error.status) &&
    error.status > 0
  ) {
    return `HTTP ${error.status}`;
  }
  return 'Network or management API error';
}

export class BenchmarkRunner {
  private readonly active = new Map<string, () => void>();
  private cancelled = false;
  readonly measurements: BenchmarkMeasurement[] = [];
  warmupCompleted = 0;
  listener?: BenchmarkRun['listener'];
  consensusStrategy?: string;

  constructor(
    private readonly transport: BenchmarkTransport,
    private readonly now: () => number = () => performance.now(),
    private readonly nextId: () => string = () => crypto.randomUUID(),
  ) {}

  cancel(): void {
    this.cancelled = true;
    for (const cancel of [...this.active.values()]) {
      cancel();
    }
  }

  async run(
    config: BenchmarkConfiguration,
    request: PlaygroundTestCase['request'],
  ): Promise<BenchmarkRun> {
    if (!validBenchmarkConfiguration(config)) {
      throw new RangeError('Invalid benchmark configuration');
    }
    const started = this.now();
    await this.phase(
      config.warmupRequests,
      config.concurrency,
      request.method,
      true,
    );
    const measuredStarted = this.now();
    if (!this.cancelled) {
      await this.phase(
        config.measuredRequests,
        config.concurrency,
        request.method,
        false,
      );
    }
    const ended = this.now();
    return {
      measurements: [...this.measurements],
      warmupCompleted: this.warmupCompleted,
      durationMs: ended - started,
      measuredDurationMs:
        this.cancelled && this.warmupCompleted < config.warmupRequests
          ? 0
          : ended - measuredStarted,
      cancelled: this.cancelled,
      ...(this.listener ? { listener: this.listener } : {}),
      ...(this.consensusStrategy
        ? { consensusStrategy: this.consensusStrategy }
        : {}),
    };
  }

  private async phase(
    count: number,
    concurrency: number,
    method: string,
    warmup: boolean,
  ): Promise<void> {
    let next = 0;
    const worker = async () => {
      while (!this.cancelled && next < count) {
        next++;
        const sample = await this.request(method);
        if (warmup) {
          if (sample.outcome !== 'cancelled') {
            this.warmupCompleted++;
          }
        } else {
          this.measurements.push(sample);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(count, concurrency) }, worker),
    );
  }

  private request(method: string): Promise<BenchmarkMeasurement> {
    const id = this.nextId();
    const started = this.now();
    return new Promise((resolve) => {
      let done = false;
      const subscription = new Subscription();
      const finish = (
        measurement: Omit<
          BenchmarkMeasurement,
          'method' | 'endpointDurationMs'
        >,
      ) => {
        if (done) {
          return;
        }
        done = true;
        this.active.delete(id);
        resolve({
          method,
          endpointDurationMs: this.now() - started,
          ...measurement,
        });
      };
      this.active.set(id, () => {
        subscription.unsubscribe();
        this.transport.cancel(id);
        finish({ outcome: 'cancelled', upstream: [], error: 'Cancelled' });
      });
      subscription.add(
        this.transport.execute(id).subscribe({
          next: (response) => {
            const result = response.results[0];
            if (!result) {
              finish({
                outcome: 'failure',
                upstream: [],
                error: 'Missing production test result',
              });
              return;
            }
            this.listener = {
              blockchain: result.listener.blockchain,
              quorum: result.listener.quorum,
              enabledProviderCount: result.listener.enabledProviderCount,
              timeoutMs: result.listener.timeoutMs,
            };
            if (result.consensusStrategy) {
              this.consensusStrategy = result.consensusStrategy;
            }
            const error = result.jsonRpcError?.code;
            let outcome: BenchmarkMeasurement['outcome'] = 'failure';
            let description = 'Production request failed';
            if (result.status === 'accepted') {
              outcome = 'success';
            } else if (result.status === 'cancelled') {
              outcome = 'cancelled';
              description = 'Cancelled';
            } else if (
              typeof error === 'number' &&
              Number.isSafeInteger(error)
            ) {
              description = `JSON-RPC ${error}`;
            } else if (result.httpStatus && result.httpStatus >= 400) {
              description = `HTTP ${result.httpStatus}`;
            }
            finish({
              outcome,
              upstream: result.upstreamTimings ?? [],
              ...(outcome === 'success' ? {} : { error: description }),
            });
          },
          error: (error: unknown) =>
            finish({
              outcome: 'failure',
              upstream: [],
              error: failureDescription(error),
            }),
          complete: () => {
            if (!done) {
              finish({
                outcome: 'failure',
                upstream: [],
                error: 'Empty management response',
              });
            }
          },
        }),
      );
    });
  }
}
