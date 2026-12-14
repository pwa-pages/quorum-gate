export interface QuorumVote {
  endpointId: string;
  /** Normalized response, or undefined when the endpoint produced no usable vote. */
  normalized?: string;
}

export type QuorumProgress =
  | { state: 'pending' }
  | { state: 'success'; winnerFirstEndpointId: string }
  | { state: 'failed' };

/**
 * Decides whether verification can stop early.
 *
 * `settled` holds every endpoint that has a final outcome (valid vote or not).
 * Endpoints without an outcome, whether in flight or still queued, are
 * remaining eligible votes.
 */
export function evaluateQuorumProgress(
  settled: readonly QuorumVote[],
  totalEndpoints: number,
  quorum: number,
): QuorumProgress {
  const groups = new Map<string, { count: number; first: string }>();
  for (const vote of settled) {
    if (vote.normalized === undefined) {
      continue;
    }
    const group = groups.get(vote.normalized);
    if (group) {
      group.count++;
      if (vote.endpointId < group.first) {
        group.first = vote.endpointId;
      }
    } else {
      groups.set(vote.normalized, { count: 1, first: vote.endpointId });
    }
  }
  let largest = 0;
  for (const group of groups.values()) {
    if (group.count >= quorum) {
      return { state: 'success', winnerFirstEndpointId: group.first };
    }
    largest = Math.max(largest, group.count);
  }
  const remaining = totalEndpoints - settled.length;
  return largest + remaining < quorum
    ? { state: 'failed' }
    : { state: 'pending' };
}
