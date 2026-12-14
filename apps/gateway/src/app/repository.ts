import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type {
  RpcListener,
  VerificationRecord,
  VerificationDiagnostics,
  DiagnosticStatus,
  PerformanceFilter,
} from '@quorum-gate/shared-types';

import type { GatewayConfig } from './config';
import {
  insertFailureDiagnostic,
  pruneFailureDiagnostics,
  setupFailureDiagnostics,
} from './failure-diagnostics';
import type { FailureDiagnosticOptions } from './failure-diagnostic-options';
import {
  diagnosticStatus,
  getDiagnostic,
  listDiagnostics,
} from './diagnostic-access';
import { HistoryRetention, pruneExpiredHistory } from './history-retention';
import { migrateLegacyHistoryRow } from './legacy-history-migration';
import { aggregateLegacyHistoryRow } from './legacy-performance-aggregation';
import {
  PersistentPerformance,
  type Granularity,
} from './persistent-performance';
import { clearMonitoringTables } from './clear-monitoring';

export class GatewayRepository {
  private readonly db: DatabaseSync;
  private readonly persistentPerformance?: PersistentPerformance;
  private readonly legacyWatermark: number;
  private readonly monitoringEnabled: boolean;
  private legacyVisitedThrough = 0;
  private retentionPendingProcessed?: number[];
  private retention?: HistoryRetention;
  private retentionConfig?: GatewayConfig;
  private clearing?: Promise<number>;
  private budgetExhausted = false;
  private nextSupplementalCleanup = 0;
  private readonly pendingAggregations = new Set<number>();
  private readonly migrations = [
    `CREATE TABLE listeners (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      config_json TEXT NOT NULL
    );
    CREATE TABLE provider_health (
      endpoint_id TEXT PRIMARY KEY,
      listener_id TEXT NOT NULL,
      last_success_at TEXT,
      last_error TEXT,
      last_latency_ms REAL
    );
    CREATE TABLE verification_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      listener_id TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      success INTEGER NOT NULL,
      agreeing_providers INTEGER NOT NULL,
      total_providers INTEGER NOT NULL,
      duration_ms REAL NOT NULL,
      timed_out_providers INTEGER NOT NULL,
      disagreements INTEGER NOT NULL
    );
    CREATE INDEX verification_history_listener_time
      ON verification_history(listener_id, timestamp DESC);`,
    `UPDATE listeners SET config_json = json_set(
      config_json, '$.endpoints',
      json(COALESCE((SELECT json_group_array(json_remove(value, '$.role'))
        FROM json_each(listeners.config_json, '$.endpoints')), '[]'))
    );
    ALTER TABLE verification_history ADD COLUMN details_json TEXT;`,
    `ALTER TABLE verification_history ADD COLUMN diagnostics_json TEXT;`,
    `ALTER TABLE verification_history ADD COLUMN diagnostics_status TEXT NOT NULL DEFAULT 'missing';
     UPDATE verification_history SET diagnostics_status = 'available' WHERE diagnostics_json IS NOT NULL;`,
    `UPDATE verification_history SET disagreements = (
       SELECT COALESCE(SUM(json_extract(value, '$.count')), 0)
         - COALESCE(json_extract(verification_history.details_json, '$.groups[0].count'), 0)
       FROM json_each(verification_history.details_json, '$.groups')
     ) WHERE details_json IS NOT NULL AND json_type(details_json, '$.groups') = 'array';`,
    `ALTER TABLE verification_history ADD COLUMN outcome TEXT;
     ALTER TABLE verification_history ADD COLUMN batch_id TEXT;
     ALTER TABLE verification_history ADD COLUMN method TEXT;
     ALTER TABLE verification_history ADD COLUMN error_code INTEGER;
     UPDATE verification_history SET outcome = CASE WHEN success = 1 THEN 'success' ELSE 'failed' END;`,
    `CREATE INDEX verification_history_diagnostics_id
      ON verification_history(id DESC) WHERE diagnostics_json IS NOT NULL;
     CREATE INDEX verification_history_listener_id
      ON verification_history(listener_id, id DESC);`,
    `ALTER TABLE verification_history
      ADD COLUMN aggregates_recorded INTEGER NOT NULL DEFAULT 0;`,
  ];

