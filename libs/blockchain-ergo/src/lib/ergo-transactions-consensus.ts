import { applyEdits, modify, parseTree } from 'jsonc-parser';
import {
  canonicalLosslessJson,
  StrictEqualityConsensusStrategy,
  type ConsensusContext,
  type ConsensusDecision,
  type ConsensusStrategy,
} from '@quorum-gate/core';

export const ERGO_TRANSACTION_COUNT_TOLERANCE = 100;

function compareIds(a: string, b: string): number {
  if (a < b) {return -1;}
  if (a > b) {return 1;}
  return 0;
}

export function normalizeErgoTransactionTotal(original: string, normalized: string): string {
  const root = parseTree(original);
  if (root?.type !== 'object') {return normalized;}
  const edited = applyEdits(original, modify(original, ['total'], undefined, {}));
  return `${normalized.slice(0, normalized.indexOf(':') + 1)}${canonicalLosslessJson(edited)}`;
}

function safeTotal(token: string): number | undefined {
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (!match) {return undefined;}
  let digits = (match[2] + (match[3] ?? '')).replace(/^0+/, '');
  if (!digits) {return 0;}
  if (match[1]) {return undefined;}
  const power = BigInt(match[4] ?? '0') - BigInt((match[3] ?? '').length);
  if (power < 0) {
    if (-power > BigInt(digits.length)) {return undefined;}
    const places = Number(-power);
    if (!/^0*$/.test(digits.slice(-places))) {return undefined;}
    digits = digits.slice(0, -places);
  } else {
    if (power > BigInt(16) || BigInt(digits.length) + power > BigInt(16)) {return undefined;}
    digits += '0'.repeat(Number(power));
  }
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : undefined;
}

function countTotal(text: string): number | undefined {
  const root = parseTree(text);
  if (root?.type !== 'object') {return undefined;}
  const property = (name: string) => root.children?.find((item) => item.children?.[0]?.value === name)?.children?.[1];
  const total = property('total');
  const items = property('items');
  if (total?.type !== 'number' || items?.type !== 'array' || items.children?.length) {return undefined;}
  return safeTotal(text.slice(total.offset, total.offset + total.length));
}

export class ErgoTransactionPageStrategy implements ConsensusStrategy {
  readonly id = 'ergo-transaction-page';
  readonly agreement = 'support' as const;

  evaluate(context: ConsensusContext): ConsensusDecision {
    const responses = context.responses.map((response) => ({
      ...response, normalized: normalizeErgoTransactionTotal(response.original, response.normalized),
    }));
    return new StrictEqualityConsensusStrategy().evaluate({ ...context, responses });
  }
}

export class ErgoTransactionCountStrategy implements ConsensusStrategy {
  readonly id = 'ergo-transaction-count-selection';
  readonly agreement = 'support' as const;

  evaluate(context: ConsensusContext): ConsensusDecision {
    const valid = context.responses.flatMap((response) => {
      const total = countTotal(response.original);
      return total === undefined ? [] : [{
        ...response, total, normalized: normalizeErgoTransactionTotal(response.original, response.normalized),
      }];
    });
    const invalidEndpoints = context.responses.filter((response) =>
      !valid.some((item) => item.endpointId === response.endpointId),
    ).map(({ endpointId }) => endpointId).sort();
    const reportedTotals = Object.fromEntries([...valid]
      .sort((a, b) => compareIds(a.endpointId, b.endpointId))
      .map(({ endpointId, total }) => [endpointId, String(total)]));
    const structural = new StrictEqualityConsensusStrategy().evaluate({ ...context, responses: valid, finished: true });
    const base = {
      validResponses: valid.length,
      groups: structural.groups,
      supportingEndpoints: [] as string[],
      disagreeingEndpoints: [] as string[],
      diagnostics: { reportedTotals, invalidEndpoints, countTolerance: String(ERGO_TRANSACTION_COUNT_TOLERANCE) },
    };
    if (!context.finished) {return { ...base, state: 'pending' };}
    if (structural.state !== 'accepted') {
      return { ...base, state: 'rejected', reason: 'Insufficient structurally matching valid count responses' };
    }
    const matchingIds = structural.supportingEndpoints;
    const matching = valid.filter(({ endpointId }) => matchingIds.includes(endpointId))
      .sort((a, b) => b.total - a.total || compareIds(a.endpointId, b.endpointId));
    const reference = matching[context.requiredQuorum - 1].total;
    // BigInt avoids rounding the upper bound near Number.MAX_SAFE_INTEGER.
    const maximum = BigInt(reference) + BigInt(ERGO_TRANSACTION_COUNT_TOLERANCE);
    const eligible = matching.filter(({ total }) => BigInt(total) <= maximum);
    const includedEndpoints = eligible.map(({ endpointId }) => endpointId).sort();
    const excludedEndpoints = matching.filter(({ endpointId }) => !includedEndpoints.includes(endpointId))
      .map(({ endpointId }) => endpointId).sort();
    const summary = {
      ...base,
      supportingEndpoints: includedEndpoints,
      disagreeingEndpoints: valid.filter(({ endpointId }) => !matchingIds.includes(endpointId))
        .map(({ endpointId }) => endpointId).sort(),
      diagnostics: {
        ...base.diagnostics, referenceTotal: String(reference), maximumAcceptableTotal: String(maximum),
        includedEndpoints, excludedEndpoints,
      },
    };
    if (eligible.length < context.requiredQuorum) {
      return { ...summary, state: 'rejected', reason: 'Insufficient eligible count responses' };
    }
    return {
      ...summary, state: 'accepted', endpointId: eligible[0].endpointId,
      diagnostics: { ...summary.diagnostics, selectedTotal: String(eligible[0].total) },
    };
  }
}
