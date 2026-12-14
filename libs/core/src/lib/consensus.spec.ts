import { StrictEqualityConsensusStrategy } from './consensus';

describe('strict equality consensus', () => {
  const strategy = new StrictEqualityConsensusStrategy();
  const responses = [
    { endpointId: 'b', original: 'original b', normalized: 'x' },
    { endpointId: 'a', original: 'original a', normalized: 'x' },
    { endpointId: 'c', original: 'original c', normalized: 'y' },
  ];
  it('accepts a group at quorum and chooses its lowest endpoint', () => {
    expect(strategy.evaluate({ responses, requiredQuorum: 2, totalEndpoints: 3, remainingEndpoints: 0, finished: true }))
      .toMatchObject({ state: 'accepted', endpointId: 'a', supportingEndpoints: ['a', 'b'], disagreeingEndpoints: ['c'] });
  });
  it('stays pending while a quorum is possible and rejects when impossible', () => {
    const context = { responses: responses.slice(0, 1), requiredQuorum: 3, totalEndpoints: 5, remainingEndpoints: 2, finished: false };
    expect(strategy.evaluate(context).state).toBe('pending');
    expect(strategy.evaluate({ ...context, remainingEndpoints: 1 }).state).toBe('rejected');
    expect(strategy.evaluate({ ...context, finished: true }).state).toBe('rejected');
  });
});
