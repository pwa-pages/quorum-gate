import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import type { RpcListener } from '@quorum-gate/shared-types';

import { applyForwardMigrations } from './configuration-database';
import {
  monitoringDatabasePath,
  openMonitoringDatabase,
} from './monitoring-database';
import { GatewayRepository } from './repository';

const listener: RpcListener = {
  id: 'preserved',
  slug: 'preserved',
  name: 'Preserved',
  blockchain: 'bsc',
  enabled: true,
  quorum: 1,
  timeoutMs: 2000,
  endpoints: [
    {
      id: 'provider',
      name: 'Provider',
      url: 'https://provider.example/rpc',
      enabled: true,
      authentication: { type: 'bearer', token: 'provider-secret' },
    },
  ],
};

function temporaryDatabasePath(): { directory: string; path: string } {
  const directory = mkdtempSync(join(tmpdir(), 'quorumgate-databases-'));
  return { directory, path: join(directory, 'configuration.sqlite') };
}

function schemaVersion(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return Number(db.prepare('PRAGMA user_version').get()?.user_version);
  } finally {
    db.close();
  }
}

describe('SQLite configuration and monitoring databases', () => {
  it('creates fresh schemas and supports repeated startup', () => {
    const { directory, path } = temporaryDatabasePath();
    try {
      const repository = new GatewayRepository(path);
      repository.saveListeners([listener]);
      repository.close();
      expect(schemaVersion(path)).toBe(1);

      const reopened = new GatewayRepository(path);
      expect(reopened.listListeners()).toEqual([listener]);
      const monitoringPath = monitoringDatabasePath(path);
      const monitoring = openMonitoringDatabase(monitoringPath);
      expect(schemaVersion(monitoringPath)).toBe(2);
      monitoring.close();
      reopened.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('upgrades version 1 monitoring history without discarding data', () => {
    const { directory, path } = temporaryDatabasePath();
    const monitoringPath = monitoringDatabasePath(path);
    const logger = { warn: jest.fn() };
    try {
      const original = openMonitoringDatabase(monitoringPath);
      original.exec(`
        DROP INDEX monitoring_event_snapshots_listener_outcome_id;
        PRAGMA user_version = 1;
        INSERT INTO monitoring_event_snapshots VALUES
          (1, 'listener', '2026-01-01T00:00:00.000Z',
           '{"record":{"success":false}}');
        INSERT INTO monitoring_failure_diagnostics VALUES
          (1, 'listener', '2026-01-01T00:00:00.000Z', '{}');
      `);
      original.close();

      const upgraded = openMonitoringDatabase(monitoringPath, logger);
      expect(upgraded.prepare('PRAGMA user_version').get()?.user_version).toBe(
        2,
      );
      expect(
        upgraded
          .prepare('SELECT event_json FROM monitoring_event_snapshots')
          .get()?.event_json,
      ).toBe('{"record":{"success":false}}');
      expect(
        upgraded
          .prepare(
            'SELECT diagnostics_json FROM monitoring_failure_diagnostics',
          )
          .get()?.diagnostics_json,
      ).toBe('{}');
      expect(
        upgraded
          .prepare(
            "SELECT name FROM sqlite_schema WHERE name = 'monitoring_event_snapshots_listener_outcome_id'",
          )
          .get(),
      ).toBeDefined();
      expect(logger.warn).not.toHaveBeenCalled();
      upgraded.close();
      const reopened = openMonitoringDatabase(monitoringPath, logger);
      reopened.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back a failed monitoring index migration without resetting history', () => {
    const { directory, path } = temporaryDatabasePath();
    const monitoringPath = monitoringDatabasePath(path);
    const logger = { warn: jest.fn() };
    try {
      const original = openMonitoringDatabase(monitoringPath);
      original.exec(`
        DROP INDEX monitoring_event_snapshots_listener_outcome_id;
        PRAGMA user_version = 1;
        CREATE TABLE monitoring_event_snapshots_listener_outcome_id (id INTEGER);
        INSERT INTO monitoring_event_snapshots VALUES
          (1, 'listener', '2026-01-01T00:00:00.000Z', '{}');
      `);
      original.close();

      expect(() => openMonitoringDatabase(monitoringPath, logger)).toThrow();
      expect(logger.warn).not.toHaveBeenCalled();
      const unchanged = new DatabaseSync(monitoringPath, { readOnly: true });
      expect(unchanged.prepare('PRAGMA user_version').get()?.user_version).toBe(
        1,
      );
      expect(
        unchanged
          .prepare('SELECT event_json FROM monitoring_event_snapshots')
          .get()?.event_json,
      ).toBe('{}');
      expect(
        unchanged
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'index' AND name = 'monitoring_event_snapshots_listener_outcome_id'",
          )
          .get(),
      ).toBeUndefined();
      unchanged.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('backs up and adopts beta configuration without changing listener JSON', () => {
    const { directory, path } = temporaryDatabasePath();
    const backupPath = `${path}.pre-schema-v1.bak`;
    const rawConfig = JSON.stringify(listener);
    try {
      const beta = new DatabaseSync(path);
      beta.exec(`
        CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY);
        INSERT INTO schema_migrations VALUES (8);
        CREATE TABLE listeners (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          config_json TEXT NOT NULL
        );
        CREATE TABLE verification_history (id INTEGER PRIMARY KEY, payload TEXT);
        CREATE TABLE provider_health (endpoint_id TEXT PRIMARY KEY);
      `);
      beta
        .prepare('INSERT INTO listeners VALUES (?, ?, ?)')
        .run(listener.id, listener.slug, rawConfig);
      beta
        .prepare('INSERT INTO verification_history VALUES (1, ?)')
        .run('discard');
      beta.close();

      const repository = new GatewayRepository(path);
      expect(repository.listListeners()).toEqual([listener]);
      repository.close();

      const adopted = new DatabaseSync(path, { readOnly: true });
      expect(
        adopted.prepare('SELECT config_json FROM listeners').get()?.config_json,
      ).toBe(rawConfig);
      expect(
        adopted
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
          .all()
          .map((row) => row.name),
      ).toEqual(['listeners']);
      adopted.close();

      const backup = new DatabaseSync(backupPath, { readOnly: true });
      expect(
        backup.prepare('SELECT config_json FROM listeners').get()?.config_json,
      ).toBe(rawConfig);
      expect(
        backup.prepare('SELECT payload FROM verification_history').get()
          ?.payload,
      ).toBe('discard');
      backup.close();
      expect(schemaVersion(path)).toBe(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back and safely retries beta adoption', () => {
    const { directory, path } = temporaryDatabasePath();
    try {
      const beta = new DatabaseSync(path);
      beta.exec(`
        CREATE TABLE listeners (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          config_json TEXT NOT NULL
        );
        CREATE TABLE provider_health (endpoint_id TEXT PRIMARY KEY);
        CREATE VIEW verification_history AS SELECT 1 AS id;
      `);
      beta
        .prepare('INSERT INTO listeners VALUES (?, ?, ?)')
        .run(listener.id, listener.slug, JSON.stringify(listener));
      beta.close();

      expect(() => new GatewayRepository(path)).toThrow();
      const unchanged = new DatabaseSync(path, { readOnly: true });
      expect(
        unchanged
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'provider_health'",
          )
          .get(),
      ).toBeDefined();
      expect(unchanged.prepare('PRAGMA user_version').get()?.user_version).toBe(
        0,
      );
      unchanged.close();

      const repair = new DatabaseSync(path);
      repair.exec('DROP VIEW verification_history');
      repair.close();
      const adopted = new GatewayRepository(path);
      expect(adopted.listListeners()).toEqual([listener]);
      adopted.close();
      expect(schemaVersion(path)).toBe(1);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('uses independent schema versions and resets only incompatible monitoring data', () => {
    const { directory, path } = temporaryDatabasePath();
    const logger = { warn: jest.fn() };
    try {
      const repository = new GatewayRepository(path);
      repository.saveListeners([listener]);
      const monitoringPath = monitoringDatabasePath(path);
      const monitoring = openMonitoringDatabase(monitoringPath);
      monitoring
        .prepare(
          `INSERT INTO monitoring_event_snapshots(id, listener_id, timestamp, event_json)
           VALUES (1, 'preserved', '2026-01-01T00:00:00.000Z', '{}')`,
        )
        .run();
      monitoring.close();
      expect(schemaVersion(path)).toBe(1);
      expect(schemaVersion(monitoringPath)).toBe(2);

      const incompatible = new DatabaseSync(monitoringPath);
      incompatible.exec('PRAGMA user_version = 3');
      incompatible.close();
      const reset = openMonitoringDatabase(monitoringPath, logger);
      expect(
        reset
          .prepare('SELECT count(*) AS count FROM monitoring_event_snapshots')
          .get()?.count,
      ).toBe(0);
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          databasePath: monitoringPath,
          schemaVersion: 3,
        }),
        expect.stringContaining('historical monitoring data will be discarded'),
      );
      reset.close();

      const reopenedMonitoring = openMonitoringDatabase(monitoringPath);
      reopenedMonitoring.close();
      const reopenedRepository = new GatewayRepository(path);
      expect(reopenedRepository.listListeners()).toEqual([listener]);
      reopenedRepository.close();
      expect(schemaVersion(path)).toBe(1);
      expect(schemaVersion(monitoringPath)).toBe(2);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('rolls back a failed forward-only configuration migration', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('PRAGMA user_version = 1; CREATE TABLE listeners (id TEXT)');
    try {
      expect(() =>
        applyForwardMigrations(db, 1, [
          () => db.exec('CREATE TABLE listeners (id TEXT)'),
          () => {
            db.exec('CREATE TABLE partial_upgrade (id INTEGER)');
            throw new Error('injected migration failure');
          },
        ]),
      ).toThrow('injected migration failure');
      expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(1);
      expect(
        db
          .prepare(
            "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'partial_upgrade'",
          )
          .get(),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('refuses newer schema versions and invalid existing configuration', () => {
    const { directory, path } = temporaryDatabasePath();
    try {
      const future = new DatabaseSync(path);
      future.exec('PRAGMA user_version = 2');
      future.close();
      expect(() => new GatewayRepository(path)).toThrow(
        'newer than supported version 1',
      );
      expect(schemaVersion(path)).toBe(2);
      rmSync(path);

      const invalid = new DatabaseSync(path);
      invalid.exec(`
        CREATE TABLE listeners (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          config_json TEXT NOT NULL
        );
        INSERT INTO listeners VALUES ('broken', 'broken', 'not-json');
      `);
      invalid.close();
      expect(() => new GatewayRepository(path)).toThrow(
        'Invalid listener configuration',
      );
      const unchanged = new DatabaseSync(path, { readOnly: true });
      expect(
        unchanged.prepare('SELECT count(*) AS count FROM listeners').get()
          ?.count,
      ).toBe(1);
      expect(unchanged.prepare('PRAGMA user_version').get()?.user_version).toBe(
        0,
      );
      unchanged.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
