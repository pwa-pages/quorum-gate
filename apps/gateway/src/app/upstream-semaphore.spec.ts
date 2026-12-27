import { UpstreamSemaphore } from './upstream-semaphore';

describe('upstream semaphore metric isolation', () => {
  it('enforces shared capacity without recording benchmark waits, cancellations or rejections', async () => {
    const semaphore = new UpstreamSemaphore(1, 1);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = semaphore.run(
      () => held,
      Symbol('benchmark'),
      new AbortController().signal,
      undefined,
      false,
    );
    const controller = new AbortController();
    const second = semaphore.run(
      async () => undefined,
      Symbol('benchmark'),
      controller.signal,
      undefined,
      false,
    );
    const rejected = semaphore.run(
      async () => undefined,
      Symbol('benchmark'),
      new AbortController().signal,
      undefined,
      false,
    );
    await expect(rejected).rejects.toThrow('queue is full');
    expect(semaphore.metrics()).toMatchObject({ active: 1, queued: 1 });
    const cancelled = expect(second).rejects.toThrow('cancelled');
    controller.abort(new Error('cancelled'));
    await cancelled;
    release();
    await first;
    expect(semaphore.metrics()).toMatchObject({
      active: 0,
      queued: 0,
      utilization: 0,
      queueWaitCount: 0,
      queueCancelled: 0,
      queueRejected: 0,
    });
  });

  it('still records production queue waits when benchmark traffic holds a slot', async () => {
    const semaphore = new UpstreamSemaphore(1, 1);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const benchmark = semaphore.run(
      () => held,
      Symbol('benchmark'),
      new AbortController().signal,
      undefined,
      false,
    );
    const production = semaphore.run(
      async () => undefined,
      Symbol('production'),
      new AbortController().signal,
    );
    release();
    await Promise.all([benchmark, production]);
    expect(semaphore.metrics()).toMatchObject({
      active: 0,
      queued: 0,
      queueWaitCount: 1,
      queueCancelled: 0,
      queueRejected: 0,
    });
  });
});
