import type { DatabaseSync } from 'node:sqlite';

import type {
  PerformanceFilter,
  RequestPerformanceSample,
  VerificationHistoryFilter,
  VerificationRecord,
} from '@quorum-gate/shared-types';

import type { GatewayConfig } from './config';
import type { MonitoringPersistence } from './monitoring-persistence';
import type { InMemoryMonitoringStore, StoredEvent } from './monitoring-store';
import {
  queryPerformance,
  type PerformanceRowsCache,
} from './performance-rollup-query';
import { aggregatePerformance } from './performance';
import { BadRequestError } from './errors';

export function matchesHistoryFilter(
  record: VerificationRecord,
  filter: VerificationHistoryFilter,
): boolean {
  return (
    (!filter.outcome ||
      (record.outcome ?? (record.success ? 'success' : 'failed')) ===
        filter.outcome) &&
    (!filter.method || record.method === filter.method) &&
    (!filter.since || record.timestamp >= filter.since) &&
    (!filter.until || record.timestamp <= filter.until)
  );
}

export interface MonitoringQueryCache {
  rows: PerformanceRowsCache;
  revision: number;
}

export class MonitoringQueries {
  constructor(
    private readonly db: DatabaseSync,
    private readonly store: InMemoryMonitoringStore,
    private readonly persistence: Pick<
      MonitoringPersistence,
      'pendingEvents' | 'liveSamples' | 'getRevision'
    >,
    private readonly config: GatewayConfig,
    private readonly cache: MonitoringQueryCache = {
      rows: new Map(),
      revision: -1,
    },
  ) {}

  history(
    listenerId: string,
    limit: number,
    before = Number.MAX_SAFE_INTEGER,
    filter: VerificationHistoryFilter = {},
  ): VerificationRecord[] {
    const records = new Map<number, VerificationRecord>();
    for (const record of this.store.history(listenerId)) {
      if (record.id < before && matchesHistoryFilter(record, filter)) {
        records.set(record.id, record);
      }
    }
    for (const event of this.persistence.pendingEvents(listenerId)) {
      if (
        event.record.id < before &&
        matchesHistoryFilter(event.record, filter)
      ) {
        records.set(event.record.id, event.record);
      }
    }
    const rows = this.db
      .prepare(
        `SELECT event_json AS json FROM monitoring_event_snapshots
         WHERE listener_id = ? AND id < ?
           AND (? IS NULL OR COALESCE(json_extract(event_json, '$.record.outcome'),
             CASE WHEN json_extract(event_json, '$.record.success') = 1 THEN 'success' ELSE 'failed' END) = ?)
           AND (? IS NULL OR json_extract(event_json, '$.record.method') = ?)
           AND (? IS NULL OR timestamp >= ?)
           AND (? IS NULL OR timestamp <= ?)
         ORDER BY id DESC LIMIT ?`,
      )
      .all(
        listenerId,
        before,
        filter.outcome ?? null,
        filter.outcome ?? null,
        filter.method ?? null,
        filter.method ?? null,
        filter.since ?? null,
        filter.since ?? null,
        filter.until ?? null,
        filter.until ?? null,
        limit,
      ) as Array<{ json: string }>;
    for (const row of rows) {
      const { record } = JSON.parse(row.json) as StoredEvent;
      if (!records.has(record.id)) {
        records.set(record.id, record);
      }
    }
    return [...records.values()].sort((a, b) => b.id - a.id).slice(0, limit);
  }

  recentPerformance(
    listenerId: string,
    filter: PerformanceFilter,
    runtime: Record<string, unknown>,
  ) {
    if (filter.since === undefined) {
      return this.store.performance(listenerId, filter, 'recent', runtime);
    }

    const memorySamples = this.store.performance(listenerId).samples;
    if (
      memorySamples.length > 0 &&
      Date.parse(memorySamples[0].timestamp) < filter.since
    ) {
      return this.store.performance(listenerId, filter, 'recent', runtime);
    }
    const rows = this.db
      .prepare(
        `SELECT event_json AS json FROM monitoring_event_snapshots
       WHERE listener_id = ? AND timestamp >= ? ORDER BY id DESC LIMIT 10001`,
      )
      .all(listenerId, new Date(filter.since).toISOString()) as Array<{
      json: string;
    }>;
    if (rows.length > 10_000) {
      throw new BadRequestError(
        'Recent performance query exceeds the result limit; narrow the time range',
      );
    }
    const samples = new Map<number, RequestPerformanceSample>();
    for (const row of rows) {
      const event = JSON.parse(row.json) as StoredEvent;
      samples.set(event.sample.id, event.sample);
    }
    for (const event of this.persistence.pendingEvents(listenerId)) {
      samples.set(event.sample.id, event.sample);
    }
    for (const sample of memorySamples) {
      samples.set(sample.id, sample);
    }
    return aggregatePerformance(
      [...samples.values()].sort((a, b) => a.id - b.id),
      { ...filter, listenerId },
      runtime,
      this.store.metrics().dropped,
    );
  }

