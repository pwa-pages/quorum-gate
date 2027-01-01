import { parseTree, type ParseError } from 'jsonc-parser';
import {
  StrictEqualityConsensusStrategy,
  type ConsensusContext,
  type ConsensusDecision,
  type ConsensusStrategy,
} from '@quorum-gate/core';
import type { ErgoApiOperation } from './ergo-api-catalogue';
import { ErgoTransactionCountStrategy, ErgoTransactionPageStrategy } from './ergo-transactions-consensus';

/**
 * Extract a JSON integer without converting it through a JavaScript number.
 * The transport has already checked the complete document for duplicate keys.
 */
interface Height {
  digits: string;
  zeros: bigint;
}

function heightFromJson(text: string): Height | undefined {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { disallowComments: true });
  if (errors.length || root?.type !== 'object') {return undefined;}
  const node = root.children?.find((property) => property.children?.[0]?.value === 'fullHeight')
    ?.children?.[1];
  if (node?.type !== 'number') {return undefined;}
  const token = text.slice(node.offset, node.offset + node.length);
  const match = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(token);
  if (!match) {return undefined;}
  let digits = (match[2] + (match[3] ?? '')).replace(/^0+/, '') || '0';
  if (digits === '0') {return { digits, zeros: BigInt(0) };}
  if (match[1]) {return undefined;}
  let power = BigInt(match[4] ?? '0') - BigInt((match[3] ?? '').length);
  if (power < BigInt(0)) {
    const count = -power;
    if (count > BigInt(digits.length)) {return undefined;}
    const n = Number(count);
    if (!/^0*$/.test(digits.slice(-n))) {return undefined;}
    digits = digits.slice(0, -n);
    power = BigInt(0);
  }
  const trailing = digits.match(/0+$/)?.[0].length ?? 0;
  if (trailing) {digits = digits.slice(0, -trailing);}
  return { digits, zeros: power + BigInt(trailing) };
}

function length(height: Height): bigint {
  return BigInt(height.digits.length) + height.zeros;
}

function compareHeights(a: Height, b: Height): number {
  if (a.digits === '0') {return b.digits === '0' ? 0 : -1;}
  if (b.digits === '0') {return 1;}
  if (length(a) !== length(b)) {return length(a) < length(b) ? -1 : 1;}
  for (let i = 0; i < Math.max(a.digits.length, b.digits.length); i++) {
    const left = a.digits[i] ?? '0';
    const right = b.digits[i] ?? '0';
    if (left !== right) {return left < right ? -1 : 1;}
  }
  return 0;
}

// Compare a-b with c-d without expanding potentially huge decimal exponents.
function compareDifferences(a: Height, b: Height, c: Height, d: Height): number {
  const terms = [
    { height: a, sign: 1 }, { height: d, sign: 1 },
    { height: b, sign: -1 }, { height: c, sign: -1 },
  ].filter(({ height }) => height.digits !== '0');
  if (!terms.length) {return 0;}
  let position = terms.reduce((min, term) => term.height.zeros < min ? term.height.zeros : min, terms[0].height.zeros);
  const end = terms.reduce((max, term) => length(term.height) > max ? length(term.height) : max, BigInt(0));
  let carry = 0;
  let nonzero = false;
  while (position < end) {
    const active = terms.filter(({ height }) => position >= height.zeros && position < length(height));
    if (!active.length && (carry === 0 || carry === -1)) {
      if (carry === -1) {nonzero = true;}
      position = terms.reduce((next, term) =>
        term.height.zeros > position && term.height.zeros < next ? term.height.zeros : next, end);
      continue;
    }
    let sum = carry;
    for (const { height, sign } of active) {
      const offset = Number(position - height.zeros);
      sum += sign * Number(height.digits[height.digits.length - offset - 1]);
    }
    carry = Math.floor(sum / 10);
    if (sum - carry * 10 !== 0) {nonzero = true;}
    position += BigInt(1);
  }
  if (carry < 0) {return -1;}
  if (carry > 0 || nonzero) {return 1;}
  return 0;
}

function displayHeight(height: Height): string {
  if (height.zeros <= BigInt(4096)) {
    return height.digits + '0'.repeat(Number(height.zeros));
  }
  return `${height.digits}e${height.zeros}`;
}

