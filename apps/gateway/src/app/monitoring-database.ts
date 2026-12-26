import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { ensurePerformanceSchema } from './performance-rollup-schema';

const MONITORING_SCHEMA_VERSION = 2;
export const HISTORY_OUTCOME_SQL = `COALESCE(json_extract(event_json, '$.record.outcome'),
  CASE WHEN json_extract(event_json, '$.record.success') = 1 THEN 'success' ELSE 'failed' END)`;
const HISTORY_OUTCOME_INDEX = 'monitoring_event_snapshots_listener_outcome_id';
const MONITORING_TABLES = [
  'monitoring_event_snapshots',
  'monitoring_health_snapshots',
  'monitoring_failure_diagnostics',
  'performance_eviction_watermark',
  'performance_hourly',
  'performance_daily',
  'performance_provider_hourly',
  'performance_provider_daily',
] as const;

const MONITORING_COLUMNS: Record<(typeof MONITORING_TABLES)[number], string[]> = {
  monitoring_event_snapshots: ['id', 'listener_id', 'timestamp', 'event_json'],
  monitoring_health_snapshots: [
    'listener_id',
    'endpoint_id',
    'timestamp',
    'health_json',
  ],
  monitoring_failure_diagnostics: [
    'id',
    'listener_id',
    'timestamp',
    'diagnostics_json',
  ],
  performance_eviction_watermark: ['granularity', 'bucket_start'],
  performance_hourly: [
    'id',
    'bucket_start',
    'listener_id',
    'blockchain',
    'method',
    'consensus_strategy',
    'quorum',
    'configuration_revision',
    'outcome',
    'requests',
    'metrics_json',
  ],
  performance_daily: [
    'id',
    'bucket_start',
    'listener_id',
    'blockchain',
    'method',
    'consensus_strategy',
    'quorum',
    'configuration_revision',
    'outcome',
    'requests',
    'metrics_json',
  ],
  performance_provider_hourly: [
    'id',
    'bucket_start',
    'listener_id',
    'blockchain',
    'method',
    'consensus_strategy',
    'quorum',
    'configuration_revision',
    'outcome',
    'endpoint_id',
    'endpoint_name',
    'requests',
    'completed',
    'successes',
    'timeouts',
    'cancellations',
    'metrics_json',
  ],
  performance_provider_daily: [
    'id',
    'bucket_start',
    'listener_id',
    'blockchain',
    'method',
    'consensus_strategy',
    'quorum',
    'configuration_revision',
    'outcome',
    'endpoint_id',
    'endpoint_name',
    'requests',
    'completed',
    'successes',
    'timeouts',
    'cancellations',
    'metrics_json',
  ],
};

const MONITORING_INDEXES = [
  'monitoring_failure_diagnostics_listener_id',
  'monitoring_failure_diagnostics_timestamp',
  'monitoring_event_snapshots_timestamp',
  'monitoring_event_snapshots_listener_id',
  HISTORY_OUTCOME_INDEX,
  'monitoring_event_snapshots_listener_time',
  'monitoring_event_snapshots_diagnostics_id',
  'monitoring_event_snapshots_diagnostics_time',
  'performance_hourly_bucket',
  'performance_hourly_filter',
  'performance_daily_bucket',
  'performance_daily_filter',
  'performance_provider_hourly_bucket',
  'performance_provider_hourly_filter',
  'performance_provider_daily_bucket',
  'performance_provider_daily_filter',
] as const;

export interface MonitoringDatabaseLogger {
  warn(fields: object, message: string): void;
}

export class IncompatibleMonitoringSchemaError extends Error {}

export function monitoringDatabasePath(
  configurationDatabasePath: string,
): string {
  return configurationDatabasePath === ':memory:'
    ? ':memory:'
    : `${configurationDatabasePath}.monitoring.sqlite`;
}

export function openMonitoringDatabase(
  databasePath: string,
  logger?: MonitoringDatabaseLogger,
): DatabaseSync {
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true });
  }
  const existed = databasePath !== ':memory:' && existsSync(databasePath);
  let db = openDatabase(databasePath);
  try {
    initializeMonitoringSchema(db);
    return db;
  } catch (error) {
    const incompatibleVersion =
      error instanceof IncompatibleMonitoringSchemaError
        ? readUserVersion(db)
        : undefined;
    db.close();
    if (
      !(error instanceof IncompatibleMonitoringSchemaError) ||
      !existed ||
      databasePath === ':memory:'
    ) {
      throw error;
    }

    logger?.warn(
      { databasePath, schemaVersion: incompatibleVersion },
      'Resetting incompatible monitoring database; historical monitoring data will be discarded',
    );
    removeDatabaseFiles(databasePath);
    db = openDatabase(databasePath);
    try {
      initializeMonitoringSchema(db);
      return db;
    } catch (resetError) {
      db.close();
      throw resetError;
    }
  }
}

