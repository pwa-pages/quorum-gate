import {
  BlockchainHandlerRegistry,
  JsonRpcError,
  type BlockchainRpcHandler,
} from './blockchain';

describe('blockchain contracts', () => {
  it('registers chain-independent handlers and rejects duplicate identifiers', () => {
    const handler: BlockchainRpcHandler = {
      chainId: 'example',
      name: 'Example',
      supportedMethods: () => [],
      identifyMethod: (request) => request.method,
      validateRequest: () => ({ jsonrpc: '2.0', method: 'test', id: 1 }),
      validateResponse: () => ({ jsonrpc: '2.0', id: 1, result: null }),
      normalizationRules: () => [],
      createErrorResponse: (id, code, message, data) => ({
        jsonrpc: '2.0',
        id,
        error: { code, message, ...(data === undefined ? {} : { data }) },
      }),
    };
    const registry = new BlockchainHandlerRegistry();
    registry.register(handler);
    expect(registry.get('example')).toBe(handler);
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.list()).toEqual([handler]);
    expect(() => registry.register(handler)).toThrow(
      'Blockchain handler "example" is already registered',
    );
  });

  it('preserves JSON-RPC error details and defaults', () => {
    const error = new JsonRpcError(-32601, 'Method not supported', 'data', 2);
    expect(error).toMatchObject({
      name: 'JsonRpcError',
      message: 'Method not supported',
      code: -32601,
      data: 'data',
      id: 2,
    });
    expect(new JsonRpcError(-32600, 'Invalid Request').id).toBeNull();
  });
});
