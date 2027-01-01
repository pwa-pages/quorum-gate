import type {
  DiagnosticStatus,
  PerformanceAggregate,
  PerformanceFilter,
  VerificationDiagnostics,
  VerificationDetails,
  VerificationRecord,
} from '@quorum-gate/shared-types';

import type { ProviderOutcome } from './diagnostics';

export interface MonitoringEvent {
  listenerId: string;
  blockchain: string;
  method: string | null;
  consensusStrategy: string;
  executionMode?: 'quorum-verified' | 'single-provider-forwarded';
  quorum: number;
  totalProviders: number;
  agreeingProviders: number;
  disagreements: number;
  disagreeingEndpointIds: readonly string[];
  outcome: 'success' | 'failed' | 'rejected';
  errorCode: number | null;
  durationMs: number;
  providers: ProviderOutcome[];
  details?: VerificationDetails;
  diagnostics?: VerificationDiagnostics;
  diagnosticsEnabled?: boolean;
}

export interface MonitoringSink {
  record(event: MonitoringEvent): void;
}

export interface ProviderHealth {
  listenerId: string;
  endpointId: string;
  timestamp: string;
  status: Exclude<ProviderOutcome['status'], 'cancelled'>;
  latencyMs: number | null;
  httpStatus: number | null;
  lastSuccessAt: string | null;
  lastError: string | null;
}

export interface FailureDiagnostic {
  recordId: number;
  listenerId: string;
  timestamp: string;
  outcome: 'failed' | 'rejected';
  errorCode: number | null;
  providers: Array<{
    endpointId: string;
    status: ProviderOutcome['status'];
    contacted: boolean;
    httpStatus: number | null;
    disagreed: boolean;
  }>;
  omittedProviders: number;
}

export interface MonitoringStoreApi extends MonitoringSink {
  history(listenerId: string, limit?: number): VerificationRecord[];
  historyCounts(listenerId: string): {
    successfulVerifications: number;
    failedVerifications: number;
  };
  providerHealth(listenerId: string): ProviderHealth[];
  failureDiagnostics(listenerId: string): FailureDiagnostic[];
  listFailureDiagnostics(
    listenerId: string,
    before?: number,
  ): FailureDiagnostic[];
  diagnostics(
    listenerId: string,
    recordId: number,
  ): { diagnostics: VerificationDiagnostics | null; status: DiagnosticStatus };
  hasRecord(listenerId: string, recordId: number): boolean;
  performance(
    listenerId: string,
    filter?: Omit<PerformanceFilter, 'listenerId'>,
    granularity?: 'recent' | 'hourly' | 'daily',
    runtime?: Record<string, unknown>,
  ): PerformanceAggregate;
  clearHistory(listenerId: string): number;
  clear(): number;
  metrics(): { records: number; dropped: number };
}
