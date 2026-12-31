import { randomUUID } from 'node:crypto';

import type { ProductionTestAnalysis, VerificationDetails } from '@quorum-gate/shared-types';

import { createDiagnostics, type ProviderOutcome } from './diagnostics';

interface Capture {
  listenerId: string;
  analysis?: ProductionTestAnalysis;
}

export const PRODUCTION_ANALYSIS_HEADER = 'x-quorumgate-internal-analysis';
const captures = new Map<string, Capture>();

export async function withProductionTestAnalysis<T>(
  capture: Capture,
  run: (token: string) => Promise<T>,
): Promise<T> {
  const token = randomUUID();
  captures.set(token, capture);
  try {
    return await run(token);
  } finally {
    captures.delete(token);
  }
}

export function captureProductionTestAnalysis(
  token: string | string[] | undefined,
  listenerId: string,
  outcomes: ProviderOutcome[],
  details?: VerificationDetails,
): void {
  const capture = typeof token === 'string' ? captures.get(token) : undefined;
  if (!capture || capture.listenerId !== listenerId) {return;}
  const groups = details?.groups ?? [];
  const safeErrors = createDiagnostics(
    outcomes.map((outcome) => ({
      endpoint: outcome.endpoint,
      status: outcome.status,
      contacted: outcome.contacted,
      httpStatus: outcome.httpStatus,
      latencyMs: outcome.latencyMs,
      error: outcome.error,
    })),
    groups,
    [],
  ).endpoints;
  const consensus = details?.consensus;
  capture.analysis = {
    groups,
    ...(consensus ? {
      consensus: {
        strategy: consensus.strategy,
        agreement: consensus.agreement,
        requiredQuorum: consensus.requiredQuorum,
        validResponses: consensus.validResponses,
        decision: consensus.decision,
        ...(consensus.selectedEndpoint ? { selectedEndpoint: consensus.selectedEndpoint } : {}),
        ...(consensus.rejectionReason ? { rejectionReason: consensus.rejectionReason } : {}),
        ...(consensus.diagnostics ? { diagnostics: consensus.diagnostics } : {}),
      },
    } : {}),
    providers: outcomes.map((outcome, index) => ({
      endpointId: outcome.endpoint.id,
      endpointName: outcome.endpoint.name,
      status: outcome.status,
      ...(outcome.httpStatus === undefined ? {} : { httpStatus: outcome.httpStatus }),
      ...(outcome.latencyMs === undefined ? {} : { latencyMs: outcome.latencyMs }),
      ...(safeErrors[index]?.error ? { error: safeErrors[index].error } : {}),
    })),
  };
}
