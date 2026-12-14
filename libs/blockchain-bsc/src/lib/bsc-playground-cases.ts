import type {
  PlaygroundDiscoveryData,
  PlaygroundTestCase,
} from '@quorum-gate/blockchain';

const ZERO_HASH = `0x${'0'.repeat(64)}`;
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c';

function testCase(
  id: string,
  method: string,
  name: string,
  description: string,
  category: PlaygroundTestCase['category'],
  params: unknown[] | undefined,
  reason = 'Unavailable until the required reference data is discovered.',
): PlaygroundTestCase {
  return {
    id,
    method,
    name,
    description,
    category,
    request: {
      jsonrpc: '2.0',
      id: `playground-${id}`,
      method,
      params: params ?? [],
    },
    ...(params === undefined ? { unavailableReason: reason } : {}),
  };
}

export function additionalBscPlaygroundCases(
  data: PlaygroundDiscoveryData,
): PlaygroundTestCase[] {
  const height =
    data.referenceHeight > 0
      ? `0x${data.referenceHeight.toString(16)}`
      : undefined;
  const recent =
    data.recentHeight === undefined
      ? undefined
      : `0x${data.recentHeight.toString(16)}`;
  const rangeStart =
    data.recentHeight === undefined
      ? undefined
      : `0x${Math.max(0, data.recentHeight - 2).toString(16)}`;
  const index =
    data.transactionCount === undefined
      ? undefined
      : `0x${data.transactionCount.toString(16)}`;
  const futureHeight = data.currentHeight;
  const futureBlock =
    futureHeight !== undefined &&
    Number.isSafeInteger(futureHeight) &&
    futureHeight >= 0 &&
    Number.isSafeInteger(futureHeight + 1_000_000)
      ? `0x${(futureHeight + 1_000_000).toString(16)}`
      : undefined;

  return [
    testCase(
      'latest-block-hashes',
      'eth_getBlockByNumber',
      'Latest block with transaction hashes',
      'Retrieves the latest block with transaction hashes.',
      'dynamic',
      ['latest', false],
    ),
    testCase(
      'latest-block-full',
      'eth_getBlockByNumber',
      'Latest block with full transactions',
      'Retrieves the latest block with full transactions.',
      'dynamic',
      ['latest', true],
    ),
    testCase(
      'nonexistent-block-number',
      'eth_getBlockByNumber',
      'Nonexistent block by number',
      'Checks for a null result at a valid block height 1,000,000 blocks beyond the discovered current height.',
      'negative',
      futureBlock ? [futureBlock, false] : undefined,
      'Unavailable until a valid current block height is discovered.',
    ),
    testCase(
      'nonexistent-block-hash',
      'eth_getBlockByHash',
      'Nonexistent block by hash',
      'Queries the zero block hash.',
      'negative',
      [ZERO_HASH, false],
    ),
    testCase(
      'nonexistent-receipt',
      'eth_getTransactionReceipt',
      'Nonexistent transaction receipt',
      'Queries the zero transaction hash.',
      'negative',
      [ZERO_HASH],
    ),
    testCase(
      'out-of-range-block-hash-index',
      'eth_getTransactionByBlockHashAndIndex',
      'Out-of-range index by block hash',
      'Queries the first index beyond the reference block transaction count.',
      'negative',
      data.blockHash && index ? [data.blockHash, index] : undefined,
    ),
    testCase(
      'out-of-range-block-number-index',
      'eth_getTransactionByBlockNumberAndIndex',
      'Out-of-range index by block number',
      'Queries the first index beyond the reference block transaction count.',
      'negative',
      height && index ? [height, index] : undefined,
    ),
    testCase(
      'latest-contract-call',
      'eth_call',
      'Latest WBNB symbol',
      'Calls symbol() on the BSC wrapped BNB contract at latest state.',
      'dynamic',
      [{ to: WBNB, data: '0x95d89b41' }, 'latest'],
    ),
    testCase(
      'estimate-gas',
      'eth_estimateGas',
      'Estimate transfer gas',
      'Simulates a zero-value transfer from the discovered account to itself.',
      'dynamic',
      data.accountAddress
        ? [{ from: data.accountAddress, to: data.accountAddress, value: '0x0' }]
        : undefined,
    ),
    testCase(
      'gas-price',
      'eth_gasPrice',
      'Current gas price',
      'Returns the provider gas price.',
      'dynamic',
      [],
    ),
    testCase(
      'block-receipts',
      'eth_getBlockReceipts',
      'Reference block receipts',
      'Returns receipts for the discovered reference block.',
      'historical',
      height ? [height] : undefined,
    ),
    testCase(
      'network-version',
      'net_version',
      'Network identifier',
      'Returns the network identifier.',
      'dynamic',
      [],
    ),
    testCase(
      'recent-logs',
      'eth_getLogs',
      'Recent block with logs',
      'Queries a recent block verified to contain logs.',
      'dynamic',
      recent && data.recentLogAddress
        ? [{ fromBlock: recent, toBlock: recent }]
        : undefined,
    ),
    testCase(
      'recent-logs-empty',
      'eth_getLogs',
      'Recent block without matching logs',
      'Queries a topic verified to have no matches in the recent block.',
      'dynamic',
      recent && data.recentEmptyTopic
        ? [
            {
              fromBlock: recent,
              toBlock: recent,
              topics: [data.recentEmptyTopic],
            },
          ]
        : undefined,
    ),
    testCase(
      'recent-logs-range',
      'eth_getLogs',
      'Recent block range',
      'Queries a three-block range ending at the recent reference.',
      'dynamic',
      recent && rangeStart
        ? [{ fromBlock: rangeStart, toBlock: recent }]
        : undefined,
    ),
    testCase(
      'recent-logs-block-hash',
      'eth_getLogs',
      'Recent logs by block hash',
      'Queries logs by the discovered recent block hash.',
      'dynamic',
      data.recentBlockHash ? [{ blockHash: data.recentBlockHash }] : undefined,
    ),
    testCase(
      'recent-logs-address-topic',
      'eth_getLogs',
      'Recent logs by address and topic',
      'Queries a discovered matching contract and event topic.',
      'dynamic',
      recent && data.recentLogAddress && data.recentLogTopic
        ? [
            {
              fromBlock: recent,
              toBlock: recent,
              address: data.recentLogAddress,
              topics: [data.recentLogTopic],
            },
          ]
        : undefined,
    ),
  ];
}
