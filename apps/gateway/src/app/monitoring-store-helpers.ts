import type {
  ProviderPerformanceTiming,
  VerificationDetails,
} from '@quorum-gate/shared-types';

import type { ProviderOutcome } from './diagnostics';

export const MONITORING_LIMITS = {
  perListener: 1000,
  records: 10000,
  providersPerRecord: 32,
  providerHealth: 2048,
  failures: 200,
  textLength: 128,
  requestUrlLength: 2048,
} as const;

function boundedUrl(value: string): string {
  if (value.length <= MONITORING_LIMITS.requestUrlLength) {return value;}
  return `${value.slice(0, MONITORING_LIMITS.requestUrlLength)}... [truncated]`;
}

export function boundedIdentity(value: string): string {
  if (value.length > MONITORING_LIMITS.textLength) {
    throw new Error('Monitoring identifier exceeds the length limit');
  }

  return boundedText(value);
}

export function boundedText(value: string): string {
  return Buffer.from(
    value.slice(0, MONITORING_LIMITS.textLength),
    'utf16le',
  ).toString('utf16le');
}

function boundedHeightDiagnostics(diagnostics: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!diagnostics) {return undefined;}
  const text = (value: string) => value.length > MONITORING_LIMITS.textLength
    ? `${value.slice(0, MONITORING_LIMITS.textLength)}... [truncated]`
    : value;
  const result: Record<string, unknown> = {};
  for (const key of ['reportedHeights', 'heightDeficits', 'reportedTotals']) {
    const values = diagnostics[key];
    if (values && typeof values === 'object' && !Array.isArray(values)) {
      result[key] = Object.fromEntries(
        Object.entries(values).slice(0, MONITORING_LIMITS.providersPerRecord)
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          .map(([id, value]) => [boundedIdentity(id), text(value)]),
      );
    }
  }
  for (const key of ['selectedHeight', 'referenceHeight', 'heightTolerance', 'minimumAcceptableHeight',
    'selectedTotal', 'referenceTotal', 'countTolerance', 'maximumAcceptableTotal']) {
    const value = diagnostics[key];
    if (typeof value === 'string') {result[key] = text(value);}
  }
  for (const key of ['includedEndpoints', 'excludedEndpoints', 'invalidEndpoints']) {
    const value = diagnostics[key];
    if (Array.isArray(value)) {
      result[key] = value.filter((id): id is string => typeof id === 'string')
        .slice(0, MONITORING_LIMITS.providersPerRecord).map(boundedIdentity);
    }
  }
  return result;
}

export function providerTiming(
  provider: ProviderOutcome,
): ProviderPerformanceTiming {
  let outcome: ProviderPerformanceTiming['outcome'] = 'failure';
  if (provider.status === 'valid') {
    outcome = 'success';
  } else if (provider.status === 'timed-out') {
    outcome = 'timeout';
  } else if (provider.status === 'cancelled') {
    outcome = 'cancellation';
  }
  if (!provider.contacted) {
    outcome = 'not-dispatched';
  }

  return {
    endpointId: boundedIdentity(provider.endpoint.id),
    endpointName: boundedText(provider.endpoint.name),
    startedAtMs: provider.startedAtMs ?? 0,
    queueDurationMs: provider.queueDurationMs ?? null,
    httpDurationMs: provider.httpDurationMs ?? provider.latencyMs ?? null,
    bodyDurationMs: provider.bodyDurationMs ?? null,
    validationDurationMs: provider.validationDurationMs ?? null,
    normalizationDurationMs: provider.normalizationDurationMs ?? null,
    totalDurationMs: provider.totalDurationMs ?? provider.latencyMs ?? 0,
    outcome,
    completed:
      Boolean(provider.contacted) &&
      provider.status !== 'cancelled' &&
      provider.status !== 'timed-out' &&
      (provider.status !== 'unavailable' || provider.httpStatus !== undefined),
  };
}

export function boundedDetails(
  details: VerificationDetails | undefined,
): VerificationDetails | null {
  if (!details) {
    return null;
  }

  return {
    ...(details.restRequest ? {
      restRequest: {
        method: details.restRequest.method,
        incomingPath: boundedUrl(details.restRequest.incomingPath),
      },
    } : {}),
    groups: details.groups
      .slice(0, MONITORING_LIMITS.providersPerRecord)
      .map((group) => ({
        endpointIds: group.endpointIds
          .slice(0, MONITORING_LIMITS.providersPerRecord)
          .map(boundedIdentity),
        count: group.count,
      })),
    ...(details.consensus
      ? {
          consensus: {
            strategy: boundedText(details.consensus.strategy),
            agreement: details.consensus.agreement,
            requiredQuorum: details.consensus.requiredQuorum,
            validResponses: details.consensus.validResponses,
            decision: details.consensus.decision,
            ...(details.consensus.selectedEndpoint
              ? {
                  selectedEndpoint: boundedIdentity(
                    details.consensus.selectedEndpoint,
                  ),
                }
              : {}),
            ...(details.consensus.rejectionReason
              ? {
                  rejectionReason: boundedText(
                    details.consensus.rejectionReason,
                  ),
                }
              : {}),
            ...((details.consensus.strategy === 'ergo-quorum-relative-minimum' ||
              details.consensus.strategy === 'ergo-transaction-count-selection') && details.consensus.diagnostics
              ? { diagnostics: boundedHeightDiagnostics(details.consensus.diagnostics) }
              : {}),
          },
        }
      : {}),
    outcomes: details.outcomes
      .slice(0, MONITORING_LIMITS.providersPerRecord)
      .map((outcome) => ({
        endpointId: boundedIdentity(outcome.endpointId),
        ...(outcome.endpointName
          ? { endpointName: boundedText(outcome.endpointName) }
          : {}),
        ...(outcome.upstreamUrls?.length
          ? { upstreamUrls: outcome.upstreamUrls.slice(0, 4).map(boundedUrl) }
          : {}),
        ...(outcome.contacted === undefined ? {} : { contacted: outcome.contacted }),
        ...(outcome.error ? { error: boundedText(outcome.error) } : {}),
        ...(outcome.httpStatus === undefined ? {} : { httpStatus: outcome.httpStatus }),
        ...(outcome.failureKind ? { failureKind: outcome.failureKind } : {}),
        status: outcome.status,
      })),
  };
}