export function initializeMonitoringSchema(db: DatabaseSync): void {
  db.exec('PRAGMA busy_timeout = 1000');
  const version = readUserVersion(db);
  if (version === MONITORING_SCHEMA_VERSION) {
    validateMonitoringSchema(db);
    return;
  }
  if (version === 1) {
    validateMonitoringSchema(db, false);
    db.exec('BEGIN IMMEDIATE');
    try {
      createHistoryOutcomeIndex(db);
      db.exec(`PRAGMA user_version = ${MONITORING_SCHEMA_VERSION}`);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    validateMonitoringSchema(db);
    return;
  }
  if (version !== 0 || hasUserTables(db)) {
    throw new IncompatibleMonitoringSchemaError(
      `Monitoring database schema version ${version} is incompatible with version ${MONITORING_SCHEMA_VERSION}`,
    );
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(`
      CREATE TABLE monitoring_event_snapshots (
        id INTEGER PRIMARY KEY,
        listener_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        event_json TEXT NOT NULL
      );
      CREATE TABLE monitoring_health_snapshots (
        listener_id TEXT NOT NULL,
        endpoint_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        health_json TEXT NOT NULL,
        PRIMARY KEY (listener_id, endpoint_id)
      );
      CREATE TABLE monitoring_failure_diagnostics (
        id INTEGER PRIMARY KEY,
        listener_id TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        diagnostics_json TEXT NOT NULL
      );
      CREATE INDEX monitoring_failure_diagnostics_listener_id
        ON monitoring_failure_diagnostics(listener_id, id DESC);
      CREATE INDEX monitoring_failure_diagnostics_timestamp
        ON monitoring_failure_diagnostics(timestamp);
      CREATE INDEX monitoring_event_snapshots_timestamp
        ON monitoring_event_snapshots(timestamp);
      CREATE INDEX monitoring_event_snapshots_listener_id
        ON monitoring_event_snapshots(listener_id, id DESC);
      CREATE INDEX monitoring_event_snapshots_listener_time
        ON monitoring_event_snapshots(listener_id, timestamp, id);
      CREATE INDEX monitoring_event_snapshots_diagnostics_id
        ON monitoring_event_snapshots(id DESC)
        WHERE json_type(event_json, '$.diagnostics') IS NOT NULL;
      CREATE INDEX monitoring_event_snapshots_diagnostics_time
        ON monitoring_event_snapshots(timestamp)
        WHERE json_type(event_json, '$.diagnostics') IS NOT NULL;
    `);
    ensurePerformanceSchema(db);
    createHistoryOutcomeIndex(db);
    db.exec(`PRAGMA user_version = ${MONITORING_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  validateMonitoringSchema(db);
}

function openDatabase(databasePath: string): DatabaseSync {
  const db = new DatabaseSync(databasePath);
  db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 1000');
  return db;
}

function createHistoryOutcomeIndex(db: DatabaseSync): void {
  db.exec(`CREATE INDEX ${HISTORY_OUTCOME_INDEX}
    ON monitoring_event_snapshots(listener_id, ${HISTORY_OUTCOME_SQL}, id DESC)`);
}

function validateMonitoringSchema(
  db: DatabaseSync,
  requireHistoryOutcomeIndex = true,
): void {
  const objects = db
    .prepare(`SELECT name FROM sqlite_schema WHERE type IN ('table', 'index')`)
    .all() as Array<{ name: string }>;
  const names = new Set(objects.map(({ name }) => name));
  const missing = [...MONITORING_TABLES, ...MONITORING_INDEXES].filter(
    (name) =>
      (requireHistoryOutcomeIndex || name !== HISTORY_OUTCOME_INDEX) &&
      !names.has(name),
  );
  const invalidTables = MONITORING_TABLES.filter((table) => {
    const columns = db
      .prepare(`PRAGMA table_info('${table}')`)
      .all() as Array<{ name: string }>;
    const expected = MONITORING_COLUMNS[table];
    return (
      columns.length !== expected.length ||
      expected.some((column, index) => columns[index]?.name !== column)
    );
  });
  if (missing.length || invalidTables.length) {
    throw new IncompatibleMonitoringSchemaError(
      `Monitoring database schema is incompatible (missing objects: ${missing.join(', ')}; invalid tables: ${invalidTables.join(', ')})`,
    );
  }
}

function hasUserTables(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
      )
      .get(),
  );
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as
    { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

function removeDatabaseFiles(databasePath: string): void {
  for (const path of [
    databasePath,
    `${databasePath}-wal`,
    `${databasePath}-shm`,
  ]) {
    if (existsSync(path)) {
      unlinkSync(path);
    }
  }
}
