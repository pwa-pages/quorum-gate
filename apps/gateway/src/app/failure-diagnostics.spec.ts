import { DatabaseSync } from 'node:sqlite';
import type { VerificationDiagnostics } from '@quorum-gate/shared-types';
import { createDiagnostics } from './diagnostics';
import {
  FAILURE_DIAGNOSTIC_MAX_BYTES,
  FAILURE_DIAGNOSTIC_MIN_BYTES,
  FAILURE_DIAGNOSTIC_MAX_RECORDS,
  FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE,
  compactFailureDiagnostics,
  insertFailureDiagnostic,
  pruneFailureDiagnostics,
  readFailureDiagnostic,
  setupFailureDiagnostics,
} from './failure-diagnostics';

function diagnostics(normalized: string): VerificationDiagnostics {
  return {
    incomingRequest: '{"method":"example"}',
    outgoingResponse: '{"result":"complete-response"}',
    endpoints: [
      {
        endpointId: 'first',
        state: 'completed',
        group: 1,
        original: '{"result":"complete-original"}',
        normalized: '{"result":0}',
      },
      {
        endpointId: 'second',
        state: 'completed',
        group: 2,
        original: '{"result":"complete-second-original"}',
        normalized,
      },
    ],
  };
}

describe('independent failure diagnostics', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    setupFailureDiagnostics(database);
  });

  afterEach(() => {
    database.close();
  });

  it('stores compact differences only and keeps diagnostics independent of history', () => {
    database.exec(
      'CREATE TABLE verification_history(id INTEGER PRIMARY KEY, listener_id TEXT NOT NULL)',
    );
    database
      .prepare(
        'INSERT INTO verification_history(id, listener_id) VALUES (?, ?)',
      )
      .run(41, 'listener');
    const storedId = insertFailureDiagnostic(database, {
      listenerId: 'listener',
      verificationId: 41,
      timestamp: '2026-12-12T10:00:00.000Z',
      diagnostics: diagnostics('{"result":1}'),
    });

    database.prepare('DELETE FROM verification_history WHERE id = ?').run(41);

    const stored = readFailureDiagnostic(database, 'listener', 41);
    expect(stored?.id).toBe(storedId);
    expect(stored?.diagnostics.differences).toEqual([
      {
        group: 2,
        path: '$["result"]',
        baseline: '0',
        value: '1',
      },
    ]);
    expect(stored?.diagnostics.payloadsOmitted).toBe(true);
    expect(stored?.diagnostics.truncated).toBe(false);
    expect(stored?.diagnostics.endpoints[0]).not.toHaveProperty('original');
    expect(stored?.diagnostics.endpoints[0]).not.toHaveProperty('normalized');
    const serialized = JSON.stringify(stored?.diagnostics);
    expect(serialized).not.toContain('complete-response');
    expect(serialized).not.toContain('complete-original');
    expect(
      readFailureDiagnostic(database, 'other-listener', 41),
    ).toBeUndefined();
  });

  it('preserves the existing diagnostic redaction guarantees before compaction', () => {
    const safeDiagnostics = createDiagnostics(
      [
        {
          endpoint: {
            id: 'node',
            name: 'Node',
            url: 'https://node.example/rpc?api_key=secret-token',
            enabled: true,
            authentication: { type: 'bearer', token: 'secret-token' },
          },
          status: 'invalid',
          contacted: true,
          error: 'Authorization: Bearer secret-token',
          body: '{"authorization":"Bearer secret-token"}',
        },
      ],
      [],
      [],
    );

    const compact = compactFailureDiagnostics(safeDiagnostics);

    expect(JSON.stringify(compact)).not.toContain('secret-token');
    expect(compact.endpoints[0].error).toContain('omitted');
    expect(compact.endpoints[0].responseOmitted).toContain('omitted');
  });

  it('does not store complete responses when their root types differ', () => {
    const body = '{"jsonrpc":"2.0","id":1,"result":"complete-body"}';
    const compact = compactFailureDiagnostics({
      endpoints: [
        { endpointId: 'a', state: 'completed', group: 1, normalized: body },
        { endpointId: 'b', state: 'completed', group: 2, normalized: 'null' },
      ],
    });

    expect(compact.truncated).toBe(true);
    expect(JSON.stringify(compact)).not.toContain('complete-body');
  });

  it('limits each record to 16 KiB and explicitly marks compacted output truncated', () => {
    const compact = compactFailureDiagnostics(
      diagnostics(JSON.stringify({ result: 'x'.repeat(1000) })),
    );
    const compactJson = JSON.stringify(compact);

    expect(Buffer.byteLength(compactJson)).toBeLessThanOrEqual(
      FAILURE_DIAGNOSTIC_MAX_BYTES,
    );
    expect(compact.payloadsOmitted).toBe(true);
    expect(compact.truncated).toBe(true);
    expect(compactJson).not.toContain('"incomingRequest"');
    expect(compactJson).not.toContain('"outgoingResponse"');
    expect(compactJson).not.toContain('"original"');
    expect(compactJson).not.toContain('"normalized"');
    expect(compactJson).not.toContain('x'.repeat(1000));
    expect(compact.differences[0].value).toContain('...[truncated]');
  });

  it('expires diagnostics after seven days without deleting history', () => {
    const now = new Date();
    const oldTimestamp = new Date(now.getTime() - 8 * 86400000).toISOString();
    const retainedTimestamp = new Date(
      now.getTime() - 6 * 86400000,
    ).toISOString();
    database.exec(
      'CREATE TABLE verification_history(id INTEGER PRIMARY KEY, listener_id TEXT NOT NULL)',
    );
    database
      .prepare(
        'INSERT INTO verification_history(id, listener_id) VALUES (?, ?)',
      )
      .run(7, 'listener');
    const insert = database.prepare(
      `INSERT INTO failure_diagnostics(
        listener_id, verification_id, timestamp, diagnostics_json
      ) VALUES (?, ?, ?, ?)`,
    );
    const compactJson = JSON.stringify(
      compactFailureDiagnostics(diagnostics('{"result":1}')),
    );
    insert.run('listener', 7, oldTimestamp, compactJson);
    insert.run('listener', 8, retainedTimestamp, compactJson);

    const pruned = pruneFailureDiagnostics(database, {}, now);

    expect(pruned).toBe(1);
    expect(readFailureDiagnostic(database, 'listener', 7)).toBeUndefined();
    expect(readFailureDiagnostic(database, 'listener', 8)).toBeDefined();
    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM verification_history')
        .get(),
    ).toEqual({ count: 1 });
  });

  it('expires diagnostics exactly at the retention cutoff in reads and pruning', () => {
    const now = new Date('2026-12-12T12:00:00.000Z');
    const cutoff = new Date(now.getTime() - 7 * 86400000).toISOString();
    const newer = new Date(Date.parse(cutoff) + 1).toISOString();
    const compactJson = JSON.stringify(
      compactFailureDiagnostics(diagnostics('{"result":1}')),
    );
    const insert = database.prepare(
      `INSERT INTO failure_diagnostics(
        listener_id, verification_id, timestamp, diagnostics_json
      ) VALUES (?, ?, ?, ?)`,
    );
    insert.run('boundary', 1, cutoff, compactJson);
    insert.run('boundary', 2, newer, compactJson);

    expect(
      readFailureDiagnostic(database, 'boundary', 1, {}, now),
    ).toBeUndefined();
    expect(
      readFailureDiagnostic(database, 'boundary', 2, {}, now),
    ).toBeDefined();
    expect(pruneFailureDiagnostics(database, {}, now)).toBe(1);
    expect(
      readFailureDiagnostic(database, 'boundary', 2, {}, now),
    ).toBeDefined();
    expect(
      database
        .prepare(
          'SELECT verification_id AS id FROM failure_diagnostics WHERE listener_id = ?',
        )
        .all('boundary'),
    ).toEqual([{ id: 2 }]);
  });

  it('enforces the independent record cap with bounded prune batches', () => {
    const insert = database.prepare(
      `INSERT INTO failure_diagnostics(
        listener_id, verification_id, timestamp, diagnostics_json
      ) VALUES (?, ?, ?, ?)`,
    );
    const compactJson = JSON.stringify(
      compactFailureDiagnostics(diagnostics('{"result":1}')),
    );
    database.exec('BEGIN');
    try {
      for (let id = 1; id <= FAILURE_DIAGNOSTIC_MAX_RECORDS + 105; id++) {
        insert.run('listener', id, '2026-12-12T00:00:00.000Z', compactJson);
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }

    expect(
      pruneFailureDiagnostics(database, {}, new Date('2026-12-12T12:00:00Z')),
    ).toBe(FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE);
    expect(
      pruneFailureDiagnostics(database, {}, new Date('2026-12-12T12:00:00Z')),
    ).toBe(5);
    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM failure_diagnostics')
        .get(),
    ).toEqual({ count: FAILURE_DIAGNOSTIC_MAX_RECORDS });
    expect(readFailureDiagnostic(database, 'listener', 1)).toBeUndefined();
    expect(
      readFailureDiagnostic(
        database,
        'listener',
        FAILURE_DIAGNOSTIC_MAX_RECORDS + 105,
      ),
    ).toBeDefined();
  });

  it('applies configured age, count and byte limits across insert, read and prune', () => {
    const now = new Date();
    const options = { retentionDays: 2, maxRecords: 1, maxBytes: 512 };
    const input = {
      listenerId: 'configured',
      verificationId: 1,
      timestamp: now.toISOString(),
      diagnostics: diagnostics('{"result":1}'),
    };

    insertFailureDiagnostic(database, input, options);
    expect(
      readFailureDiagnostic(database, 'configured', 1, {
        ...options,
        maxBytes: FAILURE_DIAGNOSTIC_MIN_BYTES,
      }),
    ).toBeUndefined();
    insertFailureDiagnostic(database, { ...input, verificationId: 2 }, options);

    expect(
      database
        .prepare('SELECT COUNT(*) AS count FROM failure_diagnostics')
        .get(),
    ).toEqual({ count: 2 });
    expect(
      readFailureDiagnostic(database, 'configured', 1, options),
    ).toBeDefined();
    expect(
      readFailureDiagnostic(database, 'configured', 2, options),
    ).toBeDefined();
    expect(pruneFailureDiagnostics(database, options, now)).toBe(1);
    expect(
      readFailureDiagnostic(database, 'configured', 1, options),
    ).toBeUndefined();
    expect(
      readFailureDiagnostic(database, 'configured', 2, options),
    ).toBeDefined();

    const oldInput = {
      ...input,
      verificationId: 3,
      timestamp: new Date(now.getTime() - 3 * 86400000).toISOString(),
    };
    insertFailureDiagnostic(database, oldInput, {
      retentionDays: 10,
      maxRecords: 10,
      maxBytes: options.maxBytes,
    });
    expect(
      readFailureDiagnostic(database, 'configured', 3, options),
    ).toBeUndefined();
    expect(pruneFailureDiagnostics(database, options, now)).toBe(1);
  });

  it('prunes existing records that exceed a newly configured byte limit', () => {
    const compactJson = JSON.stringify(
      compactFailureDiagnostics(diagnostics('{"result":1}')),
    );
    database
      .prepare(
        `INSERT INTO failure_diagnostics(
          listener_id, verification_id, timestamp, diagnostics_json
        ) VALUES (?, ?, ?, ?)`,
      )
      .run('oversized', 1, new Date().toISOString(), compactJson);

    expect(
      pruneFailureDiagnostics(database, {
        maxBytes: FAILURE_DIAGNOSTIC_MIN_BYTES,
      }),
    ).toBe(1);
    expect(
      readFailureDiagnostic(database, 'oversized', 1, {
        maxBytes: FAILURE_DIAGNOSTIC_MIN_BYTES,
      }),
    ).toBeUndefined();
  });

  it('removes previously stored oversized records in bounded cleanup passes', () => {
    const now = new Date();
    const insert = database.prepare(
      `INSERT INTO failure_diagnostics(listener_id, verification_id, timestamp, diagnostics_json)
       VALUES (?, ?, ?, ?)`,
    );
    const overLimit = JSON.stringify({ payload: 'é'.repeat(130) });
    const atLimit = JSON.stringify({ payload: 'a'.repeat(242) });
    expect(Buffer.byteLength(atLimit)).toBe(256);
    for (let id = 1; id <= FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE + 5; id++) {
      insert.run('listener', id, now.toISOString(), overLimit);
    }
    insert.run('listener', 999, now.toISOString(), atLimit);

    expect(pruneFailureDiagnostics(database, { maxBytes: 256 }, now)).toBe(
      FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE,
    );
    expect(pruneFailureDiagnostics(database, { maxBytes: 256 }, now)).toBe(5);
    expect(pruneFailureDiagnostics(database, { maxBytes: 256 }, now)).toBe(0);
    expect(
      database
        .prepare(
          'SELECT COUNT(*) AS count FROM failure_diagnostics WHERE length(CAST(diagnostics_json AS BLOB)) > ?',
        )
        .get(256),
    ).toEqual({ count: 0 });
    expect(
      database.prepare('SELECT verification_id FROM failure_diagnostics').get(),
    ).toEqual({ verification_id: 999 });
  });

  it('finds oversized records inserted after a completed scan', () => {
    const now = new Date();
    const insert = database.prepare(
      `INSERT INTO failure_diagnostics(listener_id, verification_id, timestamp, diagnostics_json)
       VALUES (?, ?, ?, ?)`,
    );
    const atLimit = JSON.stringify({ payload: 'a'.repeat(242) });
    const overLimit = JSON.stringify({ payload: 'b'.repeat(243) });
    expect(Buffer.byteLength(atLimit)).toBe(256);
    expect(Buffer.byteLength(overLimit)).toBeGreaterThan(256);
    for (let id = 1; id <= 3; id++) {
      insert.run('listener', id, now.toISOString(), atLimit);
    }

    expect(pruneFailureDiagnostics(database, { maxBytes: 256 }, now)).toBe(0);

    insert.run('listener', 4, now.toISOString(), overLimit);
    expect(pruneFailureDiagnostics(database, { maxBytes: 256 }, now)).toBe(1);
    expect(
      database
        .prepare(
          'SELECT verification_id FROM failure_diagnostics ORDER BY verification_id',
        )
        .all(),
    ).toEqual([
      { verification_id: 1 },
      { verification_id: 2 },
      { verification_id: 3 },
    ]);
  });

  it('validates configurable limits and applies maxBytes while compacting', () => {
    expect(() =>
      compactFailureDiagnostics(diagnostics('{"result":1}'), { maxBytes: 255 }),
    ).toThrow('maxBytes must be between 256 and 16384');
    expect(() =>
      compactFailureDiagnostics(diagnostics('{"result":1}'), {
        maxBytes: 16_385,
      }),
    ).toThrow('maxBytes must be between 256 and 16384');
    expect(() =>
      compactFailureDiagnostics(diagnostics('{"result":1}'), {
        retentionDays: 0,
      }),
    ).toThrow('retentionDays must be a positive safe integer');

    const compact = compactFailureDiagnostics(
      {
        endpoints: Array.from({ length: 10 }, (_, index) => ({
          endpointId: `provider-${index}`,
          state: 'completed' as const,
          error: 'e'.repeat(1000),
        })),
      },
      { maxBytes: FAILURE_DIAGNOSTIC_MIN_BYTES },
    );

    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(
      FAILURE_DIAGNOSTIC_MIN_BYTES,
    );
    expect(compact.truncated).toBe(true);
    expect(compact.endpoints.length).toBeLessThan(10);
  });

  it('bounds response comparison work for oversized normalized inputs', () => {
    const compact = compactFailureDiagnostics(
      diagnostics(JSON.stringify({ result: 'x'.repeat(100_000) })),
      { maxBytes: 1024 },
    );

    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(
      1024,
    );
    expect(compact.truncated).toBe(true);
    expect(compact.differences).toEqual([]);
  });
});
