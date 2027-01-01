import { performance } from 'node:perf_hooks';

export class UpstreamQueueFullError extends Error {
  constructor() {
    super('Upstream concurrency queue is full');
  }
}

export class UpstreamSemaphore {
  private active = 0;
  private readonly groups = new Map<
    symbol,
    Array<{ grant: () => void; cancel: () => void }>
  >();
  private readonly order: symbol[] = [];
  private queued = 0;
  private readonly startedAt = performance.now();
  private activeChangedAt = this.startedAt;
  private activeSlotMs = 0;
  private queueWaitCount = 0;
  private queueWaitTotalMs = 0;
  private queueWaitMaxMs = 0;
  private queueCancelled = 0;
  private queueRejected = 0;

  constructor(
    private readonly limit: number,
    private readonly maximumQueued: number,
  ) {}

  async run<T>(
    operation: () => Promise<T>,
    group: symbol,
    signal: AbortSignal,
    onQueueDuration?: (durationMs: number) => void,
  ): Promise<T> {
    signal.throwIfAborted();
    if (this.active < this.limit) {
      this.recordActiveTime();
      this.active++;
      onQueueDuration?.(0);
    } else {
      if (this.queued >= this.maximumQueued) {
        this.queueRejected++;
        throw new UpstreamQueueFullError();
      }
      const queuedAt = performance.now();
      await new Promise<void>((resolve, reject) => {
        const entry = {
          grant: () => {
            const queueDurationMs = performance.now() - queuedAt;
            this.recordWait(queuedAt);
            onQueueDuration?.(queueDurationMs);
            signal.removeEventListener('abort', entry.cancel);
            resolve();
          },
          cancel: () => {
            const queueDurationMs = performance.now() - queuedAt;
            onQueueDuration?.(queueDurationMs);
            const entries = this.groups.get(group);
            const index = entries?.indexOf(entry) ?? -1;
            if (entries && index >= 0) {
              entries.splice(index, 1);
              this.queued--;
              this.recordWait(queuedAt);
              this.queueCancelled++;
              if (!entries.length) {
                this.groups.delete(group);
                this.order.splice(this.order.indexOf(group), 1);
              }
            }
            signal.removeEventListener('abort', entry.cancel);
            reject(signal.reason);
          },
        };
        const entries = this.groups.get(group);
        if (entries) {
          entries.push(entry);
        } else {
          this.groups.set(group, [entry]);
          this.order.push(group);
        }
        this.queued++;
        signal.addEventListener('abort', entry.cancel, { once: true });
        if (signal.aborted) {
          entry.cancel();
        }
      });
    }
    try {
      signal.throwIfAborted();
      return await operation();
    } finally {
      this.release();
    }
  }

  private recordActiveTime(): void {
    const now = performance.now();
    this.activeSlotMs += (now - this.activeChangedAt) * this.active;
    this.activeChangedAt = now;
  }

  private recordWait(startedAt: number): void {
    const elapsed = performance.now() - startedAt;
    this.queueWaitCount++;
    this.queueWaitTotalMs += elapsed;
    this.queueWaitMaxMs = Math.max(this.queueWaitMaxMs, elapsed);
  }

  metrics() {
    const now = performance.now();
    const elapsed = now - this.startedAt;
    return {
      active: this.active,
      limit: this.limit,
      queued: this.queued,
      queueLimit: this.maximumQueued,
      utilization:
        elapsed > 0
          ? (this.activeSlotMs + (now - this.activeChangedAt) * this.active) /
            (elapsed * this.limit)
          : 0,
      queueWaitCount: this.queueWaitCount,
      queueWaitAverageMs: this.queueWaitCount
        ? this.queueWaitTotalMs / this.queueWaitCount
        : null,
      queueWaitMaxMs: this.queueWaitCount ? this.queueWaitMaxMs : null,
      queueCancelled: this.queueCancelled,
      queueRejected: this.queueRejected,
    };
  }

  private release(): void {
    const nextGroup = this.order.shift();
    if (nextGroup !== undefined) {
      const entries = this.groups.get(nextGroup);
      const next = entries?.shift();
      if (!entries || !next) {
        throw new Error('Upstream queue is inconsistent');
      }
      this.queued--;
      if (entries.length) {
        this.order.push(nextGroup);
      } else {
        this.groups.delete(nextGroup);
      }
      next.grant();
    } else {
      this.recordActiveTime();
      this.active--;
    }
  }
}
