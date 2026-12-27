import type { GatewayConfig } from './config';
import type { MonitoringPersistence } from './monitoring-persistence';
import type { MonitoringQueries } from './monitoring-queries';
import type {
  MonitoringPersistenceEntry,
  ProviderHealth,
  StoredEvent,
} from './monitoring-store';

export interface MonitoringWorkerData {
  databasePath: string;
  config: GatewayConfig;
}

export type MonitoringQueryMethod = keyof MonitoringQueries;

type MonitoringQueryRequest = {
  [K in MonitoringQueryMethod]: {
    id: number;
    operation: 'query';
    method: K;
    args: Parameters<MonitoringQueries[K]>;
    events: StoredEvent[];
    pending: MonitoringPersistenceEntry[];
    dropped: number;
    revision: number;
  };
}[MonitoringQueryMethod];

export type MonitoringWorkerRequest =
  | { id: number; operation: 'flush'; entries: MonitoringPersistenceEntry[] }
  | MonitoringQueryRequest
  | { id: number; operation: 'clear' }
  | { id: number; operation: 'close' };

export interface MonitoringWorkerError {
  message: string;
  name: string;
  statusCode?: number;
}

export interface MonitoringFlushResult {
  persistedIds: number[];
  metrics: ReturnType<MonitoringPersistence['metrics']>;
}

export type MonitoringQueryResult =
  | ReturnType<MonitoringQueries['history']>
  | ReturnType<MonitoringQueries['recentPerformance']>
  | ReturnType<MonitoringQueries['diagnostics']>
  | ReturnType<MonitoringQueries['listDiagnostics']>
  | ReturnType<MonitoringQueries['performance']>;

export type MonitoringWorkerResponse =
  | {
      id: number;
      ok: true;
      result: MonitoringFlushResult | MonitoringQueryResult | number | null;
    }
  | { id: number; ok: false; error: MonitoringWorkerError };

export type MonitoringWorkerMessage =
  | MonitoringWorkerResponse
  | {
      type: 'ready';
      events: StoredEvent[];
      health: ProviderHealth[];
      nextId: number;
    }
  | { type: 'initError'; error: MonitoringWorkerError }
  | {
      type: 'log';
      level: 'warn' | 'error';
      message: string;
      fields: Record<string, unknown>;
    };