  diagnostics(listenerId: string, id: number) {
    let memoryResult:
      ReturnType<InMemoryMonitoringStore['diagnostics']> | undefined;
    if (this.store.hasRecord(listenerId, id)) {
      memoryResult = this.store.diagnostics(listenerId, id);
      if (memoryResult.status !== 'missing') {
        return memoryResult;
      }
    }
    const pending = this.persistence
      .pendingEvents(listenerId)
      .find((event) => event.record.id === id);
    const storedDiagnostic = pending
      ? undefined
      : (this.db
          .prepare(
            'SELECT diagnostics_json AS json FROM monitoring_failure_diagnostics WHERE listener_id = ? AND id = ?',
          )
          .get(listenerId, id) as { json: string } | undefined);
    if (storedDiagnostic) {
      return {
        status: 'available' as const,
        diagnostics: JSON.parse(
          storedDiagnostic.json,
        ) as import('@quorum-gate/shared-types').VerificationDiagnostics,
      };
    }
    const row = pending
      ? undefined
      : (this.db
          .prepare(
            'SELECT event_json AS json FROM monitoring_event_snapshots WHERE listener_id = ? AND id = ?',
          )
          .get(listenerId, id) as { json: string } | undefined);
    const event =
      pending ?? (row ? (JSON.parse(row.json) as StoredEvent) : undefined);
    if (!event) {
      return memoryResult;
    }
    if (!event.diagnosticsEnabled) {
      return { status: 'disabled' as const, diagnostics: null };
    }
    return {
      status: event.diagnostics ? ('available' as const) : ('missing' as const),
      diagnostics: event.diagnostics ?? null,
    };
  }

  listDiagnostics(
    listenerId: string,
    before: number,
  ): Array<{ id: number; timestamp: string }> {
    const records = new Map<number, string>();
    const rows = this.db
      .prepare(
        `SELECT id, timestamp FROM (
         SELECT id, timestamp FROM monitoring_failure_diagnostics WHERE listener_id = ? AND id < ?
         UNION
         SELECT id, timestamp FROM monitoring_event_snapshots
         WHERE listener_id = ? AND id < ? AND json_type(event_json, '$.diagnostics') IS NOT NULL
       ) ORDER BY id DESC LIMIT 100`,
      )
      .all(listenerId, before, listenerId, before) as Array<{
      id: number;
      timestamp: string;
    }>;
    for (const row of rows) {
      records.set(row.id, row.timestamp);
    }
    for (const event of this.persistence.pendingEvents(listenerId)) {
      if (event.record.id < before && event.diagnostics) {
        records.set(event.record.id, event.record.timestamp);
      }
    }
    for (const item of this.store.listFailureDiagnostics(listenerId, before)) {
      records.set(item.recordId, item.timestamp);
    }
    return [...records]
      .sort(([a], [b]) => b - a)
      .slice(0, 100)
      .map(([id, timestamp]) => ({ id, timestamp }));
  }

  performance(
    listenerId: string,
    filter: PerformanceFilter,
    granularity: 'hourly' | 'daily',
    runtime: Record<string, unknown>,
  ) {
    const revision = this.persistence.getRevision();
    if (revision !== this.cache.revision) {
      this.cache.rows.clear();
      this.cache.revision = revision;
    }
    return queryPerformance(
      this.db,
      granularity,
      { ...filter, listenerId },
      {
        runtime,
        droppedMonitoringEvents: this.store.metrics().dropped,
        retentionDays:
          granularity === 'hourly'
            ? this.config.hourlyAggregateRetentionDays
            : this.config.dailyAggregateRetentionDays,
        liveSamples: this.persistence.liveSamples(listenerId),
        cache: this.cache.rows,
        includePartialBucket: true,
      },
    );
  }
}
