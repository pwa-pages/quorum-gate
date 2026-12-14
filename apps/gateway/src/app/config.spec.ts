import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configPathFromArgs, loadConfig } from './config';

describe('application configuration', () => {
  it('uses localhost:8080 defaults and validates the JSON file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-config-'));
    const file = join(directory, 'config.json');
    writeFileSync(file, JSON.stringify({ databasePath: './state.sqlite' }));
    try {
      const config = loadConfig(file);
      expect(config.host).toBe('localhost');
      expect(config.port).toBe(8080);
      expect(config.maxBatchSize).toBe(100);
      expect(config.diagnosticResponses).toBe(false);
      expect(config.diagnosticRetentionDays).toBe(7);
      expect(config.monitoringRetention).toBe(1);
      expect(config.monitoringMaxRecords).toBe(100_000);
      expect(config.monitoringStorageBudgetBytes).toBe(250_000_000);
      expect(config.diagnosticMaxRecords).toBe(5_000);
      expect(config.diagnosticMaxBytes).toBe(16 * 1024);
      expect(config.hourlyAggregateRetentionDays).toBe(30);
      expect(config.dailyAggregateRetentionDays).toBe(90);
      expect(config.databasePath).toBe(join(directory, 'state.sqlite'));
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it('fails explicitly for invalid settings and malformed configuration', () => {
    const directory = mkdtempSync(join(tmpdir(), 'quorumgate-config-'));
    const file = join(directory, 'invalid.json');
    try {
      writeFileSync(file, '{"port":0}');
      expect(() => loadConfig(file)).toThrow(
        'Invalid application configuration: port must be an integer between 1 and 65535',
      );
      writeFileSync(file, '{"managementApi":{"bearerToken":"short"}}');
      expect(() => loadConfig(file)).toThrow(
        'managementApi.bearerToken must be empty or at least 32 characters',
      );
      writeFileSync(file, '{"unexpected":true}');
      expect(() => loadConfig(file)).toThrow('unknown setting');
      writeFileSync(file, '{"diagnosticResponses":"true"}');
      expect(() => loadConfig(file)).toThrow(
        'diagnosticResponses must be a boolean',
      );
      writeFileSync(
        file,
        '{"diagnosticRetentionDays":0,"diagnosticMaxRecords":0}',
      );
      expect(() => loadConfig(file)).toThrow(
        'diagnosticRetentionDays must be a positive safe integer',
      );
      writeFileSync(file, '{"diagnosticMaxBytes":16385}');
      expect(() => loadConfig(file)).toThrow(
        'diagnosticMaxBytes must be an integer between 256 and 16384',
      );
      writeFileSync(file, '{"maxBatchSize":0}');
      expect(() => loadConfig(file)).toThrow(
        'maxBatchSize must be a positive safe integer',
      );
      writeFileSync(file, '{"port":1,}');
      expect(() => loadConfig(file)).toThrow(/Unable to load configuration/);
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it('parses a unique --config command-line argument', () => {
    expect(configPathFromArgs(['--config', 'settings.json'])).toMatch(
      /settings\.json$/,
    );
    expect(() => configPathFromArgs(['--config'])).toThrow();
    expect(() =>
      configPathFromArgs(['--config', 'one.json', '--config', 'two.json']),
    ).toThrow();
  });
});
