import {
  BlockchainHandlerRegistry,
  JsonRpcError,
} from '@quorum-gate/blockchain';
import { canonicalJson } from '@quorum-gate/core';
import { BscRpcHandler, supportedBscMethods } from './bsc-rpc-handler';

describe('BSC JSON-RPC handler', () => {
  const handler = new BscRpcHandler();

  it('accepts approved read-only methods and preserves request parameters', () => {
    const request = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_getBalance","params":["0xabc","latest"],"id":"q"}',
    );
    expect(request).toEqual({
      jsonrpc: '2.0',
      method: 'eth_getBalance',
      params: ['0xabc', 'latest'],
      id: 'q',
    });
    expect(handler.identifyMethod(request)).toBe('eth_getBalance');
    expect(supportedBscMethods()).toContain('eth_getBalance');
  });

  it('rejects notifications, batches, malformed requests, and state-changing methods', () => {
    for (const body of [
      '{"jsonrpc":"2.0","method":"eth_chainId"}',
      '[{"jsonrpc":"2.0","method":"eth_chainId","id":1}]',
      '{"jsonrpc":"1.0","method":"eth_chainId","id":1}',
      '{"jsonrpc":"2.0","method":"eth_sendRawTransaction","params":["0x00"],"id":1}',
      '{"jsonrpc":"2.0","method":"eth_chainId","params":{},"id":1}',
    ]) {
      expect(() => handler.validateRequest(body)).toThrow(JsonRpcError);
    }
  });

  it('limits account state to latest without rewriting parameters', () => {
    for (const method of [
      'eth_getBalance',
      'eth_getTransactionCount',
      'eth_getCode',
      'eth_getStorageAt',
    ]) {
      const base = method === 'eth_getStorageAt' ? ['0xabc', '0x0'] : ['0xabc'];
      for (const tag of [
        '0x1',
        'earliest',
        'pending',
        'safe',
        'finalized',
        null,
        { blockNumber: '0x1' },
        { blockHash: `0x${'00'.repeat(32)}` },
      ]) {
        expect(() =>
          handler.validateParsedRequest({
            jsonrpc: '2.0',
            id: 1,
            method,
            params: [...base, tag],
          }),
        ).toThrow('latest state only');
      }
      for (const params of [base, [...base, 'latest']]) {
        expect(
          handler.validateParsedRequest({
            jsonrpc: '2.0',
            id: 1,
            method,
            params,
          }).params,
        ).toEqual(params);
      }
    }
  });

  it('keeps exploratory and excluded methods out of production', () => {
    for (const method of [
      'eth_call',
      'eth_estimateGas',
      'eth_gasPrice',
      'eth_getBlockReceipts',
      'net_version',
      'eth_getProof',
      'eth_getUncleByBlockHashAndIndex',
      'net_listening',
      'web3_clientVersion',
    ]) {
      const request = { jsonrpc: '2.0', id: 1, method, params: [] };
      expect(() => handler.validateParsedRequest(request)).toThrow(
        'Method not supported',
      );
    }
    for (const method of [
      'eth_call',
      'eth_estimateGas',
      'eth_gasPrice',
      'eth_getBlockReceipts',
      'net_version',
    ]) {
      expect(
        handler.validatePlaygroundRequest({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: [],
        }).method,
      ).toBe(method);
    }
  });

  it('rejects pending block and log requests', () => {
    for (const [method, params] of [
      ['eth_getBlockByNumber', ['pending', false]],
      ['eth_getBlockTransactionCountByNumber', ['pending']],
      ['eth_getTransactionByBlockNumberAndIndex', ['pending', '0x0']],
      ['eth_getLogs', [{ fromBlock: 'pending' }]],
      ['eth_getLogs', [{ toBlock: 'pending' }]],
    ] as const) {
      expect(() =>
        handler.validateParsedRequest({
          jsonrpc: '2.0',
          id: 1,
          method,
          params,
        }),
      ).toThrow('Pending-state queries');
    }
    for (const method of ['eth_call', 'eth_estimateGas']) {
      expect(() =>
        handler.validatePlaygroundRequest({
          jsonrpc: '2.0',
          id: 1,
          method,
          params: [{}, 'pending'],
        }),
      ).toThrow('latest state only');
    }
  });

  it('rejects upstream ID mismatches and invalid response structures', () => {
    const request = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_chainId","id":3}',
    );
    for (const body of [
      '{"jsonrpc":"2.0","id":4,"result":"0x38"}',
      '{"jsonrpc":"1.0","id":3,"result":"0x38"}',
      '{"jsonrpc":"2.0","id":3,"result":"0x38","error":{"code":-1,"message":"bad"}}',
      '{"jsonrpc":"2.0","id":3,"error":{"code":"bad","message":"bad"}}',
      '{"jsonrpc":"2.0","id":3,"result":9007199254740992}',
    ]) {
      expect(() => handler.validateResponse(body, request)).toThrow();
    }
  });

  it('returns a valid response without normalizing its content', () => {
    const request = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_getTransactionReceipt","params":["0xabc"],"id":8}',
    );
    const body =
      '{ "jsonrpc": "2.0", "id": 8, "result": { "status": "0x1", "extra": true } }';
    const response = handler.validateResponse(body, request);
    expect(response.result).toEqual({ status: '0x1', extra: true });
    expect(handler.normalizationRules(request)).toEqual([]);
  });

  it('supports eth_syncing with only an empty parameters array', () => {
    expect(supportedBscMethods()).toContain('eth_syncing');
    for (const body of [
      '{"jsonrpc":"2.0","method":"eth_syncing","params":[],"id":1}',
      '{"jsonrpc":"2.0","method":"eth_syncing","id":1}',
    ]) {
      expect(handler.validateRequest(body).method).toBe('eth_syncing');
    }
    for (const body of [
      '{"jsonrpc":"2.0","method":"eth_syncing","params":["latest"],"id":1}',
      '{"jsonrpc":"2.0","method":"eth_syncing","params":{},"id":1}',
    ]) {
      expect(() => handler.validateRequest(body)).toThrow(JsonRpcError);
    }
  });

  it('accepts false and synchronization status objects for eth_syncing without altering them', () => {
    const request = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_syncing","params":[],"id":5}',
    );
    expect(
      handler.validateResponse(
        '{"jsonrpc":"2.0","id":5,"result":false}',
        request,
      ).result,
    ).toBe(false);
    const status =
      '{"jsonrpc":"2.0","id":5,"result":{"startingBlock":"0x0","currentBlock":"0x10","highestBlock":"0x20","pulledStates":"0x1"}}';
    expect(handler.validateResponse(status, request).result).toEqual({
      startingBlock: '0x0',
      currentBlock: '0x10',
      highestBlock: '0x20',
      pulledStates: '0x1',
    });
    expect(handler.normalizationRules(request)).toEqual([]);
    expect(
      canonicalJson(status) ===
        canonicalJson(status.replace('"0x10"', '"0x11"')),
    ).toBe(false);
    expect(
      canonicalJson('{"jsonrpc":"2.0","id":5,"result":false}') ===
        canonicalJson(status),
    ).toBe(false);
  });

  it('rejects invalid eth_syncing results', () => {
    const request = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_syncing","id":5}',
    );
    for (const result of [
      'true',
      'null',
      '"0x0"',
      '[]',
      '{}',
      '{"startingBlock":"0x0","currentBlock":"0x1"}',
      '{"startingBlock":"0x0","currentBlock":"1","highestBlock":"0x2"}',
      '{"startingBlock":"0x0","currentBlock":"0x01","highestBlock":"0x2"}',
      '{"startingBlock":0,"currentBlock":1,"highestBlock":2}',
    ]) {
      expect(() =>
        handler.validateResponse(
          `{"jsonrpc":"2.0","id":5,"result":${result}}`,
          request,
        ),
      ).toThrow('invalid eth_syncing result');
    }
  });

  describe('BSC block `size` normalization', () => {
    const requestFull = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_getBlockByNumber","params":["0x1b4",true],"id":1}',
    );
    const requestHashesOnly = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_getBlockByNumber","params":["0x1b4",false],"id":1}',
    );
    const requestByHash = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_getBlockByHash","params":["0xblockhash",true],"id":1}',
    );
    const unrelatedRequest = handler.validateRequest(
      '{"jsonrpc":"2.0","method":"eth_getTransactionReceipt","params":["0xabc"],"id":1}',
    );

    const baseBlock = {
      number: '0x1b4',
      hash: '0xblockhash',
      parentHash: '0xparenthash',
      stateRoot: '0xstateroot',
      timestamp: '0x5f5e100',
      transactions: ['0xtx1', '0xtx2'],
    };

    function blockResponse(
      size: string,
      overrides: Record<string, unknown> = {},
    ) {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { ...baseBlock, ...overrides, size },
      });
    }

    it('declares an exact result.size exclusion rule for both block methods', () => {
      for (const request of [requestFull, requestHashesOnly, requestByHash]) {
        expect(handler.normalizationRules(request)).toEqual([
          { path: ['result', 'size'], replacement: undefined },
        ]);
      }
    });

    it('leaves unrelated RPC methods unaffected', () => {
      expect(handler.normalizationRules(unrelatedRequest)).toEqual([]);
    });

    it('reaches agreement regardless of transaction representation and size magnitude (regression fixtures)', () => {
      // Observed provider discrepancies ranged from a single byte to hundreds
      // of thousands of bytes, for both full transactions and hash-only
      // requests of the same historical block.
      for (const request of [requestFull, requestHashesOnly]) {
        const rules = handler.normalizationRules(request);
        const oneByte = blockResponse('0x1');
        const anotherByte = blockResponse('0x2');
        const hugeDifference = blockResponse('0x30450');
        expect(canonicalJson(oneByte, rules)).toBe(
          canonicalJson(anotherByte, rules),
        );
        expect(canonicalJson(oneByte, rules)).toBe(
          canonicalJson(hugeDifference, rules),
        );
      }
    });

    it('preserves strict equality for every other block property', () => {
      const rules = handler.normalizationRules(requestFull);
      const base = blockResponse('0x1');
      const variants = [
        blockResponse('0x1', { hash: '0xdifferenthash' }),
        blockResponse('0x1', { parentHash: '0xdifferentparent' }),
        blockResponse('0x1', { stateRoot: '0xdifferentstateroot' }),
        blockResponse('0x1', { timestamp: '0x5f5e101' }),
        blockResponse('0x1', { transactions: ['0xtx2', '0xtx1'] }),
        blockResponse('0x1', { transactions: ['0xtx1', '0xtx3'] }),
      ];
      for (const variant of variants) {
        expect(canonicalJson(base, rules)).not.toBe(
          canonicalJson(variant, rules),
        );
      }
    });

    it('does not recursively exclude nested properties named size', () => {
      const rules = handler.normalizationRules(requestFull);
      const nested = (transactionSize: string) =>
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: {
            ...baseBlock,
            size: '0x1',
            transactions: [{ hash: '0xtx1', size: transactionSize }],
          },
        });
      expect(canonicalJson(nested('0xaa'), rules)).not.toBe(
        canonicalJson(nested('0xbb'), rules),
      );
    });

    it('handles null block results and JSON-RPC error responses safely', () => {
      const rules = handler.normalizationRules(requestFull);
      const nullResult = '{"jsonrpc":"2.0","id":1,"result":null}';
      const errorResponse =
        '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"block not found"}}';
      const otherError =
        '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"different"}}';
      expect(() => canonicalJson(nullResult, rules)).not.toThrow();
      expect(() => canonicalJson(errorResponse, rules)).not.toThrow();
      expect(canonicalJson(errorResponse, rules)).not.toBe(
        canonicalJson(otherError, rules),
      );
    });

    it('preserves the original response, including its size value, while normalizing deterministically and idempotently', () => {
      const rules = handler.normalizationRules(requestFull);
      const original = blockResponse('0x1');
      const snapshot = JSON.parse(original);
      const validated = handler.validateResponse(original, requestFull);
      expect((validated.result as Record<string, unknown>)['size']).toBe('0x1');
      expect(JSON.parse(original)).toEqual(snapshot);
      const normalizedOnce = canonicalJson(original, rules);
      expect(JSON.parse(original)).toEqual(snapshot);
      const normalizedTwice = canonicalJson(
        JSON.stringify(JSON.parse(normalizedOnce)),
        rules,
      );
      expect(normalizedOnce).toBe(normalizedTwice);
      expect(normalizedOnce).not.toContain('"size"');
    });

    it('enforces the configured quorum threshold is unaffected by this rule', () => {
      const rules = handler.normalizationRules(requestFull);
      expect(canonicalJson(blockResponse('0x1'), rules)).toBe(
        canonicalJson(blockResponse('0x30450'), rules),
      );
      expect(handler.consensusStrategy?.(requestFull)).toBeUndefined();
    });
  });

  it('registers handlers by chain identifier and generates protocol-compatible errors', () => {
    const registry = new BlockchainHandlerRegistry();
    registry.register(handler);
    expect(registry.get('bsc')).toBe(handler);
    expect(registry.list().map(({ chainId }) => chainId)).toEqual(['bsc']);
    expect(registry.get('ethereum')).toBeUndefined();
    expect(handler.createErrorResponse(2, -32001, 'Quorum failed')).toEqual({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32001, message: 'Quorum failed' },
    });
    expect(() => registry.register(handler)).toThrow('already registered');
  });
});
