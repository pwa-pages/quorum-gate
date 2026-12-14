import type { DatabaseSync } from 'node:sqlite';

/**
 * Deletes rows through each table's initial rowid watermark in small batches.
 * Updated or reused aggregate rows may also be removed while clearing.
 */
export async function clearMonitoringTables(
  db: DatabaseSync,
  tables: readonly string[],
  shouldContinue: () => boolean = () => true,
): Promise<number> {
  const targets = tables.map((table) => {
    if (!/^[a-z_]+$/.test(table)) {
      throw new Error('Invalid monitoring table name');
    }
    const row = db
      .prepare(`SELECT MAX(rowid) AS lastId FROM ${table}`)
      .get() as { lastId: number | null };
    return { table, lastId: row.lastId };
  });
  let deleted = 0;
  for (const { table, lastId } of targets) {
    if (lastId === null) {
      continue;
    }
    const remove = db.prepare(
      `DELETE FROM ${table} WHERE rowid IN
       (SELECT rowid FROM ${table} WHERE rowid <= ? ORDER BY rowid LIMIT 8)`,
    );
    while (shouldContinue()) {
      const count = Number(remove.run(lastId).changes);
      deleted += count;
      if (count === 0) {
        break;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  return deleted;
}
