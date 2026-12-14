import { DEFAULT_CONFIG } from './config';
import { GatewayRepository } from './repository';

describe('repository monitoring retention', () => {
  it('retains failure diagnostics after history expires and clears only monitoring', async () => {
    const repository = new GatewayRepository(':memory:');
    const listener = {
      id: 'listener',
      slug: 'listener',
      name: 'Listener',
      blockchain: 'bsc' as const,
      enabled: false,
      quorum: 1,
      timeoutMs: 2000,
      endpoints: [],
    };
    repository.saveListeners([listener]);
    repository.configureRetention({ ...DEFAULT_CONFIG, monitoringMaxRecords: 1 });
    const record = {
      listenerId: 'listener',
      timestamp: new Date().toISOString(),
      success: false,
      agreeingProviders: 0,
      totalProviders: 1,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 1,
      details: null,
    };
    const diagnostics = { endpoints: [] };
    repository.recordVerification(record, diagnostics);
    repository.recordVerification(record, diagnostics);
    for (let step = 0; step < 5; step++) {
      repository.maintainMonitoring();
    }

    expect(repository.getHistory('listener', 10)).toHaveLength(1);
    expect(repository.getDiagnosticsStatus('listener', 1)).toBe('available');
    expect(repository.getDiagnostics('listener', 1)).toMatchObject({
      endpoints: [],
      payloadsOmitted: true,
    });
    await repository.clearMonitoring();
    expect(repository.getHistory('listener', 10)).toEqual([]);
    expect(repository.getDiagnostics('listener', 1)).toBeUndefined();
    expect(repository.listListeners()).toEqual([listener]);
    repository.close();
  });

  it('reclaims monitoring pages when the database allocation exceeds the budget', () => {
    const repository = new GatewayRepository(':memory:');
    repository.configureRetention({
      ...DEFAULT_CONFIG,
      monitoringMaxRecords: 1000,
      monitoringStorageBudgetBytes: 1024 * 1024,
    });
    const record = {
      listenerId: 'listener',
      timestamp: new Date().toISOString(),
      success: true,
      agreeingProviders: 1,
      totalProviders: 1,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 0,
      details: {
        groups: [],
        outcomes: [{
          endpointId: 'x'.repeat(8000),
          status: 'matching' as const,
        }],
      },
    };
    for (let index = 0; index < 250; index++) {
      repository.recordVerification(record);
    }
    expect(repository.monitoringStorageBytes()).toBeGreaterThan(1024 * 1024);
    for (let step = 0; step < 40; step++) {
      repository.maintainMonitoring();
    }
    expect(repository.monitoringStorageBytes()).toBeLessThanOrEqual(1024 * 1024);
    expect(repository.getHistory('listener', 1000).length).toBeLessThan(250);
    repository.close();
  });

  it('applies configured diagnostic count and byte limits during maintenance', () => {
    const repository = new GatewayRepository(':memory:');
    repository.configureRetention({
      ...DEFAULT_CONFIG,
      diagnosticMaxRecords: 1,
      diagnosticMaxBytes: 256,
    });
    const record = {
      listenerId: 'listener',
      timestamp: new Date().toISOString(),
      success: false,
      agreeingProviders: 0,
      totalProviders: 1,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 1,
      details: null,
    };
    const diagnostics = {
      endpoints: [{
        endpointId: 'provider'.repeat(100),
        state: 'completed' as const,
      }],
    };
    repository.recordVerification(record, diagnostics);
    repository.recordVerification(record, diagnostics);
    repository.maintainMonitoring();
    expect(repository.getDiagnosticsStatus('listener', 1)).toBe('expired');
    expect(repository.getDiagnosticsStatus('listener', 2)).toBe('available');
    expect(Buffer.byteLength(JSON.stringify(repository.getDiagnostics('listener', 2))))
      .toBeLessThanOrEqual(256);
    repository.close();
  });

  it('paginates retained diagnostics independently of history', () => {
    const repository = new GatewayRepository(':memory:');
    const record = {
      listenerId: 'listener',
      timestamp: new Date().toISOString(),
      success: false,
      agreeingProviders: 0,
      totalProviders: 1,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 1,
      details: null,
    };
    for (let index = 0; index < 101; index++) {
      repository.recordVerification(record, { endpoints: [] });
    }
    const first = repository.listFailureDiagnostics('listener');
    expect(first).toHaveLength(100);
    expect(repository.listFailureDiagnostics('listener', first[99].id))
      .toEqual([expect.objectContaining({ id: 1 })]);
    repository.close();
  });

  it('aggregates records without a full timing sample exactly once', () => {
    const repository = new GatewayRepository(':memory:');
    repository.configureRetention(DEFAULT_CONFIG);
    repository.recordVerification({
      listenerId: 'listener',
      timestamp: new Date().toISOString(),
      success: false,
      outcome: 'rejected',
      agreeingProviders: 0,
      totalProviders: 1,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 0,
      details: null,
    });
    for (let step = 0; step < 3; step++) {
      repository.maintainMonitoring();
    }
    const result = repository.getPersistentPerformance(
      'daily',
      { listenerId: 'listener' },
      {},
      0,
    );
    expect(result.overview.requestDuration.count).toBe(1);
    expect(result.timeSeries[0].rejected).toBe(1);
    repository.close();
  });

  it('aggregates and sanitizes legacy records before deleting expired history', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-legacy-'));
    const path = join(directory, 'gateway.sqlite');
    let repository: GatewayRepository | undefined;
    try {
      repository = new GatewayRepository(path);
      repository.close();
      repository = undefined;
      const database = new DatabaseSync(path);
      const insert = database.prepare(`
        INSERT INTO verification_history(
          listener_id, timestamp, success, agreeing_providers, total_providers,
          duration_ms, timed_out_providers, disagreements, details_json,
          diagnostics_json, diagnostics_status, outcome, method, aggregates_recorded
        ) VALUES ('legacy', ?, 0, 0, 2, 10, 0, 1, ?, ?, 'available', 'failed', 'eth_chainId', 0)
      `);
      const rawResponse = '{"jsonrpc":"2.0","id":1,"result":"legacy-secret-body"}';
      const details = JSON.stringify({ groups: [], outcomes: [], agreedResponse: rawResponse });
      const diagnostics = JSON.stringify({
        endpoints: [
          { endpointId: 'a', state: 'completed', group: 1, normalized: '{"result":1}' },
          { endpointId: 'b', state: 'completed', group: 2, normalized: '{"result":2}' },
        ],
        outgoingResponse: rawResponse,
      });
      insert.run(new Date(Date.now() - 2 * 86400000).toISOString(), details, diagnostics);
      insert.run(new Date().toISOString(), details, diagnostics);
      database.close();

      repository = new GatewayRepository(path);
      repository.configureRetention(DEFAULT_CONFIG);
      for (let step = 0; step < 5; step++) {
        repository.maintainMonitoring();
      }
      expect(repository.getHistory('legacy', 10)).toHaveLength(1);
      expect(repository.getHistory('legacy', 10)[0].details?.agreedResponse).toBeUndefined();
      expect(repository.getDiagnosticsStatus('legacy', 1)).toBe('available');
      expect(JSON.stringify(repository.getDiagnostics('legacy', 1))).not.toContain('legacy-secret-body');
      expect(
        repository.getPersistentPerformance('daily', { listenerId: 'legacy' }, {}, 0)
          .overview.requestDuration.count,
      ).toBe(2);
      repository.maintainMonitoring();
      expect(
        repository.getPersistentPerformance('daily', { listenerId: 'legacy' }, {}, 0)
          .overview.requestDuration.count,
      ).toBe(2);
    } finally {
      repository?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
