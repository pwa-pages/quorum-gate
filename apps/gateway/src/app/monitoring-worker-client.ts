import { Worker } from 'node:worker_threads';

import type { FastifyBaseLogger } from 'fastify';

import type { GatewayConfig } from './config';
import type { MonitoringQueries } from './monitoring-queries';
import type { MonitoringQueryApi } from './monitoring-query-api';
import {
  InMemoryMonitoringStore,
  type MonitoringPersistenceEntry,
} from './monitoring-store';
import type {
  MonitoringFlushResult,
  MonitoringWorkerError,
  MonitoringWorkerMessage,
  MonitoringWorkerRequest,
} from './monitoring-worker-protocol';

const FLUSH_INTERVAL_MS = 30_000;
const RESPONSE_TIMEOUT_MS = 30_000;
const PENDING_RECORD_LIMIT = 10_000;
const PENDING_BYTE_LIMIT = 16 * 1024 * 1024;

type RequestWithoutId<T> = T extends { id: number } ? Omit<T, 'id'> : never;
type WorkerRequest = RequestWithoutId<MonitoringWorkerRequest>;

interface PendingEntry {
  entry: MonitoringPersistenceEntry;
  bytes: number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function workerError(error: MonitoringWorkerError): Error {
  const result = new Error(error.message);
  result.name = error.name;
  if (error.statusCode !== undefined) {
    Object.assign(result, { statusCode: error.statusCode });
  }
  return result;
}

export class MonitoringWorkerClient implements MonitoringQueryApi {
  private worker?: Worker;
  private readyPromise?: Promise<void>;
  private resolveReady?: () => void;
  private rejectReady?: (error: Error) => void;
  private readyTimer?: ReturnType<typeof setTimeout>;
  private timer?: ReturnType<typeof setInterval>;
  private readonly requests = new Map<number, PendingRequest>();
  private nextRequestId = 1;
  private readonly pending: PendingEntry[] = [];
  private pendingBytes = 0;
  private dropped = 0;
  private failures = 0;
  private revision = 0;
  private storageBytes: number | null = null;
  private storageOverBudget = false;
  private failure?: Error;
  private closing = false;
  private closePromise?: Promise<void>;
  private inFlight?: Promise<boolean>;
  private clearing?: Promise<number>;

  constructor(
    private readonly databasePath: string,
    private readonly store: InMemoryMonitoringStore,
    private readonly config: GatewayConfig,
    private readonly log: FastifyBaseLogger,
    private readonly workerPath: string,
  ) {}

