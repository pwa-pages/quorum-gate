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
import {
  ensurePerformanceSchema,
  recordPerformanceSamples,
} from './performance-rollup-storage';
import { maintainMonitoring } from './monitoring-retention';
import { compactFailureDiagnostics } from './failure-diagnostic-compaction';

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

export class MonitoringPersistence {
  private readonly pending: PendingEntry[] = [];
  private pendingBytes = 0;
  private dropped = 0;
  private failures = 0;
  private revision = 0;
  private storageBytes: number | null = null;
  private overBudget = false;
  private readonly timer: ReturnType<typeof setInterval>;

  constructor(
    private readonly db: DatabaseSync,
    private readonly store: InMemoryMonitoringStore,
    private readonly config: GatewayConfig,
    private readonly log: Logger,
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS monitoring_event_snapshots (
        id INTEGER PRIMARY KEY,
        listener_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        event_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS monitoring_health_snapshots (
        listener_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        health_json TEXT NOT NULL,
        PRIMARY KEY (listener_id, endpoint_id)
      );
      CREATE TABLE IF NOT EXISTS monitoring_failure_diagnostics (
        id INTEGER PRIMARY KEY,
        listener_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        diagnostics_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS monitoring_failure_diagnostics_listener_id
        ON monitoring_failure_diagnostics(listener_id, id DESC);
      CREATE INDEX IF NOT EXISTS monitoring_failure_diagnostics_timestamp
        ON monitoring_failure_diagnostics(timestamp);
      CREATE INDEX IF NOT EXISTS monitoring_event_snapshots_timestamp
        ON monitoring_event_snapshots(timestamp);
      CREATE INDEX IF NOT EXISTS monitoring_event_snapshots_listener_id
        ON monitoring_event_snapshots(listener_id, id DESC);
      CREATE INDEX IF NOT EXISTS monitoring_event_snapshots_listener_time
        ON monitoring_event_snapshots(listener_id, timestamp, id);
      CREATE INDEX IF NOT EXISTS monitoring_event_snapshots_diagnostics_id
        ON monitoring_event_snapshots(id DESC)
        WHERE json_type(event_json, '$.diagnostics') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS monitoring_event_snapshots_diagnostics_time
        ON monitoring_event_snapshots(timestamp)
        WHERE json_type(event_json, '$.diagnostics') IS NOT NULL;
    `);
    ensurePerformanceSchema(db);
    this.restore();
    store.setPersistenceSink((entry) => this.enqueue(entry));
    this.timer = setInterval(() => this.flush(), FLUSH_INTERVAL_MS);
    this.timer.unref();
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
    this.store.setNextId((newest.id ?? 0) + 1);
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
    }
    const health = this.db
      .prepare(
        `SELECT health_json AS json FROM monitoring_health_snapshots
         ORDER BY timestamp DESC, rowid DESC LIMIT ?`,
      )
      .all(MONITORING_LIMITS.providerHealth) as Array<{ json: string }>;
    for (const row of health.reverse()) {
      this.store.restoreHealth(JSON.parse(row.json) as ProviderHealth);
    }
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
        for (const item of this.pending) {
          const { event } = item.entry;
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
          for (const state of item.entry.health) {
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
        if (this.config.performanceMonitoringEnabled && this.pending.length) {
          recordPerformanceSamples(
            this.db,
            this.pending.map(({ entry }) => entry.event.sample),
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
        this.storageBytes = storage.bytes;
        this.overBudget = storage.overBudget;
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
      if (this.config.performanceMonitoringEnabled) {
        this.store.markPersisted(
          this.pending.map(({ entry }) => entry.event.record.id),
        );
      }
      this.pending.length = 0;
      this.pendingBytes = 0;
      this.revision++;
      return true;
    } catch (error) {
      this.failures++;
      this.log.error(
        { err: error, failures: this.failures, pending: this.pending.length },
        'Monitoring persistence flush failed',
      );
      return false;
    }
  }

  clear(): number {
    this.db.exec('BEGIN IMMEDIATE');
    let deleted = 0;
    try {
      for (const table of [
        'monitoring_event_snapshots',
        'monitoring_failure_diagnostics',
        'monitoring_health_snapshots',
        'verification_history',
        'provider_health',
        'failure_diagnostics',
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
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.pending.length = 0;
    this.pendingBytes = 0;
    this.revision++;
    this.storageBytes = null;
    this.overBudget = false;
    return deleted + this.store.clear();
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
