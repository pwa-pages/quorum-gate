import type { DatabaseSync } from 'node:sqlite';

export function ensurePerformanceSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS performance_eviction_watermark (
      granularity TEXT PRIMARY KEY,
      bucket_start TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS performance_hourly (
      id INTEGER PRIMARY KEY,
      bucket_start TEXT NOT NULL,
      listener_id TEXT NOT NULL,
      blockchain TEXT NOT NULL,
      method TEXT NOT NULL,
      consensus_strategy TEXT NOT NULL,
      quorum INTEGER NOT NULL,
      configuration_revision TEXT NOT NULL,
      outcome TEXT NOT NULL,
      requests INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      UNIQUE(bucket_start, listener_id, blockchain, method, consensus_strategy, quorum,
        configuration_revision, outcome)
    );
    CREATE INDEX IF NOT EXISTS performance_hourly_bucket
      ON performance_hourly(bucket_start);
    CREATE INDEX IF NOT EXISTS performance_hourly_filter
      ON performance_hourly(listener_id, method, consensus_strategy, quorum,
        configuration_revision, outcome, bucket_start);
    CREATE TABLE IF NOT EXISTS performance_daily (
      id INTEGER PRIMARY KEY,
      bucket_start TEXT NOT NULL,
      listener_id TEXT NOT NULL,
      blockchain TEXT NOT NULL,
      method TEXT NOT NULL,
      consensus_strategy TEXT NOT NULL,
      quorum INTEGER NOT NULL,
      configuration_revision TEXT NOT NULL,
      outcome TEXT NOT NULL,
      requests INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      UNIQUE(bucket_start, listener_id, blockchain, method, consensus_strategy, quorum,
        configuration_revision, outcome)
    );
    CREATE INDEX IF NOT EXISTS performance_daily_bucket
      ON performance_daily(bucket_start);
    CREATE INDEX IF NOT EXISTS performance_daily_filter
      ON performance_daily(listener_id, method, consensus_strategy, quorum,
        configuration_revision, outcome, bucket_start);
    CREATE TABLE IF NOT EXISTS performance_provider_hourly (
      id INTEGER PRIMARY KEY,
      bucket_start TEXT NOT NULL,
      listener_id TEXT NOT NULL,
      blockchain TEXT NOT NULL,
      method TEXT NOT NULL,
      consensus_strategy TEXT NOT NULL,
      quorum INTEGER NOT NULL,
      configuration_revision TEXT NOT NULL,
      outcome TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      endpoint_name TEXT,
      requests INTEGER NOT NULL,
      completed INTEGER NOT NULL,
      successes INTEGER NOT NULL,
      timeouts INTEGER NOT NULL,
      cancellations INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      UNIQUE(bucket_start, listener_id, blockchain, method, consensus_strategy, quorum,
        configuration_revision, outcome, endpoint_id)
    );
    CREATE INDEX IF NOT EXISTS performance_provider_hourly_bucket
      ON performance_provider_hourly(bucket_start);
    CREATE INDEX IF NOT EXISTS performance_provider_hourly_filter
      ON performance_provider_hourly(listener_id, endpoint_id, bucket_start);
    CREATE TABLE IF NOT EXISTS performance_provider_daily (
      id INTEGER PRIMARY KEY,
      bucket_start TEXT NOT NULL,
      listener_id TEXT NOT NULL,
      blockchain TEXT NOT NULL,
      method TEXT NOT NULL,
      consensus_strategy TEXT NOT NULL,
      quorum INTEGER NOT NULL,
      configuration_revision TEXT NOT NULL,
      outcome TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      endpoint_name TEXT,
      requests INTEGER NOT NULL,
      completed INTEGER NOT NULL,
      successes INTEGER NOT NULL,
      timeouts INTEGER NOT NULL,
      cancellations INTEGER NOT NULL,
      metrics_json TEXT NOT NULL,
      UNIQUE(bucket_start, listener_id, blockchain, method, consensus_strategy, quorum,
        configuration_revision, outcome, endpoint_id)
    );
    CREATE INDEX IF NOT EXISTS performance_provider_daily_bucket
      ON performance_provider_daily(bucket_start);
    CREATE INDEX IF NOT EXISTS performance_provider_daily_filter
      ON performance_provider_daily(listener_id, endpoint_id, bucket_start);
  `);
}
