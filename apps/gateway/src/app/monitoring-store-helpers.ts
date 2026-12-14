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
} as const;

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
        status: outcome.status,
      })),
  };
}
