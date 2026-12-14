import { DatabaseSync } from 'node:sqlite';

import { clearMonitoringTables } from './clear-monitoring';

describe('clearing monitoring tables', () => {
  it('yields between batches and preserves configuration and new rows', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE listeners (id TEXT PRIMARY KEY);
      INSERT INTO listeners VALUES ('saved');
      CREATE TABLE verification_history (id INTEGER PRIMARY KEY);
    `);
    const insert = db.prepare('INSERT INTO verification_history VALUES (?)');
    for (let id = 1; id <= 24; id++) {
      insert.run(id);
    }

    const clearing = clearMonitoringTables(db, ['verification_history']);
    insert.run(100);
    expect(await clearing).toBe(24);
    expect(db.prepare('SELECT id FROM verification_history').get()?.id).toBe(100);
    expect(db.prepare('SELECT id FROM listeners').get()?.id).toBe('saved');
    db.close();
  });
});
