import type { PlaygroundDiscoveryData } from '@quorum-gate/blockchain';

type DiscoverRpc = (method: string, params: unknown[]) => Promise<unknown>;

const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const EMPTY_TOPIC = `0x${'0'.repeat(64)}`;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export async function discoverRecentBscLogs(
  currentHeight: number,
  rpc: DiscoverRpc,
): Promise<Partial<PlaygroundDiscoveryData>> {
  const start = Math.max(0, currentHeight - 10);
  let recent: Partial<PlaygroundDiscoveryData> = {};

  for (let offset = 0; offset <= 5 && start - offset >= 0; offset++) {
    const height = start - offset;
    const hex = `0x${height.toString(16)}`;
    const block = record(await rpc('eth_getBlockByNumber', [hex, false]));
    const hash = block?.['hash'];
    if (typeof hash !== 'string' || !HASH.test(hash)) {
      continue;
    }

    const logs = await rpc('eth_getLogs', [{ fromBlock: hex, toBlock: hex }]);
    if (!Array.isArray(logs)) {
      continue;
    }
    const candidate: Partial<PlaygroundDiscoveryData> = {
      recentHeight: height,
      recentBlockHash: hash,
    };
    for (const value of logs) {
      const log = record(value);
      const address = log?.['address'];
      const blockHash = log?.['blockHash'];
      const topics = log?.['topics'];
      if (
        typeof address === 'string' &&
        ADDRESS.test(address) &&
        typeof blockHash === 'string' &&
        blockHash.toLowerCase() === hash.toLowerCase() &&
        Array.isArray(topics) &&
        typeof topics[0] === 'string' &&
        HASH.test(topics[0])
      ) {
        candidate.recentLogAddress = address;
        candidate.recentLogTopic = topics[0];
        break;
      }
    }
    if (recent.recentHeight === undefined || candidate.recentLogTopic) {
      recent = candidate;
    }
    if (candidate.recentLogTopic) {
      break;
    }
  }

  if (recent.recentHeight !== undefined) {
    const hex = `0x${recent.recentHeight.toString(16)}`;
    const empty = await rpc('eth_getLogs', [
      {
        fromBlock: hex,
        toBlock: hex,
        topics: [EMPTY_TOPIC],
      },
    ]);
    if (Array.isArray(empty) && empty.length === 0) {
      recent.recentEmptyTopic = EMPTY_TOPIC;
    }
  }

  return recent;
}
