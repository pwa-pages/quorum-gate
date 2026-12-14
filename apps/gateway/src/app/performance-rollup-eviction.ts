import type { DatabaseSync } from 'node:sqlite';

import type { Granularity } from './persistent-performance-types';

export function evictOldestPerformance(
  db: DatabaseSync,
  batchSize = 100,
): { hourly: number; daily: number } {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new RangeError('Performance eviction batch size must be between 1 and 1000');
  }
  db.exec('SAVEPOINT performance_budget_eviction');
  try {
    const hourly = evictGranularity(db, 'hourly', batchSize);
    const daily = evictGranularity(db, 'daily', batchSize);
    db.exec('RELEASE performance_budget_eviction');

    return { hourly, daily };
  } catch (error) {
    db.exec('ROLLBACK TO performance_budget_eviction; RELEASE performance_budget_eviction');
    throw error;
  }
}

function evictGranularity(db: DatabaseSync, granularity: Granularity, batchSize: number): number {
  let deleted = 0;
  let watermark = '';
  for (const table of [`performance_${granularity}`, `performance_provider_${granularity}`]) {
    const rows = db.prepare(
      `SELECT id, bucket_start FROM ${table} ORDER BY bucket_start LIMIT ?`,
    ).all(batchSize) as unknown as { id: number; bucket_start: string }[];
    const remove = db.prepare(`DELETE FROM ${table} WHERE id = ?`);
    for (const row of rows) {
      deleted += Number(remove.run(row.id).changes);
      watermark = row.bucket_start > watermark ? row.bucket_start : watermark;
    }
  }
  if (watermark) {
    db.prepare(
      `INSERT INTO performance_eviction_watermark(granularity, bucket_start) VALUES (?, ?)
       ON CONFLICT(granularity) DO UPDATE SET bucket_start = MAX(bucket_start, excluded.bucket_start)`,
    ).run(granularity, watermark);
  }

  return deleted;
}
