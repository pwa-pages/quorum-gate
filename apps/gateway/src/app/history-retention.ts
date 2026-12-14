import type { DatabaseSync } from 'node:sqlite';

export interface HistoryRetentionLimits {
  retentionDays: number;
  maxRecords: number;
  storageBudgetBytes: number;
}

export async function pruneExpiredHistory(
  db: DatabaseSync,
  retentionDays: number,
  shouldContinue: () => boolean,
): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * 86400000).toISOString();
  const maximum = db
    .prepare('SELECT MAX(id) AS maxId FROM verification_history')
    .get() as { maxId: number | null };
  if (maximum.maxId === null) {
    return 0;
  }
  const remove = db.prepare(
    `DELETE FROM verification_history
     WHERE id > ? AND id <= ? AND timestamp < ?`,
  );
  let lower = 0;
  let deleted = 0;
  while (lower < maximum.maxId && shouldContinue()) {
    const upper = Math.min(lower + 1000, maximum.maxId);
    deleted += Number(remove.run(lower, upper, cutoff).changes);
    lower = upper;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  return deleted;
}

interface HistoryRow {
  id: number;
  timestamp: string;
}

/**
 * Advances one small primary-key window per invocation. In particular, no
 * timestamp index needs to be built over a potentially huge legacy table.
 */
export class HistoryRetention {
  private cursor = 0;
  private countBoundary = 0;
  private lastCountCheck = 0;

  constructor(
    private readonly db: DatabaseSync,
    private readonly limits: HistoryRetentionLimits,
    private readonly visit: (id: number) => void,
  ) {}

  usedDatabaseBytes(): number {
    const pageCount = this.db.prepare('PRAGMA page_count').get() as {
      page_count: number;
    };
    const freelist = this.db.prepare('PRAGMA freelist_count').get() as {
      freelist_count: number;
    };
    const pageSize = this.db.prepare('PRAGMA page_size').get() as {
      page_size: number;
    };

    return (pageCount.page_count - freelist.freelist_count) * pageSize.page_size;
  }

  step(now = Date.now()): {
    deleted: number;
    scanned: number;
    overBudget: boolean;
  } {
    if (now - this.lastCountCheck >= 1000 || this.lastCountCheck === 0) {
      const boundary = this.db
        .prepare(
          'SELECT id FROM verification_history ORDER BY id DESC LIMIT 1 OFFSET ?',
        )
        .get(this.limits.maxRecords) as { id: number } | undefined;
      this.countBoundary = boundary?.id ?? 0;
      this.lastCountCheck = now;
    }

    const overBudget = this.usedDatabaseBytes() > this.limits.storageBudgetBytes;
    if (overBudget || this.countBoundary > 0) {
      this.cursor = 0;
    }
    const rawRows = this.db
      .prepare(
        'SELECT id, timestamp FROM verification_history WHERE id > ? ORDER BY id LIMIT 8',
      )
      .all(this.cursor);
    const rows: HistoryRow[] = rawRows.map((row) => {
      if (typeof row.id !== 'number' || typeof row.timestamp !== 'string') {
        throw new Error('Invalid verification history row');
      }

      return { id: row.id, timestamp: row.timestamp };
    });
    if (rows.length === 0) {
      this.cursor = 0;
      return { deleted: 0, scanned: 0, overBudget };
    }

    const cutoff = new Date(
      now - this.limits.retentionDays * 86400000,
    ).toISOString();
    const remove = this.db.prepare(
      'DELETE FROM verification_history WHERE id = ?',
    );
    let deleted = 0;
    this.db.exec('SAVEPOINT history_retention');
    try {
      for (const row of rows) {
        this.visit(row.id);
        if (
          row.timestamp <= cutoff ||
          row.id <= this.countBoundary ||
          overBudget
        ) {
          deleted += Number(remove.run(row.id).changes);
        }
      }
      this.db.exec('RELEASE history_retention');
      this.cursor = rows[rows.length - 1].id;
    } catch (error) {
      this.db.exec('ROLLBACK TO history_retention; RELEASE history_retention');
      throw error;
    }

    return { deleted, scanned: rows.length, overBudget };
  }
}
