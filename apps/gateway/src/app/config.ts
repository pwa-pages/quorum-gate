import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { parseStrictJson } from '@quorum-gate/core';

export interface GatewayConfig {
  host: string;
  port: number;
  databasePath: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  monitoringRetention: number;
  monitoringMaxRecords: number;
  monitoringStorageBudgetBytes: number;
  managementApi: { bearerToken: string; allowPrivateUpstreams: boolean };
  maxRequestBytes: number;
  maxBatchSize: number;
  maxResponseBytes: number;
  maxConcurrentUpstreamRequests: number;
  monitoringQueueSize: number;
  diagnosticResponses: boolean;
  diagnosticRetentionDays: number;
  diagnosticMaxRecords: number;
  diagnosticMaxBytes: number;
  hourlyAggregateRetentionDays: number;
  dailyAggregateRetentionDays: number;
  performanceMonitoringEnabled: boolean;
  performanceRetentionLimit: number;
  developerMode: boolean;
  playgroundReferenceHeightOffset: number;
  playgroundMaxResponseBytes: number;
  playgroundMaxConcurrency: number;
  playgroundMaxRetainedBytes: number;
}

export const DEFAULT_CONFIG: GatewayConfig = {
  host: 'localhost',
  port: 8080,
  databasePath: './data/quorumgate.sqlite',
  logLevel: 'info',
  monitoringRetention: 1,
  monitoringMaxRecords: 100_000,
  monitoringStorageBudgetBytes: 250_000_000,
  managementApi: {
    bearerToken: '',
    allowPrivateUpstreams: false,
  },
  maxRequestBytes: 1024 * 1024,
  maxBatchSize: 100,
  maxResponseBytes: 4 * 1024 * 1024,
  maxConcurrentUpstreamRequests: 32,
  monitoringQueueSize: 1000,
  diagnosticResponses: false,
  diagnosticRetentionDays: 7,
  diagnosticMaxRecords: 5_000,
  diagnosticMaxBytes: 16 * 1024,
  hourlyAggregateRetentionDays: 30,
  dailyAggregateRetentionDays: 90,
  performanceMonitoringEnabled: true,
  performanceRetentionLimit: 10000,
  developerMode: false,
  playgroundReferenceHeightOffset: 300,
  playgroundMaxResponseBytes: 4 * 1024 * 1024,
  playgroundMaxConcurrency: 4,
  playgroundMaxRetainedBytes: 64 * 1024 * 1024,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function loadConfig(configPath?: string): GatewayConfig {
  const file = configPath ?? resolve(process.cwd(), 'quorumgate.json');
  let input: unknown = {};
  try {
    input = parseStrictJson(readFileSync(file, 'utf8'));
  } catch (error) {
    if (
      configPath ||
      (error instanceof Error && !('code' in error && error.code === 'ENOENT'))
    ) {
      throw new Error(
        `Unable to load configuration "${file}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (!isRecord(input)) {
    throw new Error('Configuration must be a JSON object');
  }
  const allowedKeys = new Set([
    'host',
    'port',
    'databasePath',
    'logLevel',
    'monitoringRetention',
    'monitoringMaxRecords',
    'monitoringStorageBudgetBytes',
    'managementApi',
    'maxRequestBytes',
    'maxBatchSize',
    'maxResponseBytes',
    'maxConcurrentUpstreamRequests',
    'monitoringQueueSize',
    'diagnosticResponses',
    'diagnosticRetentionDays',
    'diagnosticMaxRecords',
    'diagnosticMaxBytes',
    'hourlyAggregateRetentionDays',
    'dailyAggregateRetentionDays',
    'performanceMonitoringEnabled',
    'performanceRetentionLimit',
    'developerMode',
    'playgroundReferenceHeightOffset',
    'playgroundMaxResponseBytes',
    'playgroundMaxConcurrency',
    'playgroundMaxRetainedBytes',
  ]);
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    throw new Error('Configuration contains an unknown setting');
  }
  const security = input.managementApi ?? {};
  if (!isRecord(security)) {
    throw new Error('managementApi must be a JSON object');
  }
  if (
    Object.keys(security).some(
      (key) => !['bearerToken', 'allowPrivateUpstreams'].includes(key),
    )
  ) {
    throw new Error('managementApi contains an unknown setting');
  }
  const config: GatewayConfig = {
    ...DEFAULT_CONFIG,
    ...input,
    managementApi: {
      ...DEFAULT_CONFIG.managementApi,
      ...security,
      bearerToken:
        process.env.QUORUMGATE_API_TOKEN ??
        (Object.prototype.hasOwnProperty.call(security, 'bearerToken')
          ? security['bearerToken']
          : DEFAULT_CONFIG.managementApi.bearerToken),
    },
  } as GatewayConfig;

  const invalidSettings: string[] = [];
  if (typeof config.host !== 'string' || !config.host) {
    invalidSettings.push('host must be a non-empty string');
  }
  if (
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > 65535
  ) {
    invalidSettings.push('port must be an integer between 1 and 65535');
  }
  if (typeof config.databasePath !== 'string' || !config.databasePath) {
    invalidSettings.push('databasePath must be a non-empty string');
  }
  if (
    !['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'].includes(
      config.logLevel,
    )
  ) {
    invalidSettings.push(
      'logLevel must be fatal, error, warn, info, debug, trace, or silent',
    );
  }
  if (
    !Number.isInteger(config.monitoringRetention) ||
    config.monitoringRetention < 1
  ) {
    invalidSettings.push('monitoringRetention must be a positive integer');
  }
  for (const key of [
    'monitoringMaxRecords',
    'monitoringStorageBudgetBytes',
    'hourlyAggregateRetentionDays',
    'dailyAggregateRetentionDays',
  ] as const) {
    if (!positiveInteger(config[key])) {
      invalidSettings.push(`${key} must be a positive safe integer`);
    }
  }
  if (typeof config.managementApi.bearerToken !== 'string') {
    invalidSettings.push('managementApi.bearerToken must be a string');
  } else if (
    config.managementApi.bearerToken.length > 0 &&
    config.managementApi.bearerToken.length < 32
  ) {
    invalidSettings.push(
      'managementApi.bearerToken must be empty or at least 32 characters',
    );
  }
  if (typeof config.managementApi.allowPrivateUpstreams !== 'boolean') {
    invalidSettings.push(
      'managementApi.allowPrivateUpstreams must be a boolean',
    );
  }
  if (!positiveInteger(config.maxRequestBytes)) {
    invalidSettings.push('maxRequestBytes must be a positive safe integer');
  }
  if (!positiveInteger(config.maxBatchSize)) {
    invalidSettings.push('maxBatchSize must be a positive safe integer');
  }
  if (!positiveInteger(config.maxResponseBytes)) {
    invalidSettings.push('maxResponseBytes must be a positive safe integer');
  }
  if (!positiveInteger(config.maxConcurrentUpstreamRequests)) {
    invalidSettings.push(
      'maxConcurrentUpstreamRequests must be a positive safe integer',
    );
  }
  if (!positiveInteger(config.monitoringQueueSize)) {
    invalidSettings.push('monitoringQueueSize must be a positive safe integer');
  }
  if (typeof config.diagnosticResponses !== 'boolean') {
    invalidSettings.push('diagnosticResponses must be a boolean');
  }
  if (!positiveInteger(config.diagnosticRetentionDays)) {
    invalidSettings.push(
      'diagnosticRetentionDays must be a positive safe integer',
    );
  }
  if (!positiveInteger(config.diagnosticMaxRecords)) {
    invalidSettings.push(
      'diagnosticMaxRecords must be a positive safe integer',
    );
  }
  if (
    !positiveInteger(config.diagnosticMaxBytes) ||
    config.diagnosticMaxBytes < 256 ||
    config.diagnosticMaxBytes > 16 * 1024
  ) {
    invalidSettings.push(
      'diagnosticMaxBytes must be an integer between 256 and 16384',
    );
  }
  if (typeof config.performanceMonitoringEnabled !== 'boolean') {
    invalidSettings.push('performanceMonitoringEnabled must be a boolean');
  }
  if (!positiveInteger(config.performanceRetentionLimit)) {
    invalidSettings.push('performanceRetentionLimit must be a positive safe integer');
  }
  if (typeof config.developerMode !== 'boolean') {
    invalidSettings.push('developerMode must be a boolean');
  }
  if (!positiveInteger(config.playgroundReferenceHeightOffset)) {
    invalidSettings.push('playgroundReferenceHeightOffset must be a positive safe integer');
  }
  if (!positiveInteger(config.playgroundMaxResponseBytes)) {
    invalidSettings.push('playgroundMaxResponseBytes must be a positive safe integer');
  }
  if (!positiveInteger(config.playgroundMaxConcurrency)) {
    invalidSettings.push('playgroundMaxConcurrency must be a positive safe integer');
  }
  if (!positiveInteger(config.playgroundMaxRetainedBytes)) {
    invalidSettings.push('playgroundMaxRetainedBytes must be a positive safe integer');
  }
  if (invalidSettings.length > 0) {
    throw new Error(
      `Invalid application configuration: ${invalidSettings.join('; ')}`,
    );
  }
  config.databasePath = resolve(dirname(resolve(file)), config.databasePath);
  return config;
}

function positiveInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) > 0;
}

export function configPathFromArgs(args: string[]): string | undefined {
  const index = args.indexOf('--config');
  if (index < 0) {
    return undefined;
  }
  const path = args[index + 1];
  if (!path || path.startsWith('--')) {
    throw new Error('--config requires a file path');
  }
  if (args.indexOf('--config', index + 1) >= 0) {
    throw new Error('--config may only be specified once');
  }
  return resolve(path);
}
