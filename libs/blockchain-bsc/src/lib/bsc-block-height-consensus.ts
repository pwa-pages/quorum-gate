import {
  parseStrictJson,
  verifyQuorum,
  type ConsensusContext,
  type ConsensusDecision,
  type ConsensusStrategy,
} from '@quorum-gate/core';

const HEX_QUANTITY = /^0x(?:0|[1-9a-fA-F][0-9a-fA-F]*)$/;

function compareEndpointIds(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function isBlockHeight(value: unknown): value is string {
  return typeof value === 'string' && HEX_QUANTITY.test(value);
}

export class BscBlockHeightConsensusStrategy implements ConsensusStrategy {
  readonly id = 'bsc-block-height';
  readonly agreement = 'support' as const;

  evaluate(context: ConsensusContext): ConsensusDecision {
    const heights = context.responses.flatMap((response) => {
      const parsed = parseStrictJson(response.normalized);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {return [];}
      const result = (parsed as Record<string, unknown>)['result'];
      return isBlockHeight(result)
        ? [{ ...response, height: BigInt(result), reported: result }]
        : [];
    }).sort((a, b) => {
      if (a.height > b.height) {
        return -1;
      }
      if (a.height < b.height) {
        return 1;
      }
      return compareEndpointIds(a.endpointId, b.endpointId);
    });
    const groups = verifyQuorum(
      heights, context.requiredQuorum, context.totalEndpoints,
    ).groups;
    const selected = heights[context.requiredQuorum - 1];
    const support = selected
      ? heights.filter((item) => item.height >= selected.height).map((item) => item.endpointId).sort()
      : [];
    const summary = {
      validResponses: heights.length,
      groups,
      supportingEndpoints: support,
      disagreeingEndpoints: [],
      diagnostics: {
        reportedHeights: Object.fromEntries(
          [...heights].sort((a, b) => compareEndpointIds(a.endpointId, b.endpointId))
            .map((item) => [item.endpointId, item.reported]),
        ),
        ...(heights.length ? {
          minimumHeight: heights[heights.length - 1].reported,
          maximumHeight: heights[0].reported,
        } : {}),
        ...(selected ? { selectedHeight: selected.reported, supportingEndpoints: support.length } : {}),
      },
    };
    if (heights.length + context.remainingEndpoints < context.requiredQuorum) {
      return { ...summary, state: 'rejected', reason: 'Insufficient valid height responses' };
    }
    if (!context.finished) {return { ...summary, state: 'pending' };}
    if (!selected) {return { ...summary, state: 'rejected', reason: 'Insufficient valid height responses' };}
    const endpointId = heights.filter((item) => item.height === selected.height)
      .map((item) => item.endpointId).sort()[0];
    return { ...summary, state: 'accepted', endpointId };
  }
}
