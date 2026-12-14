import { canonicalJson, type ConsensusContext } from '@quorum-gate/core';
import { BscBlockHeightConsensusStrategy } from './bsc-block-height-consensus';
import { BscRpcHandler } from './bsc-rpc-handler';

describe('BSC block height consensus', () => {
  const strategy = new BscBlockHeightConsensusStrategy();
  const response = (endpointId: string, result: unknown) => {
    const original = JSON.stringify({ jsonrpc: '2.0', id: 1, result });
    return { endpointId, original, normalized: canonicalJson(original) };
  };
  const evaluate = (values: unknown[], options: Partial<ConsensusContext> = {}) =>
    strategy.evaluate({
      responses: values.map((value, index) => response(String(index), value)),
      requiredQuorum: 3, totalEndpoints: 5, remainingEndpoints: 0, finished: true,
      ...options,
    });

  it.each([
    [['0xa', '0xa', '0xa', '0xa', '0xa'], '0xa', 5],
    [['0x844e7ed', '0x844e7ed', '0x844e7ec', '0x844e7ec', '0x844e7eb'], '0x844e7ec', 4],
    [['0x1', '0x2', '0x3', '0x4', '0x5'], '0x3', 3],
    [['0xffffffffffffffff', '0x4', '0x3', '0x2', '0x1'], '0x3', 3],
    [['0x0', '0x4', '0x3', '0x2', '0x1'], '0x2', 3],
    [['0x10', '0xf', '0x9', '0x2', '0x1'], '0x9', 3],
    [['0x20000000000003', '0x20000000000002', '0x20000000000001', '0x2', '0x1'], '0x20000000000001', 3],
  ])('selects quorum-supported height from %j', (values, selectedHeight, supportingEndpoints) => {
    const decision = evaluate(values);
    expect(decision.state).toBe('accepted');
    expect(decision.diagnostics).toMatchObject({ selectedHeight, supportingEndpoints });
  });

  it('waits for all endpoints and rejects early only when quorum is impossible', () => {
    expect(evaluate(['0x1', '0x2', '0x3'], { remainingEndpoints: 2, finished: false }).state).toBe('pending');
    expect(evaluate(['0x1', '0x2'], { remainingEndpoints: 0, finished: true }).state).toBe('rejected');
    expect(evaluate(['0x1'], { remainingEndpoints: 1, finished: false }).state).toBe('rejected');
    expect(evaluate(['0x1', '0x2', '0x3'], { remainingEndpoints: 2, finished: true }).state).toBe('accepted');
  });

  it('is independent of arrival order and breaks height ties by endpoint ID', () => {
    const responses = [
      response('z', '0x10'), response('b', '0xf'), response('a', '0xf'),
      response('d', '0x1'), response('c', '0x2'),
    ];
    const context: ConsensusContext = { responses, requiredQuorum: 3, totalEndpoints: 5, remainingEndpoints: 0, finished: true };
    const first = strategy.evaluate(context);
    const second = strategy.evaluate({ ...context, responses: [...responses].reverse() });
    expect(first).toEqual(second);
    expect(first).toMatchObject({ state: 'accepted', endpointId: 'a', diagnostics: { selectedHeight: '0xf', supportingEndpoints: 3 } });
  });

  it('excludes malformed quantities and JSON-RPC errors from votes', () => {
    const error = '{"jsonrpc":"2.0","id":1,"error":{"code":-1,"message":"error"}}';
    const responses = [response('a', '0x1'), response('b', '0x01'), response('c', '1'),
      { endpointId: 'd', original: error, normalized: canonicalJson(error) }, response('e', null)];
    expect(strategy.evaluate({ responses, requiredQuorum: 3, totalEndpoints: 5, remainingEndpoints: 0, finished: true }))
      .toMatchObject({ state: 'rejected', validResponses: 1 });
    const handler = new BscRpcHandler();
    const request = { jsonrpc: '2.0' as const, method: 'eth_blockNumber', id: 1 };
    for (const value of ['0x', '0X1', '0x00', '0x01', '0x-1', '0xg', '1', -1, null]) {
      expect(() => handler.validateResponse(response('a', value).original, request)).toThrow();
    }
    expect(() => handler.validateResponse(error, request)).toThrow();
    expect(handler.consensusStrategy(request)?.id).toBe('bsc-block-height');
    expect(handler.consensusStrategy({ ...request, method: 'eth_getBlockByNumber' })).toBeUndefined();
  });
});
