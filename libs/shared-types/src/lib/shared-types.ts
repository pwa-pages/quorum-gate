export type BlockchainId = 'bsc' | 'ergo';

export interface EndpointAuthentication {
  type: 'bearer' | 'basic' | 'api-key';
  token?: string;
  username?: string;
  password?: string;
}

export interface UpstreamEndpoint {
  id: string;
  name: string;
  url: string;
  enabled: boolean;
  transactionSubmissionEnabled?: boolean;
  authentication?: EndpointAuthentication;
  authenticationConfigured?: boolean;
  authenticationType?: EndpointAuthentication['type'];
}

export interface RpcListener {
  id: string;
  slug: string;
  name: string;
  blockchain: BlockchainId;
  enabled: boolean;
  quorum: number;
  timeoutMs: number;
  diagnosticResponses?: boolean;
  endpoints: UpstreamEndpoint[];
}

export type RpcListenerInput = RpcListener;

export interface ListenerSummary extends Omit<RpcListener, 'endpoints'> {
  endpoints: Omit<UpstreamEndpoint, 'authentication'>[];
  quorumValid: boolean;
  providerAvailability: number;
  successfulVerifications: number;
  failedVerifications: number;
}

export interface ManagementApiError {
  error: string;
  message: string;
}

export interface EndpointTestResult {
  endpointId: string;
  success: boolean;
  latencyMs?: number;
  error?: string;
}

export interface VerificationRecord {
  id: number;
  listenerId: string;
  timestamp: string;
  success: boolean;
  outcome?: 'success' | 'failed' | 'rejected';
  executionMode?: 'quorum-verified' | 'single-provider-forwarded';
  batchId?: string | null;
  method?: string | null;
  errorCode?: number | null;
  agreeingProviders: number;
  totalProviders: number;
  durationMs: number;
  timedOutProviders: number;
  disagreements: number;
  details: VerificationDetails | null;
}

export interface VerificationHistoryFilter {
  outcome?: 'success' | 'failed' | 'rejected';
  method?: string;
  since?: string;
  until?: string;
}

export interface VerificationHistoryPage {
  records: VerificationRecord[];
  nextCursor: number | null;
}

export interface VerificationDetails {
  groups: Array<{ endpointIds: string[]; count: number }>;
  restRequest?: {
    method: 'GET' | 'POST' | 'HEAD';
    incomingPath: string;
  };
  agreedResponse?: string;
  consensus?: {
    strategy: string;
    agreement: 'exact' | 'support';
    requiredQuorum: number;
    validResponses: number;
    decision: 'accepted' | 'rejected';
    selectedEndpoint?: string;
    rejectionReason?: string;
    diagnostics?: Record<string, unknown>;
  };
  outcomes: Array<{
    endpointId: string;
    endpointName?: string;
    upstreamUrls?: string[];
    contacted?: boolean;
    error?: string;
    httpStatus?: number;
    failureKind?: 'queue-full' | 'dns' | 'connection';
    status:
      | 'matching'
      | 'disagreeing'
      | 'unresolved'
      | 'invalid'
      | 'timed-out'
      | 'unavailable'
      | 'cancelled'
      | 'response'
      | 'rate-limited'
      | 'http-error'
      | 'not-dispatched';
  }>;
}

export interface VerificationDiagnostics {
  consensus?: VerificationDetails['consensus'];
  structuralDifferences?: {
    baselineGroup: number;
    differences: Array<{ group: number; path: string; baseline: string; value: string }>;
    truncated: boolean;
    groupTruncation?: Record<string, boolean>;
  };
  incomingRequest?: string;
  outgoingResponse?: string;
  requestOmitted?: string;
  responseOmitted?: string;
  /**
   * JSON paths (dot-separated, e.g. "result.size") excluded from quorum
   * comparison by the blockchain handler's normalization rules for this
   * request. Differences limited to these paths are intentional exclusions,
   * not provider disagreements; each endpoint's `original` payload still
   * reports its own value for them.
   */
  excludedPaths?: string[];
  endpoints: Array<{
    endpointId: string;
    state: 'completed' | 'timed-out' | 'cancelled' | 'never-dispatched';
    httpStatus?: number;
    latencyMs?: number;
    error?: string;
    original?: string;
    normalized?: string;
    normalizationOmitted?: string;
    responseOmitted?: string;
    group?: number;
  }>;
  omitted?: string;
}

