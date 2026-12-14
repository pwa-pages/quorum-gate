import { discoverRecentBscLogs } from './bsc-playground-discovery';

describe('recent BSC log discovery', () => {
  const hash = `0x${'ab'.repeat(32)}`;
  const address = `0x${'cd'.repeat(20)}`;
  const topic = `0x${'ef'.repeat(32)}`;

  it('searches recent blocks, verifies a matching log and checks the empty topic', async () => {
    const calls: Array<[string, unknown[]]> = [];
    const result = await discoverRecentBscLogs(1000, async (method, params) => {
      calls.push([method, params]);
      if (method === 'eth_getBlockByNumber') {
        return { hash };
      }
      const filter = params[0] as { fromBlock: string; topics?: string[] };
      if (filter.topics || filter.fromBlock === '0x3de') {
        return [];
      }
      return [{ blockHash: hash, address, topics: [topic] }];
    });

    expect(result).toEqual({
      recentHeight: 989,
      recentBlockHash: hash,
      recentLogAddress: address,
      recentLogTopic: topic,
      recentEmptyTopic: `0x${'0'.repeat(64)}`,
    });
    expect(calls[0]).toEqual(['eth_getBlockByNumber', ['0x3de', false]]);
    expect(calls[calls.length - 1]).toEqual([
      'eth_getLogs',
      [
        {
          fromBlock: '0x3dd',
          toBlock: '0x3dd',
          topics: [`0x${'0'.repeat(64)}`],
        },
      ],
    ]);
  });

  it('does not claim matches or an empty result when the provider cannot verify them', async () => {
    const result = await discoverRecentBscLogs(1000, async (method, params) => {
      if (method === 'eth_getBlockByNumber') {
        return { hash };
      }
      const filter = params[0] as { topics?: string[] };
      return filter.topics ? undefined : [];
    });
    expect(result).toEqual({ recentHeight: 990, recentBlockHash: hash });
  });
});
