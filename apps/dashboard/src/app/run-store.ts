import { Injectable } from '@angular/core';
import type {
  ExecutionResult,
  PlaygroundTestCase,
  ProductionTestResult,
} from './playground-session';

export type RunKind = 'direct' | 'production';

export interface AnalysisRunItem {
  testCase: PlaygroundTestCase;
  result?: ExecutionResult;
  production?: ProductionTestResult;
}

/** Immutable snapshot of one execution, shared with the analysis view. */
export interface AnalysisRun {
  id: string;
  kind: RunKind;
  startedAt: string;
  complete: boolean;
  /** Number of requests submitted; items only hold those that finished. */
  total: number;
  listener: { id: string; name: string; slug: string; blockchain: string };
  providers: Array<{ id: string; name: string }>;
  quorum: number | null;
  timeoutMs?: number;
  referenceHeight: number | null;
  items: AnalysisRunItem[];
}

export interface RunSummary {
  id: string;
  kind: RunKind;
  startedAt: string;
  listenerId: string;
  requests: number;
  methods: string;
}

export function summarizeRun(run: AnalysisRun): RunSummary {
  const methods = [...new Set(run.items.map((item) => item.testCase.method))];
  return {
    id: run.id,
    kind: run.kind,
    startedAt: run.startedAt,
    listenerId: run.listener.id,
    requests: run.items.length,
    methods: methods.length > 2 ? `${methods.slice(0, 2).join(', ')} +${methods.length - 2}` : methods.join(', '),
  };
}

const DATABASE = 'quorumgate-playground';
const STORE = 'runs';
export const MAXIMUM_STORED_RUNS = 20;

/** Keeps recent runs in this browser; falls back to memory without IndexedDB. */
@Injectable({ providedIn: 'root' })
export class RunStore {
  private readonly memory = new Map<string, AnalysisRun>();
  private database?: Promise<IDBDatabase | null>;

  async save(run: AnalysisRun): Promise<void> {
    this.memory.set(run.id, run);
    const database = await this.open();
    if (!database) {
      return;
    }
    await this.request(database, 'readwrite', (store) => store.put(run));
    const expired = (await this.list()).slice(MAXIMUM_STORED_RUNS);
    for (const old of expired) {
      await this.request(database, 'readwrite', (store) => store.delete(old.id));
    }
  }

  async get(id: string): Promise<AnalysisRun | undefined> {
    const database = await this.open();
    return database
      ? (await this.request<AnalysisRun | undefined>(database, 'readonly', (store) => store.get(id))) ?? this.memory.get(id)
      : this.memory.get(id);
  }

  /** Newest first. */
  async list(): Promise<AnalysisRun[]> {
    const database = await this.open();
    const runs = database
      ? await this.request<AnalysisRun[]>(database, 'readonly', (store) => store.getAll())
      : [...this.memory.values()];
    return runs.sort((left, right) => right.startedAt.localeCompare(left.startedAt));
  }

  async clear(): Promise<void> {
    this.memory.clear();
    const database = await this.open();
    if (database) {
      await this.request(database, 'readwrite', (store) => store.clear());
    }
  }

  private open(): Promise<IDBDatabase | null> {
    this.database ??= new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      const request = indexedDB.open(DATABASE, 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, { keyPath: 'id' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    });
    return this.database;
  }

  private request<T>(
    database: IDBDatabase,
    mode: IDBTransactionMode,
    operation: (store: IDBObjectStore) => IDBRequest,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, mode);
      const request = operation(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request.result as T);
      transaction.onabort = () => reject(transaction.error);
    });
  }
}
