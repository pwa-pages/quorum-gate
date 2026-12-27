import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Worker } from 'node:worker_threads';

import Fastify from 'fastify';

import { DEFAULT_CONFIG } from './config';
import { MonitoringPersistence } from './monitoring-persistence';
import {
  InMemoryMonitoringStore,
  type MonitoringEvent,
} from './monitoring-store';
import { MonitoringWorkerClient } from './monitoring-worker-client';

const workerPath = resolve(
  __dirname,
  '../../../../dist/apps/gateway/monitoring-worker.js',
);
const logger = Fastify({ logger: false }).log;

function event(): MonitoringEvent {
  return {
    listenerId: 'listener',
    blockchain: 'bsc',
    method: 'eth_chainId',
    consensusStrategy: 'strict-equality',
    quorum: 1,
    totalProviders: 1,
    agreeingProviders: 1,
    disagreements: 0,
    disagreeingEndpointIds: [],
    outcome: 'success',
    errorCode: null,
    durationMs: 10,
    providers: [
      {
        endpoint: {
          id: 'provider',
          name: 'Provider',
          url: 'https://example.test',
          enabled: true,
        },
        contacted: true,
        status: 'valid',
        latencyMs: 5,
      },
    ],
  };
}

describe('monitoring worker client', () => {
  let directory: string;
  let databasePath: string;
  let store: InMemoryMonitoringStore;
  let client: MonitoringWorkerClient;

  beforeEach(async () => {
    directory = mkdtempSync(join(tmpdir(), 'quorum-monitoring-worker-'));
    databasePath = join(directory, 'monitoring.sqlite');
    store = new InMemoryMonitoringStore();
    client = new MonitoringWorkerClient(
      databasePath,
      store,
      DEFAULT_CONFIG,
      logger,
      workerPath,
    );
    await client.ready();
  });

  afterEach(async () => {
    await client.close().catch(() => undefined);
    rmSync(directory, { recursive: true, force: true });
  });

  it('persists a batch, restores history and health, and continues record IDs', async () => {
    store.record(event());
    store.record(event());
    expect(client.metrics().pending).toBe(2);
    expect(await client.flush()).toBe(true);
    expect(client.metrics().pending).toBe(0);
    await client.close();

    store = new InMemoryMonitoringStore();
    client = new MonitoringWorkerClient(
      databasePath,
      store,
      DEFAULT_CONFIG,
      logger,
      workerPath,
    );
    await client.ready();
    expect(store.history('listener').map((record) => record.id)).toEqual([
      2, 1,
    ]);
    expect(store.providerHealth('listener')).toHaveLength(1);
    store.record(event());
    expect(store.history('listener')[0].id).toBe(3);
    const history = await client.history('listener', 10);
    expect(history.map((record) => record.id)).toEqual([3, 2, 1]);
    const result = await client.performance(
      'listener',
      { listenerId: 'listener' },
      'hourly',
      {},
    );
    expect(result.overview.requestDuration.count).toBe(3);
  });

  it('restores a database written by the existing persistence implementation', async () => {
    await client.close();
    const database = new DatabaseSync(databasePath);
    let legacyDiagnostics: unknown;
    try {
      const legacyStore = new InMemoryMonitoringStore();
      const legacy = new MonitoringPersistence(
        database,
        legacyStore,
        DEFAULT_CONFIG,
        logger,
      );
      legacyStore.record({
        ...event(),
        outcome: 'failed',
        diagnostics: { incomingRequest: '{"id":1}', endpoints: [] },
      });
      legacy.close();
      const row = database
        .prepare('SELECT diagnostics_json AS json FROM monitoring_failure_diagnostics')
        .get() as { json: string };
      legacyDiagnostics = JSON.parse(row.json);
    } finally {
      database.close();
    }

    store = new InMemoryMonitoringStore();
    client = new MonitoringWorkerClient(
      databasePath,
      store,
      DEFAULT_CONFIG,
      logger,
      workerPath,
    );
    await client.ready();
    expect(store.history('listener')[0].id).toBe(1);
    expect(await client.diagnostics('listener', 1)).toEqual({
      status: 'available',
      diagnostics: legacyDiagnostics,
    });
    store.record(event());
    expect(store.history('listener')[0].id).toBe(2);
  });

  it('keeps the event loop responsive and queries consistent while a write is blocked', async () => {
    const lock = new DatabaseSync(databasePath);
    try {
      lock.exec('BEGIN IMMEDIATE');
      store.record(event());
      const flush = client.flush();
      const query = client.performance(
        'listener',
        { listenerId: 'listener' },
        'hourly',
        {},
      );
      await new Promise<void>((done) => setTimeout(done, 75));
      store.record(event());
      lock.exec('COMMIT');
      expect(await flush).toBe(true);
      expect((await query).overview.requestDuration.count).toBe(2);
      expect(
        (await client.history('listener', 10)).map((item) => item.id),
      ).toEqual([2, 1]);
      expect(await client.flush()).toBe(true);
      expect(
        (
          await client.performance(
            'listener',
            { listenerId: 'listener' },
            'hourly',
            {},
          )
        ).overview.requestDuration.count,
      ).toBe(2);
    } finally {
      lock.close();
    }
  });

  it('retains failed transactions for retry without duplicate rollups', async () => {
    const database = new DatabaseSync(databasePath);
    try {
      database.exec(`CREATE TRIGGER reject_event BEFORE INSERT ON monitoring_event_snapshots
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
      store.record(event());
      expect(await client.flush()).toBe(false);
      expect(client.metrics()).toMatchObject({
        pending: 1,
        persistenceFailures: 1,
      });
      database.exec('DROP TRIGGER reject_event');
      expect(await client.flush()).toBe(true);
      expect(
        (
          await client.performance(
            'listener',
            { listenerId: 'listener' },
            'hourly',
            {},
          )
        ).overview.requestDuration.count,
      ).toBe(1);
    } finally {
      database.close();
    }
  });

  it('preserves pending and in-memory records when database clear fails', async () => {
    const database = new DatabaseSync(databasePath);
    try {
      store.record(event());
      expect(await client.flush()).toBe(true);
      store.record(event());
      database.exec(`CREATE TRIGGER reject_clear BEFORE DELETE ON monitoring_event_snapshots
        BEGIN SELECT RAISE(ABORT, 'injected clear failure'); END`);
      await expect(client.clear()).rejects.toThrow('injected clear failure');
      expect(client.metrics().pending).toBe(1);
      expect(store.history('listener').map((record) => record.id)).toEqual([
        2, 1,
      ]);
      database.exec('DROP TRIGGER reject_clear');
      await client.clear();
      expect(store.history('listener')).toEqual([]);
    } finally {
      database.close();
    }
  });

  it('keeps records received while clear is in flight', async () => {
    const lock = new DatabaseSync(databasePath);
    try {
      store.record(event());
      expect(await client.flush()).toBe(true);
      store.record(event());
      lock.exec('BEGIN IMMEDIATE');
      const clearing = client.clear();
      await new Promise<void>((done) => setTimeout(done, 75));
      const request = event();
      store.record({
        ...request,
        outcome: 'failed',
        providers: [{ ...request.providers[0], status: 'timed-out' }],
      });
      lock.exec('COMMIT');
      await clearing;
      expect(
        (await client.history('listener', 10)).map((record) => record.id),
      ).toEqual([3]);
      expect(store.providerHealth('listener')).toHaveLength(1);
      expect(store.providerHealth('listener')[0].lastSuccessAt).toBeNull();
      expect(await client.flush()).toBe(true);
      expect(
        (await client.history('listener', 10)).map((record) => record.id),
      ).toEqual([3]);
      const row = lock
        .prepare('SELECT health_json AS json FROM monitoring_health_snapshots')
        .get() as { json: string };
      expect(JSON.parse(row.json).lastSuccessAt).toBeNull();
    } finally {
      lock.close();
    }
  });

  it('stops rather than replaying an unacknowledged batch after a worker exits', async () => {
    const lock = new DatabaseSync(databasePath);
    try {
      lock.exec('BEGIN IMMEDIATE');
      store.record(event());
      const flushing = client.flush();
      const worker = Reflect.get(client, 'worker') as Worker;
      await worker.terminate();
      expect(await flushing).toBe(false);
      expect(client.metrics()).toMatchObject({
        pending: 1,
        persistenceFailures: 1,
      });
      expect(await client.flush()).toBe(false);
      await expect(client.history('listener', 10)).rejects.toThrow('worker');
      lock.exec('COMMIT');
    } finally {
      lock.close();
    }
  });

  it('does not replay a batch committed before the worker exits without acknowledging', async () => {
    await client.close();
    const fixture = join(directory, 'commit-before-exit.cjs');
    writeFileSync(
      fixture,
      `
        const { parentPort, workerData } = require('node:worker_threads');
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(workerData.databasePath);
        parentPort.postMessage({ type: 'ready', events: [], health: [], nextId: 1 });
        parentPort.on('message', (message) => {
          if (message.operation !== 'flush') return;
          const event = message.entries[0].event;
          db.exec('BEGIN IMMEDIATE');
          db.prepare('INSERT INTO monitoring_event_snapshots VALUES (?, ?, ?, ?)')
            .run(event.record.id, event.record.listenerId, event.record.timestamp, JSON.stringify(event));
          db.exec('COMMIT');
          db.close();
          process.exit(1);
        });
      `,
    );
    store = new InMemoryMonitoringStore();
    client = new MonitoringWorkerClient(
      databasePath,
      store,
      DEFAULT_CONFIG,
      logger,
      fixture,
    );
    await client.ready();
    store.record(event());
    expect(await client.flush()).toBe(false);
    expect(client.metrics()).toMatchObject({
      pending: 1,
      persistenceFailures: 1,
    });
    expect(await client.flush()).toBe(false);
    const database = new DatabaseSync(databasePath);
    try {
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM monitoring_event_snapshots')
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });

  it('bounds the pending queue and reports drops without losing in-memory monitoring', async () => {
    const request = { ...event(), totalProviders: 0, providers: [] };
    for (let i = 0; i < 10_001; i++) {
      store.record(request);
    }
    expect(client.metrics()).toMatchObject({
      pending: 10_000,
      persistenceDropped: 1,
    });
    expect(store.history('listener')[0].id).toBe(10_001);
    await client.clear();
    expect(client.metrics().pending).toBe(0);
  });

  it('bounds the queue by bytes as well as record count', async () => {
    store.record({
      ...event(),
      outcome: 'failed',
      diagnostics: {
        incomingRequest: 'x'.repeat(16 * 1024 * 1024),
        endpoints: [],
      },
    });
    expect(client.metrics()).toMatchObject({
      pending: 0,
      persistenceDropped: 1,
    });
    expect(store.history('listener')).toHaveLength(1);
    await client.clear();
  });

  it('paginates persisted history beyond the in-memory listener limit', async () => {
    const request = { ...event(), totalProviders: 0, providers: [] };
    for (let i = 0; i < 1_005; i++) {
      store.record(request);
    }
    expect(await client.flush()).toBe(true);
    expect(store.history('listener')).toHaveLength(1_000);
    expect(
      (await client.history('listener', 3, 5)).map((record) => record.id),
    ).toEqual([4, 3, 2]);
    expect(
      (await client.history('listener', 3, 2)).map((record) => record.id),
    ).toEqual([1]);
  });

  it('runs retention in the worker during a flush', async () => {
    store.record(event());
    expect(await client.flush()).toBe(true);
    const database = new DatabaseSync(databasePath);
    try {
      database
        .prepare('UPDATE monitoring_event_snapshots SET timestamp = ?')
        .run('2000-01-01T00:00:00.000Z');
      expect(await client.flush()).toBe(true);
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM monitoring_event_snapshots')
          .get(),
      ).toEqual({ count: 0 });
    } finally {
      database.close();
    }
  });

  it('rejects startup when the worker cannot be loaded', async () => {
    const broken = new MonitoringWorkerClient(
      databasePath,
      new InMemoryMonitoringStore(),
      DEFAULT_CONFIG,
      logger,
      join(directory, 'missing-worker.js'),
    );
    await expect(broken.ready()).rejects.toThrow();
    await expect(broken.close()).rejects.toThrow();
  });

  it('rejects startup when the worker cannot open its database', async () => {
    const badPath = join(directory, 'not-a-directory');
    const database = new DatabaseSync(badPath);
    database.close();
    const broken = new MonitoringWorkerClient(
      join(badPath, 'monitoring.sqlite'),
      new InMemoryMonitoringStore(),
      DEFAULT_CONFIG,
      logger,
      workerPath,
    );
    await expect(broken.ready()).rejects.toThrow();
    await expect(broken.close()).rejects.toThrow();
  });

  it('flushes pending data on graceful shutdown', async () => {
    store.record(event());
    await client.close();
    const database = new DatabaseSync(databasePath);
    try {
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM monitoring_event_snapshots')
          .get(),
      ).toEqual({ count: 1 });
    } finally {
      database.close();
    }
  });
});
