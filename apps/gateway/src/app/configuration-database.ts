import { existsSync, linkSync, mkdirSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const CONFIGURATION_SCHEMA_VERSION = 1;
const CONFIGURATION_MIGRATIONS: readonly ((db: DatabaseSync) => void)[] = [
  (db) =>
    db.exec(`CREATE TABLE listeners (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      config_json TEXT NOT NULL
    )`),
];

const OBSOLETE_TABLES = [
  'provider_health',
  'verification_history',
  'failure_diagnostics',
  'performance_eviction_watermark',
  'performance_hourly',
  'performance_daily',
  'performance_provider_hourly',
  'performance_provider_daily',
  'monitoring_event_snapshots',
  'monitoring_failure_diagnostics',
  'monitoring_health_snapshots',
] as const;

interface ConfigurationRow {
  id: string;
  slug: string;
  config_json: string;
}

export function openConfigurationDatabase(databasePath: string): DatabaseSync {
  const existed = databasePath !== ':memory:' && existsSync(databasePath);
  if (databasePath !== ':memory:') {
    mkdirSync(dirname(databasePath), { recursive: true });
  }

  const db = new DatabaseSync(databasePath);
  try {
    db.exec('PRAGMA busy_timeout = 1000');
    const version = readUserVersion(db);
    if (version > CONFIGURATION_SCHEMA_VERSION) {
      throw new Error(
        `Configuration database schema version ${version} is newer than supported version ${CONFIGURATION_SCHEMA_VERSION}`,
      );
    }

    if (version === CONFIGURATION_SCHEMA_VERSION) {
      validateConfigurationSchema(db);
      db.exec('PRAGMA journal_mode = WAL');
      return db;
    }

    if (hasUserObjects(db)) {
      validateConfigurationTable(db);
      if (existed && databasePath !== ':memory:') {
        createConfigurationBackup(db, databasePath);
      }
      adoptBetaConfiguration(db);
      validateConfigurationSchema(db);
      db.exec('PRAGMA journal_mode = WAL');
      return db;
    }

    if (existed && databasePath !== ':memory:') {
      throw new Error(
        'Existing configuration database is empty or has no supported listener configuration; refusing to initialize it',
      );
    }

    applyForwardMigrations(db, version);
    validateConfigurationSchema(db);
    db.exec('PRAGMA journal_mode = WAL');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function applyForwardMigrations(
  db: DatabaseSync,
  currentVersion: number,
  migrations: readonly ((
    db: DatabaseSync,
  ) => void)[] = CONFIGURATION_MIGRATIONS,
): void {
  if (currentVersion > migrations.length) {
    throw new Error(
      `Configuration database schema version ${currentVersion} is newer than supported version ${migrations.length}`,
    );
  }

  for (
    let version = currentVersion + 1;
    version <= migrations.length;
    version++
  ) {
    db.exec('BEGIN IMMEDIATE');
    try {
      migrations[version - 1](db);
      db.exec(`PRAGMA user_version = ${version}; COMMIT`);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

function adoptBetaConfiguration(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    validateConfigurationTable(db);
    for (const table of OBSOLETE_TABLES) {
      db.exec(`DROP TABLE IF EXISTS "${table}"`);
    }
    db.exec('DROP TABLE IF EXISTS schema_migrations');
    db.exec(`PRAGMA user_version = ${CONFIGURATION_SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function createConfigurationBackup(
  db: DatabaseSync,
  databasePath: string,
): void {
  const backupPath = `${databasePath}.pre-schema-v1.bak`;
  if (existsSync(backupPath)) {
    validateConfigurationBackup(backupPath, db);
    return;
  }

  const temporaryPath = join(
    dirname(databasePath),
    `.${databasePath.split(/[\\/]/).pop()}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    db.prepare('VACUUM INTO ?').run(temporaryPath);
    try {
      linkSync(temporaryPath, backupPath);
    } catch (error) {
      if (!existsSync(backupPath)) {
        throw error;
      }
      validateConfigurationBackup(backupPath, db);
    }
  } finally {
    if (existsSync(temporaryPath)) {
      unlinkSync(temporaryPath);
    }
  }
}

function validateConfigurationBackup(
  backupPath: string,
  source: DatabaseSync,
): void {
  const backup = new DatabaseSync(backupPath, { readOnly: true });
  try {
    const result = backup.prepare('PRAGMA quick_check').get() as
      { quick_check: string } | undefined;
    if (result?.quick_check !== 'ok') {
      throw new Error(
        `Configuration backup "${backupPath}" failed SQLite quick_check`,
      );
    }
    validateConfigurationTable(backup);
    const sourceRows = readConfigurationRows(source);
    const backupRows = readConfigurationRows(backup);
    if (JSON.stringify(backupRows) !== JSON.stringify(sourceRows)) {
      throw new Error(
        `Configuration backup "${backupPath}" does not match the current listener configuration`,
      );
    }
  } finally {
    backup.close();
  }
}

function validateConfigurationSchema(db: DatabaseSync): void {
  const version = readUserVersion(db);
  if (version !== CONFIGURATION_SCHEMA_VERSION) {
    throw new Error(
      `Unsupported configuration database schema version ${version}`,
    );
  }
  validateConfigurationTable(db);
}

function validateConfigurationTable(db: DatabaseSync): void {
  const columns = db.prepare('PRAGMA table_info(listeners)').all() as Array<{
    name: string;
    type: string;
    notnull: number;
    pk: number;
  }>;
  const expected = [
    { name: 'id', type: 'TEXT', pk: 1 },
    { name: 'slug', type: 'TEXT', notnull: 1 },
    { name: 'config_json', type: 'TEXT', notnull: 1 },
  ];
  if (
    columns.length !== expected.length ||
    expected.some((column, index) => {
      const actual = columns[index];
      return (
        actual?.name !== column.name ||
        actual.type.toUpperCase() !== column.type ||
        ('pk' in column && actual.pk !== column.pk) ||
        ('notnull' in column && actual.notnull !== column.notnull)
      );
    })
  ) {
    throw new Error(
      'Configuration database has an unsupported listeners table; refusing to alter it',
    );
  }

  const uniqueSlugs = db
    .prepare('PRAGMA index_list(listeners)')
    .all() as Array<{ name: string; unique: number }>;
  const hasUniqueSlug = uniqueSlugs.some((index) => {
    if (!index.unique) {
      return false;
    }
    const columns = db
      .prepare(`PRAGMA index_info("${index.name.replace(/"/g, '""')}")`)
      .all() as Array<{ name: string }>;
    return columns.length === 1 && columns[0]?.name === 'slug';
  });
  if (!hasUniqueSlug) {
    throw new Error(
      'Configuration database listeners.slug is not uniquely constrained',
    );
  }

  for (const row of readConfigurationRows(db)) {
    let config: unknown;
    try {
      config = JSON.parse(row.config_json);
    } catch (error) {
      throw new Error(
        `Invalid listener configuration for "${row.id}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (
      config === null ||
      typeof config !== 'object' ||
      Array.isArray(config) ||
      Reflect.get(config, 'id') !== row.id ||
      Reflect.get(config, 'slug') !== row.slug ||
      !Array.isArray(Reflect.get(config, 'endpoints'))
    ) {
      throw new Error(
        `Invalid listener configuration row "${row.id}"; refusing to alter it`,
      );
    }
  }
}

function readConfigurationRows(db: DatabaseSync): ConfigurationRow[] {
  const rows = db
    .prepare('SELECT id, slug, config_json FROM listeners ORDER BY rowid')
    .all();
  return rows.map((value) => ({
    id: requireString(value.id, 'listener id'),
    slug: requireString(value.slug, 'listener slug'),
    config_json: requireString(value.config_json, 'listener configuration'),
  }));
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${label} in configuration database`);
  }
  return value;
}

function hasUserObjects(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type IN ('table', 'view', 'trigger') AND name NOT LIKE 'sqlite_%' LIMIT 1",
      )
      .get(),
  );
}

function readUserVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as
    { user_version: number } | undefined;
  return row?.user_version ?? 0;
}
