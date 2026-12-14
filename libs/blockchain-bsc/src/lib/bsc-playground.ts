import type {
  JsonRpcRequest,
  PlaygroundDiscoveryData,
  PlaygroundTestCase,
} from '@quorum-gate/blockchain';
import { additionalBscPlaygroundCases } from './bsc-playground-cases';

export const BSC_PLAYGROUND_METHOD_ALLOWLIST = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_syncing',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getBlockTransactionCountByNumber',
  'eth_getBlockTransactionCountByHash',
  'eth_getTransactionByHash',
  'eth_getTransactionByBlockHashAndIndex',
  'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionReceipt',
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getLogs',
  'eth_call',
  'eth_estimateGas',
  'eth_gasPrice',
  'eth_getBlockReceipts',
  'net_version',
]);

const request = (
  id: string,
  method: string,
  params: unknown[] = [],
): JsonRpcRequest => ({ jsonrpc: '2.0', id, method, params });

const unavailable = (
  id: string,
  method: string,
  name: string,
  description: string,
  category: 'historical' | 'dynamic' | 'negative' = 'historical',
  reason?: string,
): PlaygroundTestCase => ({
  id,
  method,
  name,
  description,
  category,
  request: request(`playground-${id}`, method, []),
  unavailableReason: reason ?? description,
});

