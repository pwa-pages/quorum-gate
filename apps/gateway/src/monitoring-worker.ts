import { parentPort, workerData } from 'node:worker_threads';
import type { DatabaseSync } from 'node:sqlite';

import { BadRequestError } from './app/errors';
import { openMonitoringDatabase } from './app/monitoring-database';
import {
  MonitoringPersistence,
  MonitoringTransactionUncertainError,
} from './app/monitoring-persistence';
import {
  MonitoringQueries,
  type MonitoringQueryCache,
} from './app/monitoring-queries';
import { InMemoryMonitoringStore } from './app/monitoring-store';
import type {
  MonitoringWorkerData,
  MonitoringWorkerError,
  MonitoringWorkerMessage,
  MonitoringWorkerRequest,
} from './app/monitoring-worker-protocol';

if (!parentPort) {
  throw new Error('Monitoring worker requires a parent port');
}
const port = parentPort;
const { databasePath, config } = workerData as MonitoringWorkerData;
const queryCache: MonitoringQueryCache = { rows: new Map(), revision: -1 };

function send(message: MonitoringWorkerMessage): void {
  port.postMessage(message);
}

function serializeError(error: unknown): MonitoringWorkerError {
  const result: MonitoringWorkerError =
    error instanceof Error
      ? { message: error.message, name: error.name }
      : { message: String(error), name: 'Error' };
  if (error instanceof BadRequestError) {
    result.statusCode = 400;
  } else if (
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number'
  ) {
    result.statusCode = error.statusCode;
  }
  return result;
}

function log(level: 'warn' | 'error', fields: object, message: string): void {
  const safeFields: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    safeFields[key] = value instanceof Error ? serializeError(value) : value;
  }
  send({ type: 'log', level, message, fields: safeFields });
}

const logger = {
  warn: (fields: object, message: string) => log('warn', fields, message),
  error: (fields: object, message: string) => log('error', fields, message),
};

class QueryStore extends InMemoryMonitoringStore {
  constructor(private readonly dropped: number) {
    super();
  }

  override metrics(): { records: number; dropped: number } {
    return { ...super.metrics(), dropped: this.dropped };
  }

  override performance(
    ...args: Parameters<InMemoryMonitoringStore['performance']>
  ) {
    return {
      ...super.performance(...args),
      droppedMonitoringEvents: this.dropped,
    };
  }
}

function query(
  db: DatabaseSync,
  request: Extract<MonitoringWorkerRequest, { operation: 'query' }>,
) {
  const store = new QueryStore(request.dropped);
  for (const event of request.events) {
    const restored = { ...event };
    store.restoreEvent(restored);
    restored.persisted = event.persisted;
  }
  const view = {
    pendingEvents: (listenerId: string) =>
      request.pending
        .map((entry) => entry.event)
        .filter((event) => event.record.listenerId === listenerId),
    liveSamples: (listenerId: string) => {
      const samples = new Map(
        view
          .pendingEvents(listenerId)
          .map((event) => [event.record.id, event.sample]),
      );
      for (const sample of store.unpersistedSamples(listenerId)) {
        samples.set(sample.id, sample);
      }
      return [...samples.values()];
    },
    getRevision: () => request.revision,
  };
  const queries = new MonitoringQueries(db, store, view, config, queryCache);
  switch (request.method) {
    case 'history':
      return queries.history(...request.args);
    case 'recentPerformance':
      return queries.recentPerformance(...request.args);
    case 'diagnostics':
      return queries.diagnostics(...request.args);
    case 'listDiagnostics':
      return queries.listDiagnostics(...request.args);
    case 'performance':
      return queries.performance(...request.args);
    default:
      throw new BadRequestError('Unknown monitoring query method');
  }
}

let db: DatabaseSync | undefined;
try {
  db = openMonitoringDatabase(databasePath, logger);
  const database = db;
  const store = new InMemoryMonitoringStore();
  const persistence = new MonitoringPersistence(
    database,
    store,
    config,
    logger,
    {
      timer: false,
      captureSnapshot: true,
    },
  );
  send({ type: 'ready', ...persistence.exportSnapshot() });
  store.clear();
  port.on('message', (request: MonitoringWorkerRequest) => {
    let committed = false;
    try {
      switch (request.operation) {
        case 'flush':
          persistence.flushBatch(request.entries);
          committed = true;
          send({
            id: request.id,
            ok: true,
            result: {
              persistedIds: config.performanceMonitoringEnabled
                ? request.entries.map((entry) => entry.event.record.id)
                : [],
              metrics: persistence.metrics(),
            },
          });
          break;
        case 'query':
          send({ id: request.id, ok: true, result: query(database, request) });
          break;
        case 'clear':
          {
            const deleted = persistence.clearDatabase();
            committed = true;
            send({
              id: request.id,
              ok: true,
              result: deleted,
            });
          }
          break;
        case 'close':
          database.close();
          send({ id: request.id, ok: true, result: null });
          port.close();
          break;
        default:
          throw new BadRequestError('Unknown monitoring worker operation');
      }
    } catch (error) {
      if (committed || error instanceof MonitoringTransactionUncertainError) {
        throw error;
      }
      send({ id: request.id, ok: false, error: serializeError(error) });
    }
  });
} catch (error) {
  if (db) {
    try {
      db.close();
    } catch (closeError) {
      logger.error(
        { err: closeError },
        'Failed to close monitoring database after initialization error',
      );
    }
  }
  send({ type: 'initError', error: serializeError(error) });
  port.close();
}