function displayDifference(left: Height, right: Height): string {
  if (compareHeights(left, right) === 0) {return '0';}
  if (length(left) <= BigInt(4096) && length(right) <= BigInt(4096)) {
    return (BigInt(displayHeight(left)) - BigInt(displayHeight(right))).toString();
  }
  return `${displayHeight(left)} - ${displayHeight(right)}`;
}

export const ERGO_INFO_MAX_HEIGHT_LAG = 2;

export class QuorumRelativeMinimumStrategy implements ConsensusStrategy {
  readonly agreement = 'support' as const;

  private readonly tolerance: Height;

  constructor(readonly id: string, tolerance: number) {
    if (!Number.isSafeInteger(tolerance) || tolerance < 0) {
      throw new RangeError('Height tolerance must be a non-negative safe integer');
    }
    const height = heightFromJson(`{"fullHeight":${tolerance}}`);
    if (!height) {throw new Error('Could not represent height tolerance');}
    this.tolerance = height;
  }

  evaluate(context: ConsensusContext): ConsensusDecision {
    const heights = context.responses.flatMap((response) => {
      const height = heightFromJson(response.original);
      return height === undefined ? [] : [{ endpointId: response.endpointId, height }];
    }).sort((a, b) => {
      const comparison = compareHeights(a.height, b.height);
      if (comparison) {return comparison;}
      if (a.endpointId < b.endpointId) {return -1;}
      if (a.endpointId > b.endpointId) {return 1;}
      return 0;
    });
    const reportedHeights = Object.fromEntries(
      heights.map(({ endpointId, height }) => [endpointId, displayHeight(height)]),
    );
    const invalidEndpoints = context.responses
      .filter(({ endpointId }) => !Object.prototype.hasOwnProperty.call(reportedHeights, endpointId))
      .map(({ endpointId }) => endpointId).sort();
    const base = {
      validResponses: heights.length,
      groups: [] as Array<{ endpointIds: string[] }>,
      supportingEndpoints: [] as string[],
      disagreeingEndpoints: [] as string[],
      diagnostics: { reportedHeights, invalidEndpoints, heightTolerance: displayHeight(this.tolerance) },
    };
    if (!context.finished) {return { ...base, state: 'pending' };}
    if (heights.length < context.requiredQuorum) {
      return { ...base, state: 'rejected', reason: 'Insufficient valid height responses' };
    }
    const reference = heights[heights.length - context.requiredQuorum].height;
    const zero: Height = { digits: '0', zeros: BigInt(0) };
    const group = heights.filter(({ height }) =>
      compareDifferences(reference, height, this.tolerance, zero) <= 0,
    );
    const supportingEndpoints = group.map((item) => item.endpointId).sort();
    const selected = group.filter((item) => compareHeights(item.height, group[0].height) === 0)
      .map((item) => item.endpointId).sort()[0];
    return {
      ...base,
      state: 'accepted',
      endpointId: selected,
      groups: [{ endpointIds: supportingEndpoints }],
      supportingEndpoints,
      diagnostics: {
        ...base.diagnostics,
        referenceHeight: displayHeight(reference),
        minimumAcceptableHeight: displayDifference(reference, this.tolerance),
        heightDeficits: Object.fromEntries(heights.map(({ endpointId, height }) =>
          [endpointId, displayDifference(reference, height)])),
        selectedHeight: displayHeight(group[0].height),
        includedEndpoints: supportingEndpoints,
        excludedEndpoints: heights.filter((item) => !supportingEndpoints.includes(item.endpointId))
          .map((item) => item.endpointId).sort(),
      },
    };
  }
}

export function ergoConsensusStrategy(operation: ErgoApiOperation, query?: URLSearchParams): ConsensusStrategy {
  if (operation.operationId === 'getTxsByAddress') {
    const limit = query?.get('limit');
    if (limit !== null && limit !== undefined && Number(limit) === 0) {return new ErgoTransactionCountStrategy();}
    if (limit !== null && limit !== undefined && Number(limit) > 0) {return new ErgoTransactionPageStrategy();}
  }
  return operation.consensusStrategy === 'quorum-relative-minimum'
    ? new QuorumRelativeMinimumStrategy('ergo-quorum-relative-minimum', ERGO_INFO_MAX_HEIGHT_LAG)
    : new StrictEqualityConsensusStrategy();
}