export function bscPlaygroundTestCases(
  discovery: PlaygroundDiscoveryData,
): PlaygroundTestCase[] {
  const height = discovery.referenceHeight;
  const hasHeight = Number.isSafeInteger(height) && height > 0;
  const heightHex = hasHeight ? `0x${height.toString(16)}` : undefined;

  const cases: PlaygroundTestCase[] = [
    {
      id: 'chain-id',
      method: 'eth_chainId',
      name: 'Chain ID',
      description: 'Returns the BSC chain identifier.',
      category: 'dynamic',
      request: request('playground-chain-id', 'eth_chainId', []),
    },
    {
      id: 'block-number',
      method: 'eth_blockNumber',
      name: 'Current block number',
      description: 'Returns the provider current block height.',
      category: 'dynamic',
      request: request('playground-block-number', 'eth_blockNumber', []),
    },
    {
      id: 'syncing',
      method: 'eth_syncing',
      name: 'Sync status',
      description: 'Reports whether the provider considers itself synchronizing.',
      category: 'dynamic',
      request: request('playground-syncing', 'eth_syncing', []),
    },
  ];

  cases.push(
    heightHex
      ? {
          id: 'historical-block-full',
          method: 'eth_getBlockByNumber',
          name: 'Historical block with full transactions',
          description: 'Retrieves the reference block including full transaction objects.',
          category: 'historical',
          request: request('playground-block-full', 'eth_getBlockByNumber', [heightHex, true]),
        }
      : unavailable(
          'historical-block-full',
          'eth_getBlockByNumber',
          'Historical block with full transactions',
          'Unavailable until a reference block height is discovered.',
        ),
    heightHex
      ? {
          id: 'historical-block-hashes',
          method: 'eth_getBlockByNumber',
          name: 'Historical block with transaction hashes',
          description: 'Retrieves the reference block including transaction hashes only.',
          category: 'historical',
          request: request('playground-block-hashes', 'eth_getBlockByNumber', [heightHex, false]),
        }
      : unavailable(
          'historical-block-hashes',
          'eth_getBlockByNumber',
          'Historical block with transaction hashes',
          'Unavailable until a reference block height is discovered.',
        ),
  );

  cases.push(
    discovery.blockHash
      ? {
          id: 'historical-block-by-hash',
          method: 'eth_getBlockByHash',
          name: 'Historical block by hash',
          description: 'Retrieves the reference block by its discovered hash.',
          category: 'historical',
          request: request('playground-block-by-hash', 'eth_getBlockByHash', [discovery.blockHash, false]),
        }
      : unavailable(
          'historical-block-by-hash',
          'eth_getBlockByHash',
          'Historical block by hash',
          'Unavailable until a block hash is discovered.',
        ),
    discovery.blockHash
      ? {
          id: 'block-tx-count-by-hash',
          method: 'eth_getBlockTransactionCountByHash',
          name: 'Block transaction count by hash',
          description: 'Returns the transaction count for the discovered block hash.',
          category: 'historical',
          request: request('playground-block-count-hash', 'eth_getBlockTransactionCountByHash', [discovery.blockHash]),
        }
      : unavailable(
          'block-tx-count-by-hash',
          'eth_getBlockTransactionCountByHash',
          'Block transaction count by hash',
          'Unavailable until a block hash is discovered.',
        ),
  );

  cases.push(
    heightHex
      ? {
          id: 'block-tx-count-by-number',
          method: 'eth_getBlockTransactionCountByNumber',
          name: 'Block transaction count by height',
          description: 'Returns the transaction count at the reference height.',
          category: 'historical',
          request: request('playground-block-count-number', 'eth_getBlockTransactionCountByNumber', [heightHex]),
        }
      : unavailable(
          'block-tx-count-by-number',
          'eth_getBlockTransactionCountByNumber',
          'Block transaction count by height',
          'Unavailable until a reference block height is discovered.',
        ),
  );

  cases.push(
    discovery.transactionHash
      ? {
          id: 'transaction-by-hash',
          method: 'eth_getTransactionByHash',
          name: 'Existing transaction',
          description: 'Retrieves a discovered transaction by hash.',
          category: 'historical',
          request: request('playground-transaction', 'eth_getTransactionByHash', [discovery.transactionHash]),
        }
      : unavailable(
          'transaction-by-hash',
          'eth_getTransactionByHash',
          'Existing transaction',
          'Unavailable until a transaction hash is discovered.',
        ),
    discovery.transactionHash
      ? {
          id: 'transaction-receipt',
          method: 'eth_getTransactionReceipt',
          name: 'Existing transaction receipt',
          description: 'Retrieves a receipt for a discovered transaction.',
          category: 'historical',
          request: request('playground-receipt', 'eth_getTransactionReceipt', [discovery.transactionHash]),
        }
      : unavailable(
          'transaction-receipt',
          'eth_getTransactionReceipt',
          'Existing transaction receipt',
          'Unavailable until a transaction hash is discovered.',
        ),
  );

  cases.push(
    discovery.blockHash && discovery.transactionIndex !== undefined
      ? {
          id: 'transaction-by-block-hash-index',
          method: 'eth_getTransactionByBlockHashAndIndex',
          name: 'Transaction by block hash and index',
          description: 'Retrieves a discovered transaction using block hash and index.',
          category: 'historical',
          request: request('playground-tx-hash-index', 'eth_getTransactionByBlockHashAndIndex', [discovery.blockHash, `0x${discovery.transactionIndex.toString(16)}`]),
        }
      : unavailable(
          'transaction-by-block-hash-index',
          'eth_getTransactionByBlockHashAndIndex',
          'Transaction by block hash and index',
          'Unavailable until a block hash and transaction index are discovered.',
        ),
    heightHex && discovery.transactionIndex !== undefined
      ? {
          id: 'transaction-by-block-number-index',
          method: 'eth_getTransactionByBlockNumberAndIndex',
          name: 'Transaction by block number and index',
          description: 'Retrieves a discovered transaction using block height and index.',
          category: 'historical',
          request: request('playground-tx-number-index', 'eth_getTransactionByBlockNumberAndIndex', [heightHex, `0x${discovery.transactionIndex.toString(16)}`]),
        }
      : unavailable(
          'transaction-by-block-number-index',
          'eth_getTransactionByBlockNumberAndIndex',
          'Transaction by block number and index',
          'Unavailable until a block height and transaction index are discovered.',
        ),
  );

  cases.push(
    discovery.accountAddress
      ? {
          id: 'latest-balance',
          method: 'eth_getBalance',
          name: 'Latest account balance',
          description: 'Gets the discovered account balance at the latest state.',
          category: 'dynamic',
          request: request('playground-latest-balance', 'eth_getBalance', [
            discovery.accountAddress,
            'latest',
          ]),
        }
      : unavailable(
          'latest-balance',
          'eth_getBalance',
          'Latest account balance',
          'Unavailable until an account address is discovered.',
          'dynamic',
        ),
    discovery.accountAddress
      ? {
          id: 'latest-transaction-count',
          method: 'eth_getTransactionCount',
          name: 'Latest account transaction count',
          description: 'Gets the discovered account nonce at the latest state.',
          category: 'dynamic',
          request: request(
            'playground-latest-tx-count',
            'eth_getTransactionCount',
            [discovery.accountAddress, 'latest'],
          ),
        }
      : unavailable(
          'latest-transaction-count',
          'eth_getTransactionCount',
          'Latest account transaction count',
          'Unavailable until an account address is discovered.',
          'dynamic',
        ),
  );

  cases.push(
    discovery.contractAddress
      ? {
          id: 'latest-contract-code',
          method: 'eth_getCode',
          name: 'Latest contract bytecode',
          description: 'Gets bytecode for the discovered contract at the latest state.',
          category: 'dynamic',
          request: request('playground-latest-code', 'eth_getCode', [
            discovery.contractAddress,
            'latest',
          ]),
        }
      : unavailable(
          'latest-contract-code',
          'eth_getCode',
          'Latest contract bytecode',
          'Unavailable until a contract address is discovered.',
          'dynamic',
        ),
    discovery.contractAddress
      ? {
          id: 'latest-contract-storage-slot-zero',
          method: 'eth_getStorageAt',
          name: 'Latest contract storage slot zero',
          description: 'Reads storage slot zero from the discovered contract at the latest state.',
          category: 'dynamic',
          request: request(
            'playground-latest-storage',
            'eth_getStorageAt',
            [discovery.contractAddress, '0x0', 'latest'],
          ),
        }
      : unavailable(
          'latest-contract-storage-slot-zero',
          'eth_getStorageAt',
          'Latest contract storage slot zero',
          'Unavailable until a contract address is discovered.',
          'dynamic',
        ),
  );

  cases.push(...additionalBscPlaygroundCases(discovery));

  cases.push({
    id: 'nonexistent-transaction-negative',
    method: 'eth_getTransactionByHash',
    name: 'Nonexistent transaction',
    description: 'Intentionally queries the clearly documented zero transaction hash.',
    category: 'negative',
    request: request('playground-negative-tx', 'eth_getTransactionByHash', [`0x${'0'.repeat(64)}`]),
  });

  return cases;
}
