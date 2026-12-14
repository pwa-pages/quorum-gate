import type { DatabaseSync } from 'node:sqlite';
import type { PerformanceFilter } from '@quorum-gate/shared-types';
import {
  cleanupPerformance,
  ensurePerformanceSchema,
  recordPerformanceSample,
} from './performance-rollup-storage';
import type { PerformanceRetentionDays } from './performance-rollup-storage';
import { evictOldestPerformance } from './performance-rollup-eviction';
import { queryPerformance } from './performance-rollup-query';
import type { Granularity, PersistentPerformanceResult, SampleInput } from './persistent-performance-types';

export type {
  Granularity,
  PersistentPerformanceResult,
  SampleInput,
} from './persistent-performance-types';
export type { PerformanceRetentionDays } from './performance-rollup-storage';

export class PersistentPerformance {
  constructor(private readonly db: DatabaseSync) {
    ensurePerformanceSchema(db);
  }

  recordSample(sample: SampleInput): void {
    recordPerformanceSample(this.db, sample);
  }

  query(
    granularity: Granularity,
    filter: PerformanceFilter = {},
    options: {
      runtime?: Record<string, unknown>;
      droppedMonitoringEvents?: number;
      now?: number;
      retentionDays?: number;
    } = {},
  ): PersistentPerformanceResult {
    return queryPerformance(this.db, granularity, filter, options);
  }

  cleanup(now = Date.now(), batchSize?: number, retention?: PerformanceRetentionDays): { hourly: number; daily: number } {
    return cleanupPerformance(this.db, now, batchSize, retention);
  }

  evictOldest(batchSize?: number): { hourly: number; daily: number } {
    return evictOldestPerformance(this.db, batchSize);
  }
}