  constructor(
    databasePath: string,
    options: { monitoringEnabled?: boolean } = {},
  ) {
    this.monitoringEnabled = options.monitoringEnabled ?? true;
    if (databasePath !== ':memory:') {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1000;');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY)',
    );
    if (!this.monitoringEnabled) {
      this.initializeConfigurationSchema();
      this.legacyWatermark = 0;
      return;
    }

    const current =
      (
        this.db
          .prepare('SELECT MAX(version) AS version FROM schema_migrations')
          .get() as { version: number | null } | undefined
      )?.version ?? 0;
    for (
      let version = current + 1;
      version <= this.migrations.length;
      version++
    ) {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        this.db.exec(this.migrations[version - 1]);
        this.db
          .prepare('INSERT INTO schema_migrations(version) VALUES (?)')
          .run(version);
        this.db.exec('COMMIT');
      } catch (error) {
        this.db.exec('ROLLBACK');
        throw error;
      }
    }
    setupFailureDiagnostics(this.db);
    this.persistentPerformance = new PersistentPerformance(this.db);
    const newest = this.db
      .prepare('SELECT MAX(id) AS id FROM verification_history')
      .get() as { id: number | null };
    this.legacyWatermark = newest.id ?? 0;
  }

  private initializeConfigurationSchema(): void {
    const current =
      (
        this.db
          .prepare('SELECT MAX(version) AS version FROM schema_migrations')
          .get() as { version: number | null } | undefined
      )?.version ?? 0;
    if (current < 1) {
      this.db.exec(
        `CREATE TABLE IF NOT EXISTS listeners (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          config_json TEXT NOT NULL
        );
        INSERT INTO schema_migrations(version) VALUES (1);`,
      );
    }
    if (current < 2) {
      this.db.exec(
        `UPDATE listeners SET config_json = json_set(
          config_json, '$.endpoints',
          json(COALESCE((SELECT json_group_array(json_remove(value, '$.role'))
            FROM json_each(listeners.config_json, '$.endpoints')), '[]'))
        );
        INSERT INTO schema_migrations(version) VALUES (2);`,
      );
    }
  }

  private assertMonitoringEnabled(): void {
    if (!this.monitoringEnabled) {
      throw new Error('SQLite monitoring storage is disabled');
    }
  }

  monitoringDatabase(): DatabaseSync {
    return this.db;
  }

  private requirePersistentPerformance(): PersistentPerformance {
    this.assertMonitoringEnabled();
    if (!this.persistentPerformance) {
      throw new Error('SQLite performance storage is unavailable');
    }

    return this.persistentPerformance;
  }

  configureRetention(config: GatewayConfig): void {
    this.assertMonitoringEnabled();
    this.retentionConfig = config;
    this.retention = new HistoryRetention(
      this.db,
      {
        retentionDays: config.monitoringRetention,
        maxRecords: config.monitoringMaxRecords,
        storageBudgetBytes: config.monitoringStorageBudgetBytes,
      },
      (id) => {
        const needsLegacyVisit =
          id <= this.legacyWatermark && id > this.legacyVisitedThrough;
        if (
          config.performanceMonitoringEnabled &&
          (needsLegacyVisit || this.pendingAggregations.has(id))
        ) {
          aggregateLegacyHistoryRow(this.db, id, {
            dailyRetentionDays: config.dailyAggregateRetentionDays,
          });
          this.retentionPendingProcessed?.push(id);
        }
        if (needsLegacyVisit) {
          migrateLegacyHistoryRow(this.db, id, {
            diagnosticRetentionDays: config.diagnosticRetentionDays,
            diagnosticMaxBytes: config.diagnosticMaxBytes,
          });
          this.legacyVisitedThrough = id;
        }
      },
    );
  }

  private diagnosticOptions(): FailureDiagnosticOptions {
    if (!this.retentionConfig) {
      return {};
    }

    return {
      retentionDays: this.retentionConfig.diagnosticRetentionDays,
      maxRecords: this.retentionConfig.diagnosticMaxRecords,
      maxBytes: this.retentionConfig.diagnosticMaxBytes,
    };
  }

  listListeners(): RpcListener[] {
    const rows = this.db
      .prepare('SELECT config_json FROM listeners ORDER BY rowid')
      .all() as { config_json: string }[];
    return rows.map((row) => JSON.parse(row.config_json) as RpcListener);
  }

  saveListeners(listeners: RpcListener[]): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('DELETE FROM listeners').run();
      const insert = this.db.prepare(
        'INSERT INTO listeners(id, slug, config_json) VALUES (?, ?, ?)',
      );
      for (const listener of listeners) {
        insert.run(listener.id, listener.slug, JSON.stringify(listener));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  recordVerification(
    record: Omit<VerificationRecord, 'id'>,
    diagnostics?: VerificationDiagnostics,
    aggregateRecorded?: boolean,
  ): void {
    this.assertMonitoringEnabled();
    const alreadyAggregated =
      aggregateRecorded ?? !this.retentionConfig?.performanceMonitoringEnabled;
    const details =
      record.details === null
        ? null
        : { ...record.details, agreedResponse: undefined };
    this.db.exec('SAVEPOINT record_verification');
    try {
      const result = this.db
        .prepare(
          `INSERT INTO verification_history(
          listener_id, timestamp, success, agreeing_providers, total_providers,
          duration_ms, timed_out_providers, disagreements, details_json, diagnostics_json, diagnostics_status,
          outcome, batch_id, method, error_code, aggregates_recorded
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          record.listenerId,
          record.timestamp,
          Number(record.success),
          record.agreeingProviders,
          record.totalProviders,
          record.durationMs,
          record.timedOutProviders,
          record.disagreements,
          details === null ? null : JSON.stringify(details),
          null,
          diagnostics && !record.success ? 'available' : 'disabled',
          record.outcome ?? (record.success ? 'success' : 'failed'),
          record.batchId ?? null,
          record.method ?? null,
          record.errorCode ?? null,
          Number(alreadyAggregated),
        );
      if (diagnostics && !record.success) {
        insertFailureDiagnostic(
          this.db,
          {
            listenerId: record.listenerId,
            verificationId: Number(result.lastInsertRowid),
            timestamp: record.timestamp,
            diagnostics,
          },
          this.diagnosticOptions(),
        );
      }
      this.db.exec('RELEASE record_verification');
      if (!alreadyAggregated) {
        this.pendingAggregations.add(Number(result.lastInsertRowid));
      }
    } catch (error) {
      this.db.exec(
        'ROLLBACK TO record_verification; RELEASE record_verification',
      );
      throw error;
    }
  }

  getDiagnosticsStatus(
    listenerId: string,
    id: number,
  ): DiagnosticStatus | undefined {
    this.assertMonitoringEnabled();
    return diagnosticStatus(this.db, listenerId, id, this.diagnosticOptions());
  }

  pruneDiagnostics(retentionDays: number, maxRecords = 5000): void {
    this.assertMonitoringEnabled();
    pruneFailureDiagnostics(this.db, {
      ...this.diagnosticOptions(),
      retentionDays,
      maxRecords,
    });
  }

  getDiagnostics(
    listenerId: string,
    id: number,
  ): VerificationDiagnostics | null | undefined {
    this.assertMonitoringEnabled();
    return getDiagnostic(this.db, listenerId, id, this.diagnosticOptions());
  }

  listFailureDiagnostics(
    listenerId: string,
    before: number = Number.MAX_SAFE_INTEGER,
  ): Array<{ id: number; timestamp: string }> {
    this.assertMonitoringEnabled();
    return listDiagnostics(
      this.db,
      listenerId,
      before,
      this.retentionConfig?.diagnosticRetentionDays ?? 7,
    );
  }

  getPersistentPerformance(
    granularity: Granularity,
    filter: PerformanceFilter,
    runtime: Record<string, unknown>,
    droppedMonitoringEvents: number,
  ) {
    return this.requirePersistentPerformance().query(granularity, filter, {
      runtime,
      droppedMonitoringEvents,
      retentionDays:
        granularity === 'hourly'
          ? this.retentionConfig?.hourlyAggregateRetentionDays
          : this.retentionConfig?.dailyAggregateRetentionDays,
    });
  }

  maintainMonitoring(): boolean {
    const persistentPerformance = this.requirePersistentPerformance();
    if (!this.retention || !this.retentionConfig) {
      throw new Error('Monitoring retention is not configured');
    }
    const previousLegacyVisitedThrough = this.legacyVisitedThrough;
    this.retentionPendingProcessed = [];
    let history: ReturnType<HistoryRetention['step']>;
    try {
      history = this.retention.step();
      for (const id of this.retentionPendingProcessed) {
        this.pendingAggregations.delete(id);
      }
    } catch (error) {
      this.legacyVisitedThrough = previousLegacyVisitedThrough;
      throw error;
    } finally {
      this.retentionPendingProcessed = undefined;
    }
    const now = Date.now();
    let diagnosticsDeleted = 0;
    let aggregatesDeleted = { hourly: 0, daily: 0 };
    if (now >= this.nextSupplementalCleanup) {
      diagnosticsDeleted = pruneFailureDiagnostics(
        this.db,
        this.diagnosticOptions(),
      );
      aggregatesDeleted = persistentPerformance.cleanup(now, 8, {
        hourlyDays: this.retentionConfig.hourlyAggregateRetentionDays,
        dailyDays: this.retentionConfig.dailyAggregateRetentionDays,
      });
      this.nextSupplementalCleanup =
        diagnosticsDeleted ||
        aggregatesDeleted.hourly ||
        aggregatesDeleted.daily
          ? now
          : now + 1000;
    }
    let budgetDeleted = 0;
    if (history.overBudget) {
      budgetDeleted += Number(
        this.db
          .prepare(
            `DELETE FROM failure_diagnostics WHERE id IN
           (SELECT id FROM failure_diagnostics ORDER BY id LIMIT 8)`,
          )
          .run().changes,
      );
      const evicted = persistentPerformance.evictOldest(8);
      budgetDeleted += evicted.hourly + evicted.daily;
    }
    this.budgetExhausted =
      history.overBudget &&
      history.deleted === 0 &&
      budgetDeleted === 0 &&
      diagnosticsDeleted === 0 &&
      aggregatesDeleted.hourly === 0 &&
      aggregatesDeleted.daily === 0;

    return (
      history.scanned > 0 ||
      diagnosticsDeleted > 0 ||
      aggregatesDeleted.hourly > 0 ||
      aggregatesDeleted.daily > 0 ||
      budgetDeleted > 0
    );
  }

  monitoringStorageBytes(): number {
    this.assertMonitoringEnabled();
    return this.retention?.usedDatabaseBytes() ?? 0;
  }

  isMonitoringBudgetExhausted(): boolean {
    this.assertMonitoringEnabled();
    return this.budgetExhausted;
  }

  clearMonitoring(): Promise<number> {
    this.assertMonitoringEnabled();
    if (!this.clearing) {
      this.pendingAggregations.clear();
      this.clearing = clearMonitoringTables(this.db, [
        'verification_history',
        'failure_diagnostics',
        'performance_hourly',
        'performance_provider_hourly',
        'performance_daily',
        'performance_provider_daily',
        'performance_eviction_watermark',
      ]).finally(() => {
        this.clearing = undefined;
      });
    }
    return this.clearing;
  }

  async waitForMonitoringClear(): Promise<void> {
    this.assertMonitoringEnabled();
    await this.clearing;
  }

  getProviderHealth(listenerId: string): Array<{
    endpointId: string;
    lastSuccessAt: string | null;
    lastError: string | null;
    lastLatencyMs: number | null;
  }> {
    this.assertMonitoringEnabled();
    return this.db
      .prepare(
        `SELECT endpoint_id AS endpointId, last_success_at AS lastSuccessAt,
            last_error AS lastError, last_latency_ms AS lastLatencyMs
           FROM provider_health WHERE listener_id = ?`,
      )
      .all(listenerId) as Array<{
      endpointId: string;
      lastSuccessAt: string | null;
      lastError: string | null;
      lastLatencyMs: number | null;
    }>;
  }

  getHistory(listenerId: string, limit: number): VerificationRecord[] {
    this.assertMonitoringEnabled();
    return this.db
      .prepare(
        `SELECT id, listener_id AS listenerId, timestamp, success,
          agreeing_providers AS agreeingProviders,
          total_providers AS totalProviders, duration_ms AS durationMs,
          timed_out_providers AS timedOutProviders, disagreements,
          details_json AS detailsJson, outcome, batch_id AS batchId, method, error_code AS errorCode
         FROM verification_history WHERE listener_id = ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(listenerId, limit)
      .map((row) => {
        const { detailsJson, ...rest } = row as Omit<
          VerificationRecord,
          'success' | 'details'
        > & {
          success: number;
          detailsJson: string | null;
        };
        return {
          ...rest,
          success: Boolean(rest.success),
          details: detailsJson === null ? null : JSON.parse(detailsJson),
        };
      });
  }

  getHistoryCounts(
    listenerId: string,
    limit: number,
  ): {
    successfulVerifications: number;
    failedVerifications: number;
  } {
    this.assertMonitoringEnabled();
    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(success = 1), 0) AS successfulVerifications,
              COALESCE(SUM(success = 0 AND (outcome IS NULL OR outcome != 'rejected')), 0) AS failedVerifications
       FROM (SELECT success, outcome FROM verification_history
             WHERE listener_id = ? ORDER BY id DESC LIMIT ?)`,
      )
      .get(listenerId, limit) as {
      successfulVerifications: number;
      failedVerifications: number;
    };
    return row;
  }

  async pruneHistory(
    retentionDays: number,
    shouldContinue: () => boolean = () => true,
  ): Promise<number> {
    this.assertMonitoringEnabled();
    return pruneExpiredHistory(this.db, retentionDays, shouldContinue);
  }

  close(): void {
    this.db.close();
  }
}
