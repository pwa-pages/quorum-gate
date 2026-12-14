import { evaluateQuorumProgress, type QuorumVote } from './quorum-progress';

const ids = ['a', 'b', 'c', 'd', 'e'];
const votes: Record<string, string> = {
  a: 'X',
  b: 'X',
  c: 'Y',
  d: 'X',
  e: 'X',
};

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) {
    return [items];
  }
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

describe('evaluateQuorumProgress', () => {
  it('stays pending for a 2+1 split with two remaining votes under quorum 3/5, in every arrival order', () => {
    for (const order of permutations(['a', 'b', 'c'])) {
      const settled: QuorumVote[] = [];
      for (const id of order) {
        settled.push({ endpointId: id, normalized: votes[id] });
        expect(evaluateQuorumProgress(settled, 5, 3).state).toBe('pending');
      }
    }
  });

  it('stays pending for any 2+1 split regardless of which endpoints answered first', () => {
    for (const order of permutations(ids)) {
      const settled: QuorumVote[] = [];
      for (const id of order) {
        settled.push({ endpointId: id, normalized: votes[id] });
        const counts: Record<string, number> = {};
        settled.forEach(
          (v) =>
            (counts[v.normalized as string] =
              (counts[v.normalized as string] ?? 0) + 1),
        );
        const largest = Math.max(...Object.values(counts));
        let expected = 'pending';

        if (largest >= 3) {
          expected = 'success';
        } else if (largest + (5 - settled.length) >= 3) {
          expected = 'pending';
        } else {
          expected = 'failed';
        }
        expect(evaluateQuorumProgress(settled, 5, 3).state).toBe(expected);
      }
    }
  });

  it('succeeds only when a group reaches quorum and reports its lowest endpoint id', () => {
    const settled: QuorumVote[] = [
      { endpointId: 'd', normalized: 'X' },
      { endpointId: 'b', normalized: 'X' },
      { endpointId: 'a', normalized: 'Y' },
    ];
    expect(evaluateQuorumProgress(settled, 5, 3).state).toBe('pending');
    settled.push({ endpointId: 'e', normalized: 'X' });
    expect(evaluateQuorumProgress(settled, 5, 3)).toEqual({
      state: 'success',
      winnerFirstEndpointId: 'b',
    });
  });

  it('fails only when the largest group plus remaining votes cannot reach quorum', () => {
    const settled: QuorumVote[] = [
      { endpointId: 'a', normalized: 'X' },
      { endpointId: 'b', normalized: 'Y' },
      { endpointId: 'c', normalized: 'Z' },
    ];
    expect(evaluateQuorumProgress(settled, 5, 3).state).toBe('pending');
    settled.push({ endpointId: 'd', normalized: 'W' });
    expect(evaluateQuorumProgress(settled, 5, 3).state).toBe('failed');
  });

  it('treats unusable outcomes as consumed votes', () => {
    const settled: QuorumVote[] = [
      { endpointId: 'a', normalized: 'X' },
      { endpointId: 'b' },
      { endpointId: 'c' },
    ];
    expect(evaluateQuorumProgress(settled, 5, 3).state).toBe('pending');
    settled.push({ endpointId: 'd' });
    expect(evaluateQuorumProgress(settled, 5, 3).state).toBe('failed');
  });
});

describe('evaluateQuorumProgress regression: request #48 topology', () => {
  const settled: QuorumVote[] = [
    { endpointId: '5', normalized: 'N' },
    { endpointId: '11', normalized: 'N' },
    { endpointId: '12', normalized: 'N' },
    { endpointId: '2', normalized: 'M' },
  ];

  it('succeeds with quorum 3 of 5 for three identical, one differing and one pending endpoint', () => {
    expect(evaluateQuorumProgress(settled, 5, 3)).toEqual({
      state: 'success',
      winnerFirstEndpointId: '11',
    });
  });

  it('fails early with quorum 5 of 5, which is what listener "binance" was configured with', () => {
    expect(evaluateQuorumProgress(settled, 5, 5)).toEqual({ state: 'failed' });
  });
});
