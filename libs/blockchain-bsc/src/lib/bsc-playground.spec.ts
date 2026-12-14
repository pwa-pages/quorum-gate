import {
  bscPlaygroundTestCases,
  BSC_PLAYGROUND_METHOD_ALLOWLIST,
} from './bsc-playground';

describe('BSC playground discovery requests', () => {
  it('keeps the complete catalogue independent of discovery state', () => {
    const before = bscPlaygroundTestCases({ referenceHeight: 0 });
    const successful = bscPlaygroundTestCases({
      referenceHeight: 123,
      blockHash: `0x${'ab'.repeat(32)}`,
      transactionHash: `0x${'cd'.repeat(32)}`,
      transactionIndex: 7,
      accountAddress: `0x${'11'.repeat(20)}`,
      contractAddress: `0x${'22'.repeat(20)}`,
    });
    const failed = bscPlaygroundTestCases({ referenceHeight: 0 });

    const identity = (cases: typeof before) =>
      cases.map((testCase) => `${testCase.id}:${testCase.method}`);

    expect(identity(before)).toEqual(identity(successful));
    expect(identity(before)).toEqual(identity(failed));
    expect(before).toHaveLength(34);
  });

  it('uses discovered block, transaction, account and contract data', () => {
    const cases = bscPlaygroundTestCases({
      referenceHeight: 123,
      blockHash: `0x${'ab'.repeat(32)}`,
      transactionHash: `0x${'cd'.repeat(32)}`,
      transactionIndex: 7,
      accountAddress: `0x${'11'.repeat(20)}`,
      contractAddress: `0x${'22'.repeat(20)}`,
      transactionCount: 9,
      recentHeight: 990,
      recentBlockHash: `0x${'ee'.repeat(32)}`,
      recentLogAddress: `0x${'33'.repeat(20)}`,
      recentLogTopic: `0x${'44'.repeat(32)}`,
      recentEmptyTopic: `0x${'00'.repeat(32)}`,
    });

    const requestFor = (id: string) =>
      cases.find((testCase) => testCase.id === id)?.request;

    expect(requestFor('historical-block-full')?.params).toEqual(['0x7b', true]);
    expect(requestFor('historical-block-by-hash')?.params?.[0]).toBe(
      `0x${'ab'.repeat(32)}`,
    );
    expect(requestFor('transaction-by-hash')?.params?.[0]).toBe(
      `0x${'cd'.repeat(32)}`,
    );
    expect(requestFor('transaction-receipt')?.params?.[0]).toBe(
      `0x${'cd'.repeat(32)}`,
    );
    expect(requestFor('latest-balance')?.params).toEqual([
      `0x${'11'.repeat(20)}`,
      'latest',
    ]);
    expect(requestFor('latest-transaction-count')?.params).toEqual([
      `0x${'11'.repeat(20)}`,
      'latest',
    ]);
    expect(requestFor('latest-contract-code')?.params).toEqual([
      `0x${'22'.repeat(20)}`,
      'latest',
    ]);
    expect(requestFor('latest-contract-storage-slot-zero')?.params).toEqual([
      `0x${'22'.repeat(20)}`,
      '0x0',
      'latest',
    ]);
    expect(requestFor('historical-balance')).toBeUndefined();
    expect(requestFor('historical-transaction-count')).toBeUndefined();
    expect(requestFor('contract-code')).toBeUndefined();
    expect(requestFor('contract-storage-slot-zero')).toBeUndefined();
    expect(requestFor('historical-logs')).toBeUndefined();
    expect(requestFor('latest-block-hashes')?.params).toEqual([
      'latest',
      false,
    ]);
    expect(requestFor('latest-block-full')?.params).toEqual(['latest', true]);
    expect(requestFor('block-receipts')?.params).toEqual(['0x7b']);
    expect(requestFor('out-of-range-block-hash-index')?.params).toEqual([
      `0x${'ab'.repeat(32)}`,
      '0x9',
    ]);
    expect(requestFor('out-of-range-block-number-index')?.params).toEqual([
      '0x7b',
      '0x9',
    ]);
    expect(requestFor('recent-logs')?.params).toEqual([
      { fromBlock: '0x3de', toBlock: '0x3de' },
    ]);
    expect(requestFor('recent-logs-range')?.params).toEqual([
      { fromBlock: '0x3dc', toBlock: '0x3de' },
    ]);
    expect(requestFor('recent-logs-block-hash')?.params).toEqual([
      { blockHash: `0x${'ee'.repeat(32)}` },
    ]);
    expect(requestFor('recent-logs-address-topic')?.params).toEqual([
      {
        fromBlock: '0x3de',
        toBlock: '0x3de',
        address: `0x${'33'.repeat(20)}`,
        topics: [`0x${'44'.repeat(32)}`],
      },
    ]);
    expect(requestFor('recent-logs-empty')?.params).toEqual([
      {
        fromBlock: '0x3de',
        toBlock: '0x3de',
        topics: [`0x${'00'.repeat(32)}`],
      },
    ]);
    expect(requestFor('estimate-gas')?.params).toEqual([
      {
        from: `0x${'11'.repeat(20)}`,
        to: `0x${'11'.repeat(20)}`,
        value: '0x0',
      },
    ]);
    expect(requestFor('latest-contract-call')?.params?.[1]).toBe('latest');
  });

  it('keeps the allowlist limited to non-destructive read methods', () => {
    for (const method of [
      'eth_sendRawTransaction',
      'eth_feeHistory',
      'eth_maxPriorityFeePerGas',
      'eth_getProof',
      'eth_getUncleByBlockHashAndIndex',
      'web3_clientVersion',
      'eth_newFilter',
      'eth_subscribe',
      'debug_traceTransaction',
    ]) {
      expect(BSC_PLAYGROUND_METHOD_ALLOWLIST.has(method)).toBe(false);
    }
  });

  it('does not make data-dependent cases available without verified discovery', () => {
    const cases = bscPlaygroundTestCases({ referenceHeight: 123 });
    for (const id of [
      'nonexistent-block-number',
      'recent-logs',
      'recent-logs-empty',
      'recent-logs-range',
      'recent-logs-block-hash',
      'recent-logs-address-topic',
      'out-of-range-block-hash-index',
      'out-of-range-block-number-index',
      'estimate-gas',
    ]) {
      expect(
        cases.find((testCase) => testCase.id === id)?.unavailableReason,
      ).toBeTruthy();
    }
  });

  it('uses the discovered current height for a stable, valid future block quantity', () => {
    const generate = (currentHeight: number) =>
      bscPlaygroundTestCases({ referenceHeight: 700, currentHeight }).find(
        (testCase) => testCase.id === 'nonexistent-block-number',
      );
    const initial = generate(1_000);
    expect(initial?.unavailableReason).toBeUndefined();
    expect(initial?.request.params).toEqual(['0xf4628', false]);
    expect(generate(1_005)?.request.params).toEqual(['0xf462d', false]);
    expect(initial?.request.params).toEqual(['0xf4628', false]);
    expect(generate(0)?.request.params).toEqual(['0xf4240', false]);
    for (const height of [-1, 0.5, Number.MAX_SAFE_INTEGER, Infinity]) {
      expect(generate(height)?.unavailableReason).toBeTruthy();
    }
  });
});