  ready(): Promise<void> {
    if (this.readyPromise) {
      return this.readyPromise;
    }
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
      this.readyTimer = setTimeout(
        () =>
          this.fail(new Error('Monitoring worker initialization timed out')),
        RESPONSE_TIMEOUT_MS,
      );
      try {
        this.worker = new Worker(this.workerPath, {
          workerData: { databasePath: this.databasePath, config: this.config },
        });
        this.worker.on('message', (message: MonitoringWorkerMessage) => {
          try {
            this.onMessage(message);
          } catch (error) {
            this.fail(error instanceof Error ? error : new Error(String(error)));
          }
        });
        this.worker.on('error', (error) => this.fail(error));
        this.worker.on('messageerror', (error) => this.fail(error));
        this.worker.on('exit', (code) => {
          if (!this.closing) {
            this.fail(
              new Error(`Monitoring worker exited unexpectedly (code ${code})`),
            );
          }
        });
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    return this.readyPromise;
  }

  private onMessage(message: MonitoringWorkerMessage): void {
    if (this.failure) {
      return;
    }
    if ('type' in message) {
      if (message.type === 'ready') {
        if (this.readyTimer) {
          clearTimeout(this.readyTimer);
        }
        this.store.setNextId(message.nextId);
        for (const event of message.events) {
          this.store.restoreEvent(event);
        }
        for (const health of message.health) {
          this.store.restoreHealth(health);
        }
        this.store.setPersistenceSink((entry) => this.enqueue(entry));
        this.timer = setInterval(() => {
          void this.flush();
        }, FLUSH_INTERVAL_MS);
        this.timer.unref();
        this.resolveReady?.();
        this.resolveReady = undefined;
        this.rejectReady = undefined;
      } else if (message.type === 'initError') {
        this.fail(workerError(message.error));
      } else {
        this.log[message.level](message.fields, message.message);
      }
      return;
    }
    const request = this.requests.get(message.id);
    if (!request) {
      return;
    }
    this.requests.delete(message.id);
    clearTimeout(request.timer);
    if (message.ok) {
      request.resolve(message.result);
    } else {
      request.reject(workerError(message.error));
    }
  }

  private fail(error: Error): void {
    if (this.failure) {
      return;
    }
    this.failure = error;
    this.failures++;
    this.log.error(
      { err: error, pending: this.pending.length },
      'Monitoring worker failed',
    );
    if (this.readyTimer) {
      clearTimeout(this.readyTimer);
    }
    if (this.timer) {
      clearInterval(this.timer);
    }
    this.rejectReady?.(error);
    this.resolveReady = undefined;
    this.rejectReady = undefined;
    for (const request of this.requests.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.requests.clear();
    void this.worker?.terminate().catch((terminationError: unknown) => {
      this.log.error(
        { err: terminationError },
        'Monitoring worker could not be terminated',
      );
    });
  }

  private send<T>(request: WorkerRequest): Promise<T> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    if (!this.worker) {
      return Promise.reject(new Error('Monitoring worker is not initialized'));
    }
    const id = this.nextRequestId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.fail(
          new Error(`Monitoring worker ${request.operation} timed out`),
        );
      }, RESPONSE_TIMEOUT_MS);
      this.requests.set(id, {
        resolve: (result) => resolve(result as T),
        reject,
        timer,
      });
      try {
        this.worker?.postMessage({ ...request, id });
      } catch (error) {
        this.fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private enqueue(entry: MonitoringPersistenceEntry): void {
    const json = JSON.stringify(entry);
    const bytes = Buffer.byteLength(json);
    if (
      this.pending.length >= PENDING_RECORD_LIMIT ||
      this.pendingBytes + bytes > PENDING_BYTE_LIMIT
    ) {
      this.dropped++;
      if (this.dropped === 1 || this.dropped % 1000 === 0) {
        this.log.warn(
          {
            dropped: this.dropped,
            pending: this.pending.length,
            pendingBytes: this.pendingBytes,
          },
          'Monitoring persistence queue is full; dropping new monitoring data',
        );
      }
      return;
    }
    this.pending.push({
      entry: JSON.parse(json) as MonitoringPersistenceEntry,
      bytes,
    });
    this.pendingBytes += bytes;
  }

  flush(): Promise<boolean> {
    if (this.inFlight) {
      return this.inFlight;
    }
    if (this.clearing) {
      return this.clearing.then(() => this.flush());
    }
    if (this.failure) {
      return Promise.resolve(false);
    }
    const batch = this.pending.slice();
    const operation = this.send<MonitoringFlushResult>({
      operation: 'flush',
      entries: batch.map(({ entry }) => entry),
    })
      .then((result) => {
        this.pending.splice(0, batch.length);
        this.pendingBytes -= batch.reduce((sum, item) => sum + item.bytes, 0);
        if (this.config.performanceMonitoringEnabled) {
          this.store.markPersisted(result.persistedIds);
        }
        this.storageBytes = result.metrics.storageBytes;
        this.storageOverBudget = result.metrics.storageOverBudget;
        this.revision++;
        return true;
      })
      .catch((error: unknown) => {
        if (!this.failure) {
          this.failures++;
          this.log.error(
            {
              err: error,
              failures: this.failures,
              pending: this.pending.length,
            },
            'Monitoring persistence flush failed',
          );
        }
        return false;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    this.inFlight = operation;
    return operation;
  }

  private async query<K extends keyof MonitoringQueries>(
    method: K,
    ...args: Parameters<MonitoringQueries[K]>
  ): Promise<ReturnType<MonitoringQueries[K]>> {
    while (this.clearing || this.inFlight) {
      if (this.clearing) {
        await this.clearing;
      } else if (this.inFlight) {
        await this.inFlight;
      }
    }
    const listenerId = args[0];
    const request = {
      operation: 'query',
      method,
      args,
      events: this.store.snapshot(listenerId),
      pending: this.pending
        .filter(({ entry }) => entry.event.record.listenerId === listenerId)
        .map(({ entry }) => entry),
      dropped: this.store.metrics().dropped,
      revision: this.revision,
    } as Extract<WorkerRequest, { operation: 'query' }>;
    return this.send<ReturnType<MonitoringQueries[K]>>(request);
  }

  history(...args: Parameters<MonitoringQueries['history']>) {
    return this.query('history', ...args);
  }

  recentPerformance(
    ...args: Parameters<MonitoringQueries['recentPerformance']>
  ) {
    return this.query('recentPerformance', ...args);
  }

  diagnostics(...args: Parameters<MonitoringQueries['diagnostics']>) {
    return this.query('diagnostics', ...args);
  }

  listDiagnostics(...args: Parameters<MonitoringQueries['listDiagnostics']>) {
    return this.query('listDiagnostics', ...args);
  }

  performance(...args: Parameters<MonitoringQueries['performance']>) {
    return this.query('performance', ...args);
  }

  clear(): Promise<number> {
    if (this.clearing) {
      return this.clearing;
    }
    const operation = this.clearInternal().finally(() => {
      this.clearing = undefined;
    });
    this.clearing = operation;
    return operation;
  }

  private async clearInternal(): Promise<number> {
    if (this.inFlight) {
      await this.inFlight;
    }
    const cutoff = this.store.nextRecordId() - 1;
    const deleted = await this.send<number>({ operation: 'clear' });
    for (let i = this.pending.length - 1; i >= 0; i--) {
      if (this.pending[i].entry.event.record.id <= cutoff) {
        this.pendingBytes -= this.pending[i].bytes;
        this.pending.splice(i, 1);
      }
    }
    const successes = new Map<string, string>();
    for (const { entry } of this.pending) {
      for (const health of entry.health) {
        const key = JSON.stringify([health.listenerId, health.endpointId]);
        if (health.status === 'valid') {
          successes.set(key, health.timestamp);
        }
        health.lastSuccessAt = successes.get(key) ?? null;
      }
    }
    this.revision++;
    this.storageBytes = null;
    this.storageOverBudget = false;
    return deleted + this.store.clearThrough(cutoff);
  }

  metrics() {
    return {
      pending: this.pending.length,
      pendingBytes: this.pendingBytes,
      persistenceDropped: this.dropped,
      persistenceFailures: this.failures,
      storageBytes: this.storageBytes,
      storageOverBudget: this.storageOverBudget,
    };
  }

  close(): Promise<void> {
    if (!this.closePromise) {
      this.closePromise = this.closeInternal();
    }
    return this.closePromise;
  }

  private async closeInternal(): Promise<void> {
    if (!this.readyPromise) {
      return;
    }
    if (this.timer) {
      clearInterval(this.timer);
    }
    try {
      await this.readyPromise;
      if (this.clearing) {
        await this.clearing;
      }
      if (this.inFlight) {
        await this.inFlight;
      }
      if (this.pending.length && !(await this.flush())) {
        throw new Error(
          'Pending monitoring data could not be persisted during shutdown',
        );
      }
      await this.send<null>({ operation: 'close' });
    } finally {
      this.closing = true;
      if (this.worker) {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            this.worker.terminate(),
            new Promise<never>((_resolve, reject) => {
              timeout = setTimeout(
                () => reject(new Error('Monitoring worker termination timed out')),
                RESPONSE_TIMEOUT_MS,
              );
            }),
          ]);
        } finally {
          if (timeout) {
            clearTimeout(timeout);
          }
        }
      }
    }
  }
}
