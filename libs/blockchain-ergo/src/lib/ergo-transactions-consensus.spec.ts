import { canonicalLosslessJson } from '@quorum-gate/core';
import { ERGO_API_OPERATIONS } from './ergo-api-catalogue';
import { ergoConsensusStrategy } from './ergo-info-consensus';
import { ErgoTransactionCountStrategy, ErgoTransactionPageStrategy } from './ergo-transactions-consensus';

const response = (endpointId: string, original: string, status = 200) => ({
  endpointId, original, normalized: `${status}:${canonicalLosslessJson(original)}`,
});
const evaluate = (bodies: string[], quorum: number, finished = true) =>
  new ErgoTransactionCountStrategy().evaluate({
    responses: bodies.map((body, index) => response(String(index), body)),
    requiredQuorum: quorum, totalEndpoints: bodies.length, remainingEndpoints: finished ? 0 : 1, finished,
  });
const count = (total: string) => `{"items":[],"total":${total}}`;

describe('Ergo transaction consensus', () => {
  it.each([
    [['2863', '2872', '2875'], 2, '2875'],
    [['2863', '2872', '99999'], 2, '2872'],
    [['2863', '2872', '2972'], 2, '2972'],
    [['2863', '2872', '2973'], 2, '2872'],
    [['1', '101'], 2, '101'],
    [['0', '1', '100'], 3, '100'],
    [['0', '100', '200', '300', '99999'], 3, '300'],
    [['9007199254740990', '9007199254740991'], 2, '9007199254740991'],
  ])('selects a bounded total from %j at quorum %i', (values, quorum, selected) => {
    expect(evaluate(values.map(count), quorum)).toMatchObject({
      state: 'accepted', diagnostics: { selectedTotal: selected, countTolerance: '100' },
    });
  });

  it('waits for collection and rejects insufficient matching valid responses', () => {
    expect(evaluate([count('1'), count('2')], 2, false).state).toBe('pending');
    expect(evaluate([count('1'), '{"items":[1],"total":2}', '{"items":[],"total":3,"other":true}'], 2))
      .toMatchObject({ state: 'rejected', validResponses: 2, diagnostics: { invalidEndpoints: ['1'] } });
    expect(evaluate([count('1'), count('999999')], 2)).toMatchObject({
      state: 'rejected', reason: 'Insufficient eligible count responses',
      diagnostics: { referenceTotal: '1', maximumAcceptableTotal: '101', excludedEndpoints: ['1'] },
    });
  });

  it('rejects invalid counts without losing numeric precision', () => {
    for (const token of ['-1', '1.1', '9007199254740992', '9007199254740991.1', '1e100', '"1"', 'null']) {
      expect(evaluate([count(token), count('2')], 2)).toMatchObject({ state: 'rejected', validResponses: 1 });
    }
    for (const token of ['1e2', '100.0', '1.00e2', '0e999999']) {
      expect(evaluate([count(token), count('100')], 2)).toMatchObject({ state: 'accepted', validResponses: 2 });
    }
    expect(evaluate(['{}', '{"total":1}', '{"total":1,"items":null}'], 2))
      .toMatchObject({ state: 'rejected', validResponses: 0 });
  });

  it('selects equal totals deterministically and preserves the original response', () => {
    const responses = [response('z', count('5')), response('a', '{ "total":5, "items":[] }')];
    const context = { responses, requiredQuorum: 2, totalEndpoints: 2, remainingEndpoints: 0, finished: true };
    const strategy = new ErgoTransactionCountStrategy();
    expect(strategy.evaluate(context)).toMatchObject({ state: 'accepted', endpointId: 'a' });
    expect(strategy.evaluate({ ...context, responses: [...responses].reverse() })).toEqual(strategy.evaluate(context));
  });

  it('requires matching status and all other fields for counts and pages', () => {
    const countStatus = new ErgoTransactionCountStrategy().evaluate({
      responses: [response('a', count('1')), response('b', count('2'), 404)],
      requiredQuorum: 2, totalEndpoints: 2, remainingEndpoints: 0, finished: true,
    });
    expect(countStatus.state).toBe('rejected');
    const strategy = new ErgoTransactionPageStrategy();
    const evaluatePage = (a: string, b: string, status = 200) => strategy.evaluate({
      responses: [response('a', a), response('b', b, status)],
      requiredQuorum: 2, totalEndpoints: 2, remainingEndpoints: 0, finished: true,
    });
    const a = '{"items":[{"value":9223372036854775807,"total":4}],"total":1}';
    expect(evaluatePage(a, '{"total":2,"items":[{"total":4,"value":9223372036854775807}]}').state).toBe('accepted');
    expect(evaluatePage('{"total":{"x":1},"items":[]}', '{"total":{"x":2},"items":[]}').state).toBe('accepted');
    expect(evaluatePage(a, a, 404).state).toBe('rejected');
    expect(evaluatePage(a, a.replace('5807', '5806')).state).toBe('rejected');
    expect(evaluatePage(a, a.replace('"total":4', '"total":5')).state).toBe('rejected');
    expect(evaluatePage('{"items":[1,2],"total":1}', '{"items":[2,1],"total":2}').state).toBe('rejected');
    expect(evaluate([count('1'), '{"items":[],"total":2,"nested":{"total":3}}'], 2).state).toBe('rejected');
  });

  it('routes omitted and explicit limits for the targeted operation', () => {
    const operation = ERGO_API_OPERATIONS.find((item) => item.operationId === 'getTxsByAddress');
    if (!operation) {throw new Error('Missing operation');}
    expect(ergoConsensusStrategy(operation, new URLSearchParams('limit=0')).id).toBe('ergo-transaction-count-selection');
    expect(ergoConsensusStrategy(operation, new URLSearchParams('limit=5')).id).toBe('ergo-transaction-page');
    expect(ergoConsensusStrategy(operation, new URLSearchParams('limit=100')).id).toBe('ergo-transaction-page');
    expect(ergoConsensusStrategy(operation, new URLSearchParams()).id).toBe('ergo-transaction-page');
    expect(ergoConsensusStrategy(operation).id).toBe('ergo-transaction-page');
    expect(ergoConsensusStrategy(operation, new URLSearchParams('limit=-1')).id).toBe('strict-equality');
    expect(ergoConsensusStrategy(operation, new URLSearchParams('limit=invalid')).id).toBe('strict-equality');
  });
});
