import { UpstreamQueueFullError, UpstreamSemaphore } from './upstream-semaphore';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('upstream semaphore', () => {
  it('bounds bursts, removes cancelled waiters, and recovers after overload', async () => {
    const semaphore = new UpstreamSemaphore(1, 2);
    const gate = deferred();
    const signal = new AbortController();
    const active = semaphore.run(() => gate.promise, Symbol(), signal.signal);
    const cancelled = new AbortController();
    const first = semaphore.run(async () => 'cancelled', Symbol(), cancelled.signal);
    const firstResult = expect(first).rejects.toThrow('cancelled');
    const second = semaphore.run(async () => 'second', Symbol(), signal.signal);
    await expect(semaphore.run(async () => undefined, Symbol(), signal.signal))
      .rejects.toBeInstanceOf(UpstreamQueueFullError);
    expect(semaphore.metrics()).toMatchObject({ active: 1, queued: 2, queueRejected: 1 });
    cancelled.abort(new Error('cancelled'));
    await firstResult;
    expect(semaphore.metrics()).toMatchObject({ active: 1, queued: 1, queueCancelled: 1 });
    gate.resolve();
    await active;
    await expect(second).resolves.toBe('second');
    await expect(semaphore.run(async () => 'recovered', Symbol(), signal.signal)).resolves.toBe('recovered');
    expect(semaphore.metrics()).toMatchObject({ active: 0, queued: 0 });
  });

  it('releases slots after errors, execution cancellation, and sustained traffic', async () => {
    const semaphore = new UpstreamSemaphore(2, 20);
    const controller = new AbortController();
    await expect(semaphore.run(async () => { throw new Error('upstream failed'); }, Symbol(), controller.signal))
      .rejects.toThrow('upstream failed');
    const running = semaphore.run(() => new Promise<void>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    }), Symbol(), controller.signal);
    controller.abort(new Error('cancelled during execution'));
    await expect(running).rejects.toThrow('cancelled during execution');
    const fresh = new AbortController();
    let active = 0;
    let maximum = 0;
    for (let batch = 0; batch < 5; batch++) {
      await Promise.all(Array.from({ length: 10 }, () => semaphore.run(async () => {
        active++;
        maximum = Math.max(maximum, active);
        await Promise.resolve();
        active--;
      }, Symbol(), fresh.signal)));
    }
    expect(maximum).toBe(2);
    expect(semaphore.metrics()).toMatchObject({ active: 0, queued: 0 });
  });
});