/** A provider body seen by a Playground production test. */
export interface ProductionProviderResponse {
  endpointId: string;
  body?: string;
  size?: number;
  omitted?: 'size-limit' | 'credentials';
}

export interface ProductionTestAnalysis {
  groups: VerificationDetails['groups'];
  consensus?: VerificationDetails['consensus'];
  providers: Array<{
    endpointId: string;
    endpointName: string;
    status: 'valid' | 'invalid' | 'timed-out' | 'unavailable' | 'cancelled';
    httpStatus?: number;
    latencyMs?: number;
    error?: string;
  }>;
}

export type DiagnosticStatus = 'available' | 'disabled' | 'expired' | 'missing';

export interface ProviderPerformanceTiming {
  endpointId: string;
  endpointName?: string;
  startedAtMs: number;
  queueDurationMs: number | null;
  httpDurationMs: number | null;
  bodyDurationMs: number | null;
  validationDurationMs: number | null;
  normalizationDurationMs: number | null;
  totalDurationMs: number;
  outcome: 'success' | 'failure' | 'timeout' | 'cancellation' | 'not-dispatched';
  completed: boolean;
}

export interface RequestPerformanceSample {
  id: number;
  timestamp: string;
  listenerId: string;
  blockchain: string;
  method: string | null;
  consensusStrategy: string;
  quorum: number;
  enabledProviders: number;
  configurationRevision: string;
  outcome: 'success' | 'failed' | 'rejected';
  executionMode?: 'quorum-verified' | 'single-provider-forwarded';
  requestDurationMs: number;
  validationDurationMs: number | null;
  timeToQuorumMs: number | null;
  timeToFinalDecisionMs: number | null;
  waitingAfterQuorumMs: number | null;
  responseSelectionWaitingMs: number | null;
  consensusEvaluationMs: number | null;
  responsePreparationMs: number | null;
  finalDecisionToResponseMs: number | null;
  providerTimings: ProviderPerformanceTiming[];
}

export interface NumericStatistics {
  count: number;
  average: number | null;
  min: number | null;
  max: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface PerformanceFilter {
  listenerId?: string;
  method?: string;
  providerId?: string;
  consensusStrategy?: string;
  quorum?: number;
  configurationRevision?: string;
  outcome?: 'success' | 'failed' | 'rejected';
  since?: number;
}

export interface PerformanceAggregate {
  overview: {
    requestsPerSecond: number | null;
    requestDuration: NumericStatistics;
    timeToQuorum: NumericStatistics;
    timeToFinalDecision: NumericStatistics;
    waitingAfterQuorum: NumericStatistics;
    successRate: number | null;
    failureRate: number | null;
  };
  byMethod: Array<{
    method: string;
    requestDuration: NumericStatistics;
    timeToQuorum: NumericStatistics;
    timeToFinalDecision: NumericStatistics;
    waitingAfterQuorum: NumericStatistics;
    successRate: number | null;
  }>;
  byProvider: Array<{
    providerId: string;
    providerName?: string;
    requestCount: number;
    completedCount: number;
    responseDuration: NumericStatistics;
    queueDuration: NumericStatistics;
    validationDuration: NumericStatistics;
    normalizationDuration: NumericStatistics;
    successRate: number | null;
    timeoutRate: number | null;
    cancellationRate: number | null;
  }>;
  timeSeries: Array<{
    timestamp: string;
    requestDurationAverage: number | null;
    requestDurationP95: number | null;
    timeToQuorumAverage: number | null;
    timeToFinalDecisionAverage: number | null;
    successful: number;
    rejected: number;
    failed: number;
  }>;
  runtime: Record<string, unknown>;
  droppedMonitoringEvents: number;
  samples: RequestPerformanceSample[];
  aggregation?: {
    granularity: 'hourly' | 'daily';
    bucketMs: number;
    percentileStatisticsAvailable: boolean;
    samplesAvailable: boolean;
    budgetEvictedThrough: string | null;
  };
}

export interface ListenerStatistics {
  successfulVerifications: number;
  failedVerifications: number;
  rejectedRequests?: number;
  disagreements: number;
  timeouts: number;
  averageLatencyMs: number | null;
}

export interface ConfigurationExport {
  version: 2;
  listeners: RpcListener[];
}
