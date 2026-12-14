import {
  isValidQuorum,
  StrictEqualityConsensusStrategy,
} from '@quorum-gate/core';
import {
  JsonRpcError,
  type BlockchainRpcHandler,
  type JsonRpcRequest,
} from '@quorum-gate/blockchain';

import type { ProviderOutcome } from './diagnostics';

export function evaluatePlaygroundConsensus(
  handler: BlockchainRpcHandler,
  request: JsonRpcRequest,
  outcomes: ProviderOutcome[],
) {
  if (!handler.supportedMethods().includes(request.method)) {
    return { status: 'not-implemented' as const };
  }

  try {
    const productionRequest = handler.validateRequest(JSON.stringify(request));
    const strategy =
      handler.consensusStrategy?.(productionRequest) ??
      new StrictEqualityConsensusStrategy();
    const responses = outcomes.flatMap((outcome) =>
      outcome.body !== undefined && outcome.normalized !== undefined
        ? [
            {
              endpointId: outcome.endpoint.id,
              original: outcome.body,
              normalized: outcome.normalized,
            },
          ]
        : [],
    );
    const decisions = [];

    for (let quorum = 1; quorum <= outcomes.length; quorum++) {
      if (!isValidQuorum(quorum, outcomes.length)) {
        continue;
      }

      const decision = strategy.evaluate({
        responses,
        requiredQuorum: quorum,
        totalEndpoints: outcomes.length,
        remainingEndpoints: 0,
        finished: true,
      });
      if (decision.state === 'pending') {
        throw new Error(
          'Consensus strategy returned pending after collection finished',
        );
      }
      if (
        decision.state === 'accepted' &&
        !responses.some(
          (response) => response.endpointId === decision.endpointId,
        )
      ) {
        throw new Error('Consensus strategy selected an unavailable response');
      }

      decisions.push({ quorum, ...decision });
    }

    return {
      status: 'evaluated' as const,
      strategy: strategy.id,
      agreement: strategy.agreement,
      decisions,
    };
  } catch (error) {
    let reason = error instanceof Error ? error.message : String(error);
    if (error instanceof JsonRpcError) {
      reason = `Production request rejected: ${error.message}`;
    }

    return {
      status: 'error' as const,
      reason,
    };
  }
}
