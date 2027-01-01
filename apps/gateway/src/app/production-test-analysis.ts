import { randomUUID } from 'node:crypto';

import type {
  ProductionProviderResponse,
  ProductionTestAnalysis,
  VerificationDetails,
} from '@quorum-gate/shared-types';

import {
  containsAuthorizationHeader,
  createDiagnostics,
  endpointSecrets,
  type ProviderOutcome,
} from './diagnostics';

interface Capture {
  listenerId: string;
  analysis?: ProductionTestAnalysis;
  /** Bytes of provider bodies that may still be retained; bodies are not captured when unset. */
  responseBudget?: { perResponse: number; remaining: number };
  responses?: ProductionProviderResponse[];
}

// Shorter path segments such as "v1" or "api" are routing, not keys, and would hide most bodies.
const MINIMUM_SECRET_PATH_LENGTH = 8;

function captureResponses(
  outcomes: ProviderOutcome[],
  budget: NonNullable<Capture['responseBudget']>,
): ProductionProviderResponse[] {
  const secrets = outcomes.flatMap(({ endpoint }) =>
    endpointSecrets(endpoint, MINIMUM_SECRET_PATH_LENGTH));
  return outcomes.map((outcome) => {
    const endpointId = outcome.endpoint.id;
    const body = outcome.body ?? outcome.rawBody;
    if (body === undefined) {return { endpointId };}
    const size = Buffer.byteLength(body);
    if (size > budget.perResponse || size > budget.remaining) {
      return { endpointId, size, omitted: 'size-limit' };
    }
    let parsed: unknown = body;
    let decoded = body;
    try {
      parsed = JSON.parse(body);
      decoded = JSON.stringify(parsed);
    } catch {
      // Non-JSON bodies are checked as text.
    }
    if (
      containsAuthorizationHeader(parsed) ||
      secrets.some((secret) => body.includes(secret) || decoded.includes(secret))
    ) {
      return { endpointId, size, omitted: 'credentials' };
    }
    budget.remaining -= size;
    return { endpointId, size, body };
  });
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
  if (capture.responseBudget) {
    capture.responses = captureResponses(outcomes, capture.responseBudget);
  }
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
