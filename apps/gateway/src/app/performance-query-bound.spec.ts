import { DatabaseSync } from 'node:sqlite';

import { PersistentPerformance } from './persistent-performance';

describe('persistent performance query bounds', () => {
  it('rejects overlarge result sets rather than returning misleading partial totals', () => {
    const db = new DatabaseSync(':memory:');
    const performance = new PersistentPerformance(db);
    const insert = db.prepare(`
      INSERT INTO performance_hourly(
        bucket_start, listener_id, blockchain, method, consensus_strategy,
        quorum, configuration_revision, outcome, requests, metrics_json
      ) VALUES (?, 'listener', 'bsc', ?, 'strict-equality', 1, 'revision', 'success', 1, '{}')
    `);
    db.exec('BEGIN');
    for (let index = 0; index < 10_001; index++) {
      insert.run('2026-01-03T00:00:00.000Z', `method-${index}`);
    }
    db.exec('COMMIT');

    expect(() =>
      performance.query('hourly', { listenerId: 'listener' }, {
        now: Date.parse('2026-01-03T00:30:00.000Z'),
      }),
    ).toThrow('Performance query exceeds the result limit');
    db.close();
  });
});
