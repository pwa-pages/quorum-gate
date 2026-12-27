import type { DatabaseSync } from 'node:sqlite';

import type { GatewayConfig } from './config';
import {
  InMemoryMonitoringStore,
  MONITORING_LIMITS,
  type MonitoringPersistenceEntry,
  type StoredEvent,
} from './monitoring-store';
import type { ProviderHealth } from './monitoring-store-types';
import type { RequestPerformanceSample } from '@quorum-gate/shared-types';
import { recordPerformanceSamples } from './performance-rollup-storage';
import { maintainMonitoring } from './monitoring-retention';
import { compactFailureDiagnostics } from './failure-diagnostic-compaction';
import { initializeMonitoringSchema } from './monitoring-database';

const FLUSH_INTERVAL_MS = 30_000;
export const PENDING_RECORD_LIMIT = 10_000;
export const PENDING_BYTE_LIMIT = 16 * 1024 * 1024;

interface PendingEntry {
  entry: MonitoringPersistenceEntry;
}

interface Logger {
  error(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

export class MonitoringTransactionUncertainError extends Error {
  constructor(operation: string, cause: unknown) {
    super(`${operation}; transaction outcome is uncertain: ${String(cause)}`);
    this.name = 'MonitoringTransactionUncertainError';
  }
}

export interface MonitoringSnapshot {
  events: StoredEvent[];
  health: ProviderHealth[];
  nextId: number;
}

export class MonitoringPersistence {
  private readonly pending: PendingEntry[] = [];
  private pendingBytes = 0;
  private dropped = 0;
  private failures = 0;
  private revision = 0;
  private storageBytes: number | null = null;
  private overBudget = false;
  private readonly timer?: ReturnType<typeof setInterval>;
  private snapshot?: MonitoringSnapshot;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: InMemoryMonitoringStore,
    private readonly config: GatewayConfig,
    private readonly log: Logger,
    options: { timer?: boolean; captureSnapshot?: boolean } = {},
  ) {
    if (options.captureSnapshot) {
      this.snapshot = { events: [], health: [], nextId: 1 };
    }
    initializeMonitoringSchema(db);
    this.restore();
    store.setPersistenceSink((entry) => this.enqueue(entry));
    if (options.timer !== false) {
      this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
      this.timer.unref();
    }
  }

  private restore(): void {
    const newest = this.db
      .prepare(
        `SELECT MAX(id) AS id FROM (
        SELECT MAX(id) AS id FROM monitoring_event_snapshots
        UNION ALL SELECT MAX(id) AS id FROM monitoring_failure_diagnostics
      )`,
      )
      .get() as { id: number | null };
    const nextId = (newest.id ?? 0) + 1;
    if (this.snapshot) {
      this.snapshot.nextId = nextId;
    }
    this.store.setNextId(nextId);
    const rows = this.db
      .prepare(
        `SELECT selected.json, diagnostic.diagnostics_json AS diagnosticsJson FROM (
           SELECT id, event_json AS json,
             ROW_NUMBER() OVER (PARTITION BY listener_id ORDER BY id DESC) AS position
           FROM monitoring_event_snapshots WHERE timestamp >= ?
         ) AS selected
         LEFT JOIN monitoring_failure_diagnostics AS diagnostic ON diagnostic.id = selected.id
         WHERE selected.position <= ? ORDER BY selected.id DESC LIMIT ?`,
      )
      .all(
        this.historyCutoff(),
        MONITORING_LIMITS.perListener,
        MONITORING_LIMITS.records,
      ) as Array<{ json: string; diagnosticsJson: string | null }>;
    for (const row of rows.reverse()) {
      const event = JSON.parse(row.json) as StoredEvent;
      if (row.diagnosticsJson) {
        event.diagnostics = JSON.parse(row.diagnosticsJson);
      }
      this.store.restoreEvent(event);
      this.snapshot?.events.push(event);
    }
    const health = this.db
      .prepare(
        `SELECT health_json AS json FROM monitoring_health_snapshots
         ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
      )
      .all(MONITORING_LIMITS.providerHealth) as Array<{ json: string }>;
    for (const row of health.reverse()) {
      const state = JSON.parse(row.json) as ProviderHealth;
      this.store.restoreHealth(state);
      this.snapshot?.health.push(state);
    }
  }

  exportSnapshot(): MonitoringSnapshot {
    if (!this.snapshot) {
      throw new Error('Monitoring restoration snapshot was not captured');
    }
    const snapshot = this.snapshot;
    this.snapshot = undefined;
    return snapshot;
  }

  private historyCutoff(): string {
    return new Date(
      Math.max(
        -8_640_000_000_000_000,
        Date.now() - this.config.monitoringRetention * 86_400_000,
      ),
    ).toISOString();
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
    });
    this.pendingBytes += bytes;
  }

  pendingEvents(listenerId: string): StoredEvent[] {
    return this.pending
      .map(({ entry }) => entry.event)
      .filter((event) => event.record.listenerId === listenerId);
  }

  liveSamples(listenerId: string): RequestPerformanceSample[] {
    const samples = new Map<number, RequestPerformanceSample>();
    for (const event of this.pendingEvents(listenerId)) {
      samples.set(event.record.id, event.sample);
    }
    for (const sample of this.store.unpersistedSamples(listenerId)) {
      samples.set(sample.id, sample);
    }
    return [...samples.values()];
  }

  getRevision(): number {
    return this.revision;
  }

  flush(): boolean {
    try {
      this.flushBatch(this.pending.map(({ entry }) => entry));
      this.pending.length = 0;
      this.pendingBytes = 0;
      return true;
    } catch {
      return false;
    }
  }

  flushBatch(entries: readonly MonitoringPersistenceEntry[]): void {
    let committed = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const insert = this.db.prepare(
          `INSERT INTO monitoring_event_snapshots(id, listener_id, timestamp, event_json)
           VALUES (?, ?, ?, ?)`,
        );
        const health = new Map<string, ProviderHealth>();
        const diagnostic = this.db.prepare(
          `INSERT INTO monitoring_failure_diagnostics(id, listener_id, timestamp, diagnostics_json)
           VALUES (?, ?, ?, ?)`,
        );
        for (const entry of entries) {
          const { event } = entry;
          const { diagnostics, ...stored } = event;
          const persisted = {
            ...stored,
            aggregatesRecorded: this.config.performanceMonitoringEnabled,
          };
          if (diagnostics) {
            diagnostic.run(
              event.record.id,
              event.record.listenerId,
              event.record.timestamp,
              JSON.stringify(
                compactFailureDiagnostics(diagnostics, {
                  maxBytes: this.config.diagnosticMaxBytes,
                }),
              ),
            );
          }
          insert.run(
            event.record.id,
            event.record.listenerId,
            event.record.timestamp,
            JSON.stringify(persisted),
          );
          for (const state of entry.health) {
            health.set(
              JSON.stringify([state.listenerId, state.endpointId]),
              state,
            );
          }
        }
        const upsert = this.db.prepare(
          `INSERT INTO monitoring_health_snapshots(listener_id, endpoint_id, timestamp, health_json)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(listener_id, endpoint_id) DO UPDATE SET
             timestamp = excluded.timestamp, health_json = excluded.health_json`,
        );
        for (const state of health.values()) {
          upsert.run(
            state.listenerId,
            state.endpointId,
            state.timestamp,
            JSON.stringify(state),
          );
        }
        if (this.config.performanceMonitoringEnabled && entries.length) {
          recordPerformanceSamples(
            this.db,
            entries.map((entry) => entry.event.sample),
          );
        }
        const storage = maintainMonitoring(this.db, this.config);
        if (storage.overBudget) {
          this.log.warn(
            {
              bytes: storage.bytes,
              budget: this.config.monitoringStorageBudgetBytes,
            },
            'Monitoring storage exceeds its budget; retention will continue on the next flush',
          );
        }
        this.db.exec('COMMIT');
        committed = true;
        this.storageBytes = storage.bytes;
        this.overBudget = storage.overBudget;
      } catch (error) {
        try {
          this.db.exec('ROLLBACK');
        } catch (rollbackError) {
          throw new MonitoringTransactionUncertainError(
            'Monitoring flush rollback failed',
            rollbackError,
          );
        }
        throw error;
      }
      if (this.config.performanceMonitoringEnabled) {
        this.store.markPersisted(entries.map((entry) => entry.event.record.id));
      }
      this.revision++;
    } catch (error) {
      if (committed) {
        throw new MonitoringTransactionUncertainError(
          'Monitoring flush failed after commit',
          error,
        );
      }
      this.failures++;
      this.log.error(
        { err: error, failures: this.failures, pending: entries.length },
        'Monitoring persistence flush failed',
      );
      throw error;
    }
  }

  clear(): number {
    return this.clearDatabase() + this.store.clear();
  }

  clearDatabase(): number {
    this.db.exec('BEGIN IMMEDIATE');
    let deleted = 0;
    try {
      for (const table of [
        'monitoring_event_snapshots',
        'monitoring_failure_diagnostics',
        'monitoring_health_snapshots',
        'performance_hourly',
        'performance_provider_hourly',
        'performance_daily',
        'performance_provider_daily',
        'performance_eviction_watermark',
      ]) {
        const exists = this.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?",
          )
          .get(table);
        if (exists) {
          deleted += Number(
            this.db.prepare(`DELETE FROM ${table}`).run().changes,
          );
        }
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new MonitoringTransactionUncertainError(
          'Monitoring clear rollback failed',
          rollbackError,
        );
      }
      throw error;
    }
    this.pending.length = 0;
    this.pendingBytes = 0;
    this.revision++;
    this.storageBytes = null;
    this.overBudget = false;
    return deleted;
  }

  metrics(): {
    pending: number;
    pendingBytes: number;
    persistenceDropped: number;
    persistenceFailures: number;
    storageBytes: number | null;
    storageOverBudget: boolean;
  } {
    return {
      pending: this.pending.length,
      pendingBytes: this.pendingBytes,
      persistenceDropped: this.dropped,
      persistenceFailures: this.failures,
      storageBytes: this.storageBytes,
      storageOverBudget: this.overBudget,
    };
  }

  close(): void {
    clearInterval(this.timer);
    if (!this.flush()) {
      this.log.error(
        { pending: this.pending.length, pendingBytes: this.pendingBytes },
        'Pending monitoring data could not be persisted during shutdown',
      );
    }
  }
}
