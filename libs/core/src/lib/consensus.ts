import { verifyQuorum, type QuorumResponse } from './core';

export interface ConsensusContext {
  responses: readonly QuorumResponse<string>[];
  requiredQuorum: number;
  totalEndpoints: number;
  remainingEndpoints: number;
  finished: boolean;
}

export interface ConsensusSummary {
  validResponses: number;
  groups: Array<{ endpointIds: string[] }>;
  supportingEndpoints: string[];
  disagreeingEndpoints: string[];
  diagnostics?: Record<string, unknown>;
}

export type ConsensusDecision =
  | ({ state: 'pending' } & ConsensusSummary)
  | ({ state: 'accepted'; endpointId: string } & ConsensusSummary)
  | ({ state: 'rejected'; reason: string } & ConsensusSummary);

export interface ConsensusStrategy {
  readonly id: string;
  readonly agreement: 'exact' | 'support';
  evaluate(context: ConsensusContext): ConsensusDecision;
}

export class StrictEqualityConsensusStrategy implements ConsensusStrategy {
  readonly id = 'strict-equality';
  readonly agreement = 'exact' as const;

  evaluate(context: ConsensusContext): ConsensusDecision {
    const result = verifyQuorum(
      [...context.responses],
      context.requiredQuorum,
      context.totalEndpoints,
    );
    const winning = result.groups[0]?.endpointIds ?? [];
    const summary: ConsensusSummary = {
      validResponses: context.responses.length,
      groups: result.groups,
      supportingEndpoints: winning,
      disagreeingEndpoints: context.responses
        .map((response) => response.endpointId)
        .filter((id) => !winning.includes(id))
        .sort(),
    };
    if (result.accepted) {
      return { ...summary, state: 'accepted', endpointId: winning[0] };
    }
    if (
      context.finished ||
      winning.length + context.remainingEndpoints < context.requiredQuorum
    ) {
      return { ...summary, state: 'rejected', reason: 'Quorum cannot be reached' };
    }
    return { ...summary, state: 'pending' };
  }
}
