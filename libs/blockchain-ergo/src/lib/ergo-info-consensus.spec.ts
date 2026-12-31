import { ERGO_INFO_MAX_HEIGHT_LAG, QuorumRelativeMinimumStrategy, ergoConsensusStrategy } from './ergo-info-consensus';
import { ERGO_API_OPERATIONS } from './ergo-api-catalogue';

describe('quorum-relative minimum', () => {
  const strategy = new QuorumRelativeMinimumStrategy('test', ERGO_INFO_MAX_HEIGHT_LAG);
  const evaluate = (values: Array<string | undefined>, quorum: number, finished = true) => strategy.evaluate({
    responses: values.flatMap((height, index) => height === undefined ? [] : [{
      endpointId: String(index),
      original: `{"fullHeight":${height},"difficulty":9223372036854775807}`,
      normalized: '',
    }]),
    requiredQuorum: quorum,
    totalEndpoints: values.length,
    remainingEndpoints: finished ? 0 : values.filter((value) => value === undefined).length,
    finished,
  });

  it.each([
    [['100', '101', '101'], '101', '100'],
    [['100', '101', '102'], '101', '100'],
    [['100', '102', '102'], '102', '100'],
    [['100', '103', '103'], '103', '103'],
    [['100', '105', '106'], '105', '105'],
    [['50', '100', '101'], '100', '100'],
    [['100', '101', '999'], '101', '100'],
    [['50', '50', '100'], '50', '50'],
    [['100', '200', '300'], '200', '200'],
    [['100', '101', undefined], '100', '100'],
  ])('selects by quorum reference for %j', (values, referenceHeight, selectedHeight) => {
    expect(evaluate(values, 2)).toMatchObject({
      state: 'accepted', diagnostics: { referenceHeight, selectedHeight, heightTolerance: '2' },
    });
  });

  it('uses the inclusive boundary and reports signed deficits and eligibility', () => {
    expect(evaluate(['97', '98', '100', '101', '999'], 3)).toMatchObject({
      state: 'accepted', endpointId: '1', supportingEndpoints: ['1', '2', '3', '4'],
      diagnostics: {
        referenceHeight: '100', minimumAcceptableHeight: '98', selectedHeight: '98',
        heightDeficits: { '0': '3', '1': '2', '2': '0', '3': '-1', '4': '-899' },
        includedEndpoints: ['1', '2', '3', '4'], excludedEndpoints: ['0'],
      },
    });
    expect(evaluate(['0', '1', '2'], 2)).toMatchObject({
      state: 'accepted', endpointId: '0', diagnostics: { minimumAcceptableHeight: '-1' },
    });
  });

  it('supports configurable tolerances and arbitrary quorum sizes', () => {
    const strict = new QuorumRelativeMinimumStrategy('test', 0);
    const responses = ['100', '101', '102'].map((height, index) => ({
      endpointId: String(index), original: `{"fullHeight":${height}}`, normalized: '',
    }));
    const context = { responses, requiredQuorum: 2, totalEndpoints: 3, remainingEndpoints: 0, finished: true };
    expect(strict.evaluate(context)).toMatchObject({ state: 'accepted', endpointId: '1' });
    expect(() => new QuorumRelativeMinimumStrategy('test', -1)).toThrow();
    expect(evaluate(['0', '98', '100', '101', '999'], 4))
      .toMatchObject({ state: 'accepted', endpointId: '1', diagnostics: { referenceHeight: '98' } });
    expect(evaluate(['4'], 1)).toMatchObject({ state: 'accepted', endpointId: '0' });
    expect(evaluate(['4', '4', '4'], 3)).toMatchObject({
      state: 'accepted', endpointId: '0', supportingEndpoints: ['0', '1', '2'],
    });
  });

  it('rejects insufficient responses and waits for every provider', () => {
    expect(evaluate(['100', undefined, undefined], 2)).toMatchObject({ state: 'rejected', validResponses: 1 });
    expect(evaluate(['100', undefined, undefined], 2, false).state).toBe('pending');
    expect(evaluate(['100', '101', undefined], 2, false).state).toBe('pending');
  });

  it('preserves precision for large heights and huge exponents', () => {
    expect(evaluate(['9007199254740991', '9007199254740993', '9007199254740994'], 2))
      .toMatchObject({ endpointId: '0', diagnostics: { referenceHeight: '9007199254740993', selectedHeight: '9007199254740991' } });
    expect(evaluate(['1e1000000000', '2e1000000000', '3e1000000000'], 2))
      .toMatchObject({ endpointId: '1', diagnostics: {
        referenceHeight: '2e1000000000', minimumAcceptableHeight: '2e1000000000 - 2',
        heightDeficits: { '0': '2e1000000000 - 1e1000000000', '1': '0', '2': '2e1000000000 - 3e1000000000' },
      } });
    const high = BigInt(`1${'0'.repeat(5000)}`);
    expect(evaluate([(high - BigInt(2)).toString(), `1e5000`, `1e5000`], 2))
      .toMatchObject({ state: 'accepted', endpointId: '0' });
    expect(evaluate([(high - BigInt(3)).toString(), `1e5000`, `1e5000`], 2))
      .toMatchObject({ state: 'accepted', endpointId: '1' });
  });

  it('matches exact arithmetic for varied provider sets', () => {
    let seed = 7;
    for (let iteration = 0; iteration < 300; iteration++) {
      const values = Array.from({ length: 5 }, () => {
        seed = (seed * 48271) % 2147483647;
        return seed % 50;
      });

      const sorted = [...values].sort((a, b) => b - a);
      const reference = sorted[2];
      const expected = Math.min(...values.filter((value) => value >= reference - 2));
      expect(evaluate(values.map(String), 3).diagnostics?.['selectedHeight']).toBe(String(expected));
    }
  });

  it('applies different tolerance values without affecting the algorithm', () => {
    const responses = ['100', '104', '105'].map((height, index) => ({
      endpointId: String(index), original: `{"fullHeight":${height}}`, normalized: '',
    }));
    const context = { responses, requiredQuorum: 2, totalEndpoints: 3, remainingEndpoints: 0, finished: true };
    expect(new QuorumRelativeMinimumStrategy('test', 3).evaluate(context)).toMatchObject({ endpointId: '1' });
    expect(new QuorumRelativeMinimumStrategy('test', 4).evaluate(context)).toMatchObject({ endpointId: '0' });
  });

  it('rejects missing, negative, fractional and nonnumeric heights', () => {
    const responses = ['{}', '{"fullHeight":-1}', '{"fullHeight":1.5}', '{"fullHeight":"1"}', '{"fullHeight":null}']
      .map((original, index) => ({ endpointId: String(index), original, normalized: '' }));
    expect(strategy.evaluate({ responses, requiredQuorum: 3, totalEndpoints: 5, remainingEndpoints: 0, finished: true }))
      .toMatchObject({ state: 'rejected', validResponses: 0, diagnostics: { invalidEndpoints: ['0', '1', '2', '3', '4'] } });
    expect(evaluate(['1e2', '100.0', '1.001e2'], 2))
      .toMatchObject({ state: 'accepted', validResponses: 2, diagnostics: { selectedHeight: '100' } });
  });

  it('uses deterministic provider ids independently of arrival order', () => {
    const responses = ['z', 'a', 'b'].map((endpointId) => ({
      endpointId, original: '{"fullHeight":100}', normalized: '',
    }));
    const context = { responses, requiredQuorum: 2, totalEndpoints: 3, remainingEndpoints: 0, finished: true };
    const first = strategy.evaluate(context);
    expect(first).toMatchObject({ state: 'accepted', endpointId: 'a', supportingEndpoints: ['a', 'b', 'z'] });
    expect(strategy.evaluate({ ...context, responses: [...responses].reverse() })).toEqual(first);
  });

  it('uses the Ergo catalogue strategy and chain-specific tolerance', () => {
    const operation = ERGO_API_OPERATIONS.find((item) => item.path === '/info');
    expect(operation).toBeDefined();
    if (!operation) {throw new Error('Missing Ergo info operation');}
    expect(ergoConsensusStrategy(operation).id).toBe('ergo-quorum-relative-minimum');
  });
});
