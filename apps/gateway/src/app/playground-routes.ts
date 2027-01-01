import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isValidQuorum } from '@quorum-gate/core';
import {
  BSC_PLAYGROUND_METHOD_ALLOWLIST,
  bscPlaygroundTestCases,
  discoverRecentBscLogs,
} from '@quorum-gate/blockchain-bsc';
import { ERGO_API_OPERATIONS, ergoConsensusStrategy, normalizeErgoTransactionTotal } from '@quorum-gate/blockchain-ergo';
import {
  JsonRpcError,
  type JsonRpcRequest,
  type PlaygroundDiscoveryData,
  type BlockchainHandlerRegistry,
} from '@quorum-gate/blockchain';
import type { RpcListener, UpstreamEndpoint } from '@quorum-gate/shared-types';
import type { GatewayConfig } from './config';
import { parseBody, isRecord } from './errors';
import { postUpstream, UpstreamHttpError } from './upstream';
import type { RpcVerificationService } from './rpc-verification';
import { UpstreamSemaphore } from './upstream-semaphore';
import type { ProviderOutcome } from './diagnostics';
import { evaluatePlaygroundConsensus } from './playground-consensus';
import { PRODUCTION_ANALYSIS_HEADER, withProductionTestAnalysis } from './production-test-analysis';
import { compareJsonDocuments } from './playground-comparison';
import { prepareErgoRestRequest } from './ergo-rest-routes';
import { serializePlaygroundTransaction } from './ergo-playground-transaction';
import { parseTree, type Node as JsonNode } from 'jsonc-parser';

interface ErgoDiscoveryExamples {
  referenceHeight?: number;
  blockHash?: string;
  transactionId?: string;
  mempoolTransactionId?: string;
  boxId?: string;
  tokenId?: string;
  address?: string;
  transactionBody?: string;
  transactionBytes?: string;
  registersBody?: string;
}

function ergoPlaygroundTestCases(examples: ErgoDiscoveryExamples = {}) {
  const { referenceHeight, blockHash } = examples;
  const treeExample = ERGO_API_OPERATIONS.find(
    (operation) => operation.path === '/utils/ergoTreeToAddress/{ergoTreeHex}',
  )?.pathParameters[0]?.example;
  return ERGO_API_OPERATIONS.filter(
    (operation) => operation.executionMode === 'quorum',
  ).map((operation) => {
    const missing: string[] = [];
    const pathParameters = Object.fromEntries(
      operation.pathParameters.map((parameter) => {
        const value =
          (parameter.name === 'blockHeight' ? referenceHeight : undefined) ??
            (parameter.name === 'headerId' ? blockHash : undefined) ??
            (parameter.name === 'modifierId' ? blockHash : undefined) ??
            (parameter.name === 'txId'
              ? (operation.indexingRequirement === 'mempool'
                ? examples.mempoolTransactionId
                : examples.transactionId)
              : undefined) ??
            (parameter.name === 'boxId' ? examples.boxId : undefined) ??
            (parameter.name === 'tokenId' ? examples.tokenId : undefined) ??
            (parameter.name === 'address' ? examples.address : undefined) ??
            parameter.example ??
            parameter.default ??
            (parameter.type === 'integer' || parameter.type === 'number' ? 1 : undefined);
        if (value === undefined) {
          missing.push(parameter.name);
        }
        const fallback = ['headerId', 'modifierId', 'txId', 'boxId', 'tokenId', 'hash']
          .includes(parameter.name) ? '0'.repeat(64) : 'example';
        return [parameter.name, String(value ?? fallback)];
      }),
    );
    const queryParameters = Object.fromEntries(
      operation.queryParameters
        .filter((parameter) => parameter.default !== undefined || parameter.required)
        .map((parameter) => [
          parameter.name,
          String(
            operation.path === '/blocks/chainSlice' &&
              (parameter.name === 'fromHeight' || parameter.name === 'toHeight')
              ? referenceHeight ?? 0
              : parameter.default ?? (parameter.type === 'integer' ? 1 : 'example'),
          ),
        ]),
    );
    let body: string | undefined;
    if (operation.requestBody) {
      if (operation.path === '/transactions/check' && examples.transactionBody) {
        body = examples.transactionBody;
      } else if (operation.path === '/transactions/checkBytes' && examples.transactionBytes) {
        body = JSON.stringify(examples.transactionBytes);
      } else if (operation.path === '/transactions/unconfirmed/outputs/byRegisters' && examples.registersBody) {
        body = examples.registersBody;
      } else if (
        (operation.path.endsWith('/byErgoTree') || operation.path === '/utils/ergoTreeToAddress') &&
        typeof treeExample === 'string'
      ) {
        body = JSON.stringify(treeExample);
      } else if (
        (operation.path.endsWith('/byAddress') || operation.path === '/blockchain/balance' ||
          operation.path === '/utils/address') && examples.address
      ) {
        body = JSON.stringify(examples.address);
      } else if (
        (operation.path === '/blocks/headerIds' || operation.path === '/blockchain/block/byHeaderIds') &&
        blockHash
      ) {
        body = JSON.stringify([blockHash]);
      } else if (operation.path === '/utils/hash/blake2b') {
        body = '""';
      } else if (operation.path === '/transactions/unconfirmed/byTransactionIds' && examples.mempoolTransactionId) {
        body = JSON.stringify([examples.mempoolTransactionId]);
      } else if (
        (operation.path === '/utxo/getBoxesBinaryProof' || operation.path === '/utxo/withPool/byIds') &&
        examples.boxId
      ) {
        body = JSON.stringify([examples.boxId]);
      } else if (operation.path === '/blockchain/tokens' && examples.tokenId) {
        body = JSON.stringify([examples.tokenId]);
      } else {
        body = operation.requestBody.schema === 'string'
          ? '""'
          : operation.requestBody.schema === 'array'
            ? '[]'
            : '{}';
        missing.push('request body');
      }
    }
    const method = `${operation.method} ${operation.path}`;
    return {
      id: operation.operationId,
      method,
      name: operation.description,
      description: `${operation.description} Response: ${operation.responseSchema ?? 'empty response'}. Indexing: ${operation.indexingRequirement}.`,
      category: operation.indexingRequirement === 'mempool'
        ? ('dynamic' as const)
        : ('historical' as const),
      ...(missing.length
        ? { inputNote: `Example ${missing.join(', ')} may require editing for a meaningful response.` }
        : {}),
      request: {
        jsonrpc: '2.0' as const,
        id: `playground-${operation.operationId}`,
        method,
        params: [],
        restOperationId: operation.operationId,
        pathParameters,
        queryParameters,
        ...(body === undefined ? {} : { body }),
      },
    };
  });
}

function objectField(node: JsonNode | undefined, name: string): JsonNode | undefined {
  return node?.type === 'object'
    ? node.children?.find((property) => property.children?.[0]?.value === name)?.children?.[1]
    : undefined;
}

function hexId(node: JsonNode | undefined): string | undefined {
  return node?.type === 'string' && typeof node.value === 'string' &&
    /^[0-9a-f]{64}$/i.test(node.value) ? node.value : undefined;
}

function firstArrayItem(node: JsonNode | undefined): JsonNode | undefined {
  return node?.type === 'array' ? node.children?.[0] : undefined;
}

interface ProviderExecution {
  providerId: string;
  providerName: string;
  executionTimestamp: string;
  status:
    | 'success'
    | 'null-result'
    | 'json-rpc-error'
    | 'malformed'
    | 'http-error'
    | 'rate-limited'
    | 'transport-error'
    | 'timeout'
    | 'cancelled'
    | 'size-limit';
  httpStatus?: number;
  durationMs: number;
  responseSize: number;
  rawResponse: string;
  transportError?: string;
  jsonRpcError?: {
    code: number | null;
    message: string | null;
    data?: unknown;
  };
  incomplete: boolean;
}

export interface PlaygroundRouteContext {
  app: FastifyInstance;
  config: GatewayConfig;
  listeners: Map<string, RpcListener>;
  blockchainHandlers: BlockchainHandlerRegistry;
  semaphore: UpstreamSemaphore;
  verification: RpcVerificationService;
}

export function registerPlaygroundRoutes(ctx: PlaygroundRouteContext): void {
  const { app, config, listeners, blockchainHandlers, semaphore, verification } = ctx;
  const activeExecutions = new Map<
    string,
    { controller: AbortController; results: Array<Record<string, unknown>> }
  >();
  const activeProductionExecutions = new Map<
    string,
    { controller: AbortController; results: Array<Record<string, unknown>> }
  >();
  const playgroundSemaphore = new UpstreamSemaphore(
    config.playgroundMaxConcurrency,
    Math.min(Number.MAX_SAFE_INTEGER, config.playgroundMaxConcurrency * 4),
  );
  const discoveryGroup = Symbol('playground-discovery');
  const executeDiscoveryRpc = (
    endpoint: UpstreamEndpoint,
    rpcRequest: JsonRpcRequest,
    signal: AbortSignal,
  ) =>
    playgroundSemaphore.run(
      () =>
        semaphore.run(
          () => executeJsonRpc(endpoint, rpcRequest, config, signal),
          discoveryGroup,
          signal,
        ),
      discoveryGroup,
      signal,
    );
  const executeErgoDiscovery = async (
    endpoint: UpstreamEndpoint,
    path: string,
    timeoutMs: number,
  ): Promise<ProviderOutcome> => {
    const signal = AbortSignal.timeout(timeoutMs);
    try {
      return await playgroundSemaphore.run(
        () =>
          semaphore.run(
            () =>
              verification.callRestProvider(
                endpoint,
                { method: 'GET', path, query: new URLSearchParams() },
                timeoutMs,
                Math.min(config.maxResponseBytes, config.playgroundMaxResponseBytes),
                signal,
              ),
            discoveryGroup,
            signal,
          ),
        discoveryGroup,
        signal,
      );
    } catch (error) {
      app.log.warn({ err: error, endpointId: endpoint.id }, 'Ergo discovery request failed');
      return {
        endpoint,
        status: signal.aborted ? 'timed-out' : 'unavailable',
        error: error instanceof Error ? error.message : String(error),
        contacted: false,
      };
    }
  };

  app.get('/api/developer/playground/status', async () => ({
    developerMode: true,
    referenceHeightOffset: config.playgroundReferenceHeightOffset,
    maxResponseBytes: config.playgroundMaxResponseBytes,
    maxConcurrency: config.playgroundMaxConcurrency,
  }));

  app.get<{ Querystring: { listenerId?: string } }>(
    '/api/developer/playground/catalogue',
    async (request, reply) => {
      const listener = listeners.get(request.query.listenerId ?? '');
      if (!listener) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      if (listener.blockchain === 'ergo') {
        const testCases = ergoPlaygroundTestCases();
        const methods = testCases.map((testCase) => ({
          method: testCase.method,
          status: 'supported' as const,
          variants: 1,
        }));
        return {
          blockchain: 'ergo',
          allowlist: ERGO_API_OPERATIONS.filter(
            (operation) => operation.executionMode === 'quorum',
          ).map((operation) => operation.operationId),
          operations: ERGO_API_OPERATIONS,
          testCases,
          productionSupport: {
            productionMethods: ERGO_API_OPERATIONS.map((operation) => operation.operationId),
            playgroundMethods: testCases.map((testCase) => testCase.request.restOperationId!),
            methods,
            missingFromProduction: [],
            missingFromPlayground: ERGO_API_OPERATIONS.filter(
              (operation) => operation.executionMode === 'quorum',
            )
              .filter(
                (operation) =>
                  !testCases.some(
                    (testCase) => testCase.request.restOperationId === operation.operationId,
                  ),
              )
              .map((operation) => operation.operationId),
          },
        };
      }
      if (listener.blockchain !== 'bsc') {
        return reply.code(400).send({ error: 'No playground implementation for this blockchain' });
      }
      const testCases = bscPlaygroundTestCases({ referenceHeight: 0 });
      const handler = blockchainHandlers.get(listener.blockchain);
      const productionMethods = handler?.supportedMethods() ?? [];
      const methodCases = new Map<string, typeof testCases>();
      for (const testCase of testCases) {
        const cases = methodCases.get(testCase.method) ?? [];
        cases.push(testCase);
        methodCases.set(testCase.method, cases);
      }
      const productionSupport = [...methodCases.entries()].map(([method, cases]) => {
        const statuses = cases.map((testCase) => {
          if (!productionMethods.includes(method)) {
            return 'unsupported' as const;
          }
          try {
            handler?.validateParsedRequest?.(testCase.request);
            if (!handler?.validateParsedRequest) {
              handler?.validateRequest(JSON.stringify(testCase.request));
            }
            return 'supported' as const;
          } catch {
            return 'unsupported' as const;
          }
        });
        let status: 'supported' | 'partial' | 'unknown' | 'unsupported';
        if (statuses.includes('supported') && statuses.includes('unsupported')) {
          status = 'partial';
        } else if (statuses.includes('supported')) {
          status = 'supported';
        } else if (productionMethods.includes(method)) {
          status = 'unknown';
        } else {
          status = 'unsupported';
        }
        const capabilities = cases[0]
          ? handler?.describeProductionSupport?.(cases[0].request)
          : undefined;
        return {
          method,
          status,
          variants: cases.length,
          capabilities,
        };
      });
      const uniqueMethods = [...methodCases.keys()];

      return {
        blockchain: listener.blockchain,
        allowlist: [...BSC_PLAYGROUND_METHOD_ALLOWLIST],
        testCases,
        productionSupport: {
          productionMethods,
          playgroundMethods: uniqueMethods,
          methods: productionSupport,
          missingFromProduction: uniqueMethods.filter(
            (method) => !productionMethods.includes(method),
          ),
          missingFromPlayground: productionMethods.filter(
            (method) => !uniqueMethods.includes(method),
          ),
        },
      };
    },
  );

  app.post('/api/developer/playground/discover', async (request, reply) => {
    const body = parseBody(request);
    if (!isRecord(body)) {
      return reply.code(400).send({ error: 'Invalid discovery request' });
    }
    const listener = listeners.get(
      typeof body['listenerId'] === 'string' ? body['listenerId'] : '',
    );
    if (!listener) {
      return reply.code(404).send({ error: 'Listener not found' });
    }
    const providerIds = Array.isArray(body['providerIds'])
      ? body['providerIds'].filter((value): value is string => typeof value === 'string')
      : [];
    const providers = listener.endpoints.filter((endpoint) => providerIds.includes(endpoint.id));
    if (providers.length === 0) {
      return reply.code(400).send({ error: 'No providers selected' });
    }

    if (listener.blockchain === 'ergo') {
      const selected = providers.filter((provider) => provider.enabled);
      if (selected.length !== providers.length) {
        return reply.code(400).send({ error: 'Selected Ergo providers must be enabled' });
      }
      for (const provider of selected) {
        const outcome = await executeErgoDiscovery(provider, '/info', listener.timeoutMs);
        if (outcome.status !== 'valid' || outcome.httpStatus !== 200 || !outcome.body) {
          continue;
        }
        const root = parseTree(outcome.body);
        const heightNode = root?.type === 'object'
          ? root.children?.find((property) => property.children?.[0]?.value === 'fullHeight')?.children?.[1]
          : undefined;
        const currentHeight = heightNode?.type === 'number' ? heightNode.value : undefined;
        if (!Number.isSafeInteger(currentHeight) || currentHeight < 0) {
          continue;
        }
        const suppliedHeight = body['referenceHeight'];
        if (suppliedHeight !== undefined &&
            (typeof suppliedHeight !== 'number' || !Number.isSafeInteger(suppliedHeight) || suppliedHeight < 0)) {
          return reply.code(400).send({ error: 'Invalid reference height' });
        }
        const referenceHeight = typeof suppliedHeight === 'number'
          ? suppliedHeight
          : Math.max(0, currentHeight - config.playgroundReferenceHeightOffset);
        const blockOutcome = await executeErgoDiscovery(
          provider,
          `/blocks/at/${referenceHeight}`,
          listener.timeoutMs,
        );
        const blocks = blockOutcome.status === 'valid' && blockOutcome.httpStatus === 200 && blockOutcome.body
          ? parseTree(blockOutcome.body)
          : undefined;
        const blockHash = blocks?.type === 'array' && blocks.children?.[0]?.type === 'string'
          ? String(blocks.children[0].value)
          : undefined;
        if (!blockHash) {
          return reply.code(502).send({
            error: `Unable to retrieve an Ergo header ID at height ${referenceHeight} from ${provider.name}`,
          });
        }
        const publicKey = ERGO_API_OPERATIONS.find(
          (operation) => operation.path === '/utils/rawToAddress/{pubkeyHex}',
        )?.pathParameters[0]?.example;
        const [transactionsOutcome, mempoolOutcome, addressOutcome] = await Promise.all([
          executeErgoDiscovery(provider, `/blocks/${encodeURIComponent(blockHash)}/transactions`, listener.timeoutMs),
          executeErgoDiscovery(provider, '/transactions/unconfirmed', listener.timeoutMs),
          typeof publicKey === 'string'
            ? executeErgoDiscovery(provider, `/utils/rawToAddress/${encodeURIComponent(publicKey)}`, listener.timeoutMs)
            : Promise.resolve(undefined),
        ]);
        const discoveryJson = (result: ProviderOutcome | undefined): JsonNode | undefined =>
          result?.status === 'valid' && result.httpStatus === 200 && result.body
            ? parseTree(result.body)
            : undefined;
        const blockTransactions = discoveryJson(transactionsOutcome);
        const confirmed = firstArrayItem(objectField(blockTransactions, 'transactions'));
        const mempool = firstArrayItem(discoveryJson(mempoolOutcome));
        const output = firstArrayItem(objectField(mempool, 'outputs')) ??
          firstArrayItem(objectField(confirmed, 'outputs'));
        const token = firstArrayItem(objectField(output, 'assets'));
        const registers = objectField(output, 'additionalRegisters');
        const addressRoot = discoveryJson(addressOutcome);
        const addressNode = addressRoot?.type === 'string'
          ? addressRoot
          : objectField(addressRoot, 'address');
        const transactionBody = mempoolOutcome.body && mempool?.type === 'object' &&
          objectField(mempool, 'inputs')?.type === 'array' &&
          objectField(mempool, 'dataInputs')?.type === 'array' &&
          objectField(mempool, 'outputs')?.type === 'array'
          ? mempoolOutcome.body.slice(mempool.offset, mempool.offset + mempool.length)
          : undefined;
        const outputSource = firstArrayItem(objectField(mempool, 'outputs'))
          ? mempoolOutcome.body
          : transactionsOutcome.body;
        const registersBody = outputSource && registers?.type === 'object' && registers.children?.length
          ? outputSource.slice(registers.offset, registers.offset + registers.length)
          : undefined;
        let transactionBytes: string | undefined;
        if (transactionBody) {
          try {
            transactionBytes = serializePlaygroundTransaction(transactionBody);
          } catch (error) {
            app.log.warn({ err: error, endpointId: provider.id }, 'Unable to serialize Ergo discovery transaction');
          }
        }
        const examples: ErgoDiscoveryExamples = {
          referenceHeight,
          blockHash,
          transactionId: hexId(objectField(confirmed, 'id')),
          mempoolTransactionId: hexId(objectField(mempool, 'id')),
          boxId: hexId(objectField(output, 'boxId')) ??
            hexId(objectField(firstArrayItem(objectField(mempool, 'inputs')), 'boxId')),
          tokenId: hexId(objectField(token, 'tokenId')),
          address: addressNode?.type === 'string' && typeof addressNode.value === 'string'
            ? addressNode.value
            : undefined,
          transactionBody,
          transactionBytes,
          registersBody,
        };
        const exampleWarnings = [
          ...(!examples.transactionId ? ['No transaction ID was found in the reference block.'] : []),
          ...(!examples.mempoolTransactionId ? ['No unconfirmed transaction was available for examples.'] : []),
          ...(!examples.boxId ? ['No example box ID was available.'] : []),
          ...(!examples.tokenId ? ['No example token ID was available.'] : []),
          ...(!examples.address ? ['No example address was available.'] : []),
          ...(!examples.transactionBytes ? ['No serialized unconfirmed transaction was available for checkBytes.'] : []),
        ];
        return {
          discovery: {
            currentHeight,
            referenceHeight,
            discoveryProviderId: provider.id,
            discoveryProviderName: provider.name,
            blockHash,
            ...(exampleWarnings.length ? { exampleWarnings } : {}),
          },
          testCases: ergoPlaygroundTestCases(examples),
        };
      }
      return reply.code(502).send({
        error: 'Unable to retrieve a valid Ergo full height from selected providers',
      });
    }
    if (listener.blockchain !== 'bsc') {
      return reply.code(400).send({ error: 'Discovery is not supported for this blockchain' });
    }

    let currentHeight: number | undefined;
    let discoveryProvider: UpstreamEndpoint | undefined;
    for (const provider of providers) {
      const outcome = await executeDiscoveryRpc(
        provider,
        requestRpc('eth_blockNumber', []),
        new AbortController().signal,
      );
      if (outcome.status === 'success' || outcome.status === 'null-result') {
        const parsed = parseRpcResult(outcome.rawResponse);
        if (typeof parsed?.result === 'string' && /^0x[0-9a-f]+$/i.test(parsed.result)) {
          currentHeight = Number.parseInt(parsed.result, 16);
          discoveryProvider = provider;
          break;
        }
      }
    }
    if (currentHeight === undefined || !discoveryProvider) {
      return reply.code(502).send({
        error: 'Unable to retrieve a current block height from selected providers',
      });
    }

    const suppliedHeight = body['referenceHeight'];
    const referenceHeight =
      typeof suppliedHeight === 'number' &&
      Number.isSafeInteger(suppliedHeight) &&
      suppliedHeight >= 0
        ? suppliedHeight
        : currentHeight - config.playgroundReferenceHeightOffset;

    const height = Math.max(0, referenceHeight);
    const heightHex = `0x${height.toString(16)}`;
    const data: PlaygroundDiscoveryData = {
      referenceHeight: height,
      currentHeight,
      discoveryProviderId: discoveryProvider.id,
      discoveryProviderName: discoveryProvider.name,
    };

    let blockHash: string | undefined;
    for (const provider of providers) {
      const outcome = await executeDiscoveryRpc(
        provider,
        requestRpc('eth_getBlockByNumber', [heightHex, false]),
        new AbortController().signal,
      );
      const parsed = parseRpcResult(outcome.rawResponse);
      const block = isRecord(parsed?.result) ? parsed.result : undefined;
      if (block && typeof block['hash'] === 'string') {
        if (!blockHash) {
          blockHash = block['hash'];
        }
        data.blockHashMatches = data.blockHashMatches ?? {};
        data.blockHashMatches[provider.id] = block['hash'] === blockHash;
      }
    }
    data.blockHash = blockHash;

    if (blockHash) {
      const blockOutcome = await executeDiscoveryRpc(
        discoveryProvider,
        requestRpc('eth_getBlockByHash', [blockHash, true]),
        new AbortController().signal,
      );
      const block = parseRpcResult(blockOutcome.rawResponse)?.result;
      if (isRecord(block)) {
        if (typeof block['timestamp'] === 'string') {
          data.blockTimestamp = block['timestamp'];
        }
        const transactions = block['transactions'];
        if (Array.isArray(transactions) && transactions.length > 0) {
          data.transactionCount = transactions.length;
          for (const transaction of transactions) {
            if (typeof transaction === 'string') {
              data.transactionHash = transaction;
              data.transactionIndex = 0;
              break;
            }
            if (isRecord(transaction) && typeof transaction['hash'] === 'string') {
              data.transactionHash = transaction['hash'];
              data.transactionIndex =
                typeof transaction['transactionIndex'] === 'string'
                  ? Number.parseInt(transaction['transactionIndex'], 16)
                  : 0;
              data.accountAddress =
                typeof transaction['from'] === 'string' ? transaction['from'] : undefined;
              data.contractAddress =
                typeof transaction['to'] === 'string' ? transaction['to'] : undefined;
              break;
            }
          }
        }
      }
    }

    if (!data.accountAddress || !data.contractAddress) {
      for (const provider of providers) {
        const outcome = await executeDiscoveryRpc(
          provider,
          requestRpc('eth_getBlockByNumber', [heightHex, true]),
          new AbortController().signal,
        );
        const block = parseRpcResult(outcome.rawResponse)?.result;
        if (!isRecord(block) || !Array.isArray(block['transactions'])) {
          continue;
        }
        data.transactionCount = block['transactions'].length;
        for (const transaction of block['transactions']) {
          if (!isRecord(transaction)) {
            continue;
          }
          data.accountAddress ??=
            typeof transaction['from'] === 'string' ? transaction['from'] : undefined;
          if (!data.contractAddress && typeof transaction['to'] === 'string') {
            data.contractAddress = transaction['to'];
          }
          if (!data.transactionHash && typeof transaction['hash'] === 'string') {
            data.transactionHash = transaction['hash'];
            data.transactionIndex =
              typeof transaction['transactionIndex'] === 'string'
                ? Number.parseInt(transaction['transactionIndex'], 16)
                : 0;
          }
          if (data.accountAddress && data.contractAddress && data.transactionHash) {
            break;
          }
        }
        if (data.accountAddress && data.contractAddress && data.transactionHash) {
          break;
        }
      }
    }

    if (!data.transactionHash) {
      for (let offset = 1; offset <= 10 && !data.transactionHash; offset++) {
        const earlierHeight = Math.max(0, height - offset);
        const earlierHeightHex = `0x${earlierHeight.toString(16)}`;

        for (const provider of providers) {
          const outcome = await executeDiscoveryRpc(
            provider,
            requestRpc('eth_getBlockByNumber', [earlierHeightHex, true]),
            new AbortController().signal,
          );
          const block = parseRpcResult(outcome.rawResponse)?.result;
          if (!isRecord(block) || !Array.isArray(block['transactions'])) {
            continue;
          }

          if (typeof block['hash'] === 'string') {
            data.blockHash = block['hash'];
          }
          data.referenceHeight = earlierHeight;
          data.transactionCount = block['transactions'].length;

          for (const transaction of block['transactions']) {
            if (!isRecord(transaction)) {
              continue;
            }
            if (typeof transaction['hash'] === 'string') {
              data.transactionHash = transaction['hash'];
              data.transactionIndex =
                typeof transaction['transactionIndex'] === 'string'
                  ? Number.parseInt(transaction['transactionIndex'], 16)
                  : 0;
            }
            data.accountAddress ??=
              typeof transaction['from'] === 'string' ? transaction['from'] : undefined;
            data.contractAddress ??=
              typeof transaction['to'] === 'string' ? transaction['to'] : undefined;
            if (data.transactionHash) {
              break;
            }
          }

          if (data.transactionHash) {
            break;
          }
        }
      }
    }

    Object.assign(
      data,
      await discoverRecentBscLogs(currentHeight, async (method, params) => {
        const outcome = await executeDiscoveryRpc(
          discoveryProvider,
          requestRpc(method, params),
          new AbortController().signal,
        );
        if (outcome.status !== 'success' && outcome.status !== 'null-result') {
          return undefined;
        }

        return parseRpcResult(outcome.rawResponse)?.result;
      }),
    );

    return {
      discovery: data,
      testCases: bscPlaygroundTestCases(data),
    };
  });

  app.post('/api/developer/playground/test-production', async (request, reply) => {
    const body = parseBody(request);
    if (!isRecord(body)) {
      return reply.code(400).send({ error: 'Invalid production test request' });
    }

    const listener = listeners.get(
      typeof body['listenerId'] === 'string' ? body['listenerId'] : '',
    );
    if (!listener || !listener.enabled) {
      return reply.code(404).send({ error: 'Listener not found or disabled' });
    }
    const testCases = Array.isArray(body['testCases']) ? body['testCases'] : [];
    if (testCases.length === 0) {
      return reply.code(400).send({ error: 'No test cases selected' });
    }

    const executionId =
      typeof body['executionId'] === 'string' ? body['executionId'] : randomUUID();
    if (activeProductionExecutions.has(executionId)) {
      return reply.code(409).send({ error: 'Production test already in progress' });
    }

    const controller = new AbortController();
    const results: Array<Record<string, unknown>> = [];
    activeProductionExecutions.set(executionId, { controller, results });
    const group = Symbol(`production-test-${executionId}`);
    const responseBudget = {
      perResponse: config.playgroundMaxResponseBytes,
      remaining: config.playgroundMaxRetainedBytes,
    };

    try {
      for (const testCaseValue of testCases) {
        if (controller.signal.aborted) {
          break;
        }
        const testCase = isRecord(testCaseValue) ? testCaseValue : {};
        const testCaseId = typeof testCase['id'] === 'string' ? testCase['id'] : '';
        const requestValue = testCase['request'];
        const started = performance.now();
        const executionTimestamp = new Date().toISOString();

        try {
          if (!isRecord(requestValue) || typeof requestValue['method'] !== 'string') {
            throw new JsonRpcError(-32600, 'Invalid Request');
          }
          let injectOptions: {
            method: 'GET' | 'POST' | 'HEAD';
            url: string;
            headers: Record<string, string>;
            payload?: string;
            signal: AbortSignal;
          };
          if (listener.blockchain === 'ergo') {
            const operation = ERGO_API_OPERATIONS.find(
              (item) => item.operationId === requestValue['restOperationId'],
            );
            if (!operation || operation.executionMode !== 'quorum') {
              throw new Error('Unsupported or forwarding-only Ergo operation');
            }
            const prepared = prepareErgoRestRequest(
              operation,
              requestValue['pathParameters'],
              requestValue['queryParameters'] ?? {},
              typeof requestValue['body'] === 'string' ? requestValue['body'] : undefined,
              operation.requestBody?.contentType,
            );
            if (!prepared) {
              throw new Error('Invalid Ergo REST path, query, or request body');
            }
            const query = prepared.query.toString();
            injectOptions = {
              method: prepared.method,
              url: `/rest/${encodeURIComponent(listener.slug)}${prepared.path}${query ? `?${query}` : ''}`,
              headers: prepared.body === undefined
                ? {}
                : { 'content-type': operation.requestBody?.contentType ?? 'application/json' },
              ...(prepared.body === undefined ? {} : { payload: prepared.body }),
              signal: controller.signal,
            };
          } else {
            const handler = blockchainHandlers.get(listener.blockchain);
            if (!handler) {
              throw new JsonRpcError(-32005, 'Blockchain handler unavailable');
            }
            injectOptions = {
              method: 'POST',
              url: `/rpc/${encodeURIComponent(listener.slug)}`,
              headers: { 'content-type': 'application/json' },
              payload: JSON.stringify(requestValue),
              signal: controller.signal,
            };
          }

          const capture: Parameters<typeof withProductionTestAnalysis>[0] = {
            listenerId: listener.id,
            responseBudget,
          };
          const response = await playgroundSemaphore.run(
            () => withProductionTestAnalysis(capture, (token) =>
              app.inject({
                ...injectOptions,
                headers: { ...injectOptions.headers, [PRODUCTION_ANALYSIS_HEADER]: token },
              }),
            ),
            group,
            controller.signal,
          );
          const durationMs = Math.round(performance.now() - started);
          const rawResponse = response.body;
          let parsed: unknown;
          if (listener.blockchain !== 'ergo') {
            try {
              parsed = JSON.parse(rawResponse);
            } catch {
              parsed = undefined;
            }
          }
          const rpc = isRecord(parsed) ? parsed : undefined;
          const errorValue = rpc && isRecord(rpc['error']) ? rpc['error'] : undefined;
          const hasResult =
            rpc !== undefined && Object.prototype.hasOwnProperty.call(rpc, 'result');
          const hasError = errorValue !== undefined;
          let outcome: 'accepted' | 'rejected' | 'failed' = 'failed';
          if (listener.blockchain === 'ergo') {
            if (response.headers['x-quorumgate-verification'] === 'accepted') {
              outcome = 'accepted';
            } else if (response.headers['x-quorumgate-verification'] === 'rejected') {
              outcome = 'rejected';
            }
          } else if (response.statusCode >= 200 && response.statusCode < 300) {
            if (hasResult) {
              outcome = 'accepted';
            } else if (hasError) {
              outcome = 'rejected';
            }
          }

          results.push({
            executionId,
            testCaseId,
            request: requestValue,
            executedPath: injectOptions.url,
            listener: {
              id: listener.id,
              slug: listener.slug,
              name: listener.name,
              blockchain: listener.blockchain,
              quorum: listener.quorum,
              enabledProviderCount: listener.endpoints.filter((endpoint) => endpoint.enabled)
                .length,
              timeoutMs: listener.timeoutMs,
            },
            executionTimestamp,
            status: controller.signal.aborted ? 'cancelled' : outcome,
            ...(capture.analysis ? { analysis: capture.analysis } : {}),
            ...(capture.responses ? { providerResponses: capture.responses } : {}),
            httpStatus: response.statusCode,
            durationMs,
            responseSize: Buffer.byteLength(rawResponse),
            jsonRpcResponse: listener.blockchain === 'ergo' ? undefined : rpc,
            jsonRpcError: listener.blockchain !== 'ergo' && errorValue
              ? {
                  code: typeof errorValue['code'] === 'number' ? errorValue['code'] : null,
                  message: typeof errorValue['message'] === 'string' ? errorValue['message'] : null,
                  data: errorValue['data'],
                }
              : undefined,
            transportError: (() => {
              if (listener.blockchain === 'ergo') {
                return outcome === 'failed' ? `HTTP ${response.statusCode}` : undefined;
              }
              if (response.statusCode >= 400) {
                return `HTTP ${response.statusCode}`;
              }
              if (hasError || rpc) {
                return undefined;
              }
              return 'Malformed or non-JSON-RPC response';
            })(),
            rawResponse,
          });
        } catch (error) {
          const durationMs = Math.round(performance.now() - started);
          results.push({
            executionId,
            testCaseId,
            request: requestValue,
            listener: {
              id: listener.id,
              slug: listener.slug,
              name: listener.name,
              blockchain: listener.blockchain,
              quorum: listener.quorum,
              enabledProviderCount: listener.endpoints.filter((endpoint) => endpoint.enabled)
                .length,
              timeoutMs: listener.timeoutMs,
            },
            executionTimestamp,
            status: controller.signal.aborted ? 'cancelled' : 'failed',
            httpStatus: undefined,
            durationMs,
            responseSize: 0,
            jsonRpcResponse: undefined,
            transportError: error instanceof Error ? error.message : String(error),
            rawResponse: '',
          });
        }
      }

      return { executionId, results };
    } finally {
      activeProductionExecutions.delete(executionId);
    }
  });

  app.get<{ Params: { executionId: string }; Querystring: { after?: string } }>(
    '/api/developer/playground/test-production/:executionId/progress',
    async (request, reply) => {
      const execution = activeProductionExecutions.get(request.params.executionId);
      if (!execution) {
        return reply.code(404).send({ error: 'Production test execution not found' });
      }

      const after = Number(request.query.after ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) {
        return reply.code(400).send({ error: 'Invalid progress offset' });
      }

      reply.header('Cache-Control', 'no-store');
      return {
        results: execution.results.slice(after),
        nextOffset: execution.results.length,
      };
    },
  );

  app.post<{ Params: { executionId: string } }>(
    '/api/developer/playground/test-production/:executionId/cancel',
    async (request, reply) => {
      const execution = activeProductionExecutions.get(request.params.executionId);
      if (!execution) {
        return reply.code(404).send({ error: 'Production test execution not found' });
      }
      execution.controller.abort(new Error('Production test cancelled'));
      return { cancelled: true };
    },
  );

  app.post('/api/developer/playground/execute', async (request, reply) => {
    const body = parseBody(request);
    if (!isRecord(body)) {
      return reply.code(400).send({ error: 'Invalid execution request' });
    }

    const listener = listeners.get(
      typeof body['listenerId'] === 'string' ? body['listenerId'] : '',
    );
    if (!listener || !listener.enabled) {
      return reply.code(404).send({ error: 'Listener not found or disabled' });
    }

    const providerIds = Array.isArray(body['providerIds'])
      ? [
          ...new Set(
            body['providerIds'].filter((value): value is string => typeof value === 'string'),
          ),
        ]
      : [];
    const providers = providerIds
      .map((providerId) => listener.endpoints.find((endpoint) => endpoint.id === providerId))
      .filter((endpoint): endpoint is UpstreamEndpoint => endpoint !== undefined);
    if (providers.length !== providerIds.length) {
      return reply.code(400).send({
        error: 'One or more selected endpoints were not found',
      });
    }
    if (providers.length === 0) {
      return reply.code(400).send({ error: 'No providers selected' });
    }

    const testCases = Array.isArray(body['testCases']) ? body['testCases'] : [];
    if (testCases.length === 0) {
      return reply.code(400).send({ error: 'No test cases selected' });
    }

    const executionId =
      typeof body['executionId'] === 'string' ? body['executionId'] : randomUUID();
    const timeoutMs =
      typeof body['timeoutMs'] === 'number' && Number.isFinite(body['timeoutMs'])
        ? Math.max(100, Math.min(120_000, Math.trunc(body['timeoutMs'])))
        : listener.timeoutMs;
    const handler = blockchainHandlers.get(listener.blockchain);
    if (listener.blockchain === 'ergo') {
      if (providers.some((provider) => !provider.enabled)) {
        return reply.code(400).send({ error: 'Selected Ergo providers must be enabled' });
      }
      const controller = new AbortController();
      const results: Array<Record<string, unknown>> = [];
      if (activeExecutions.has(executionId)) {
        return reply.code(409).send({ error: 'Execution already in progress' });
      }
      activeExecutions.set(executionId, { controller, results });
      const group = Symbol(`ergo-playground-${executionId}`);
      const maxResponseBytes = Math.min(config.maxResponseBytes, config.playgroundMaxResponseBytes);
      try {
        for (const testCaseValue of testCases) {
          const testCase = isRecord(testCaseValue) ? testCaseValue : {};
          const testCaseId = typeof testCase['id'] === 'string' ? testCase['id'] : '';
          const requestValue = testCase['request'];
          const executionTimestamp = new Date().toISOString();
          const started = performance.now();
          try {
            if (!isRecord(requestValue)) {
              throw new Error('Invalid REST operation request');
            }
            const operation = ERGO_API_OPERATIONS.find(
              (item) => item.operationId === requestValue['restOperationId'],
            );
            if (!operation || operation.executionMode !== 'quorum') {
              throw new Error('Unsupported or forwarding-only Ergo operation');
            }
            const prepared = prepareErgoRestRequest(
              operation,
              requestValue['pathParameters'],
              requestValue['queryParameters'] ?? {},
              typeof requestValue['body'] === 'string' ? requestValue['body'] : undefined,
              operation.requestBody?.contentType,
            );
            if (!prepared) {
              throw new Error('Invalid Ergo REST path, query, or request body');
            }
            const providerOutcomes = await Promise.all(
              providers.map(async (endpoint): Promise<ProviderOutcome> => {
                const providerController = new AbortController();
                const cancel = () =>
                  providerController.abort(
                    controller.signal.reason ?? new Error('Playground execution cancelled'),
                  );
                controller.signal.addEventListener('abort', cancel, {
                  once: true,
                });
                if (controller.signal.aborted) {
                  cancel();
                }
                try {
                  return await playgroundSemaphore.run(
                    () =>
                      semaphore.run(
                        () =>
                          verification.callRestProvider(
                            endpoint,
                            prepared,
                            timeoutMs,
                            maxResponseBytes,
                            providerController.signal,
                          ),
                        group,
                        providerController.signal,
                      ),
                    group,
                    providerController.signal,
                  );
                } catch (error) {
                  return {
                    endpoint,
                    status: controller.signal.aborted ? 'cancelled' : 'unavailable',
                    error: error instanceof Error ? error.message : String(error),
                    contacted: false,
                  };
                } finally {
                  controller.signal.removeEventListener('abort', cancel);
                }
              }),
            );
            const strategy = ergoConsensusStrategy(operation, prepared.query);
            if (operation.consensusStrategy || strategy.id === 'ergo-transaction-count-selection') {
              const candidates = providerOutcomes.filter((outcome) => outcome.status === 'valid');
              for (const outcome of candidates) {
                if (operation.consensusStrategy && (outcome.httpStatus === undefined || outcome.httpStatus < 200 || outcome.httpStatus >= 300)) {
                  outcome.status = 'invalid';
                  outcome.error = 'Unsuccessful HTTP response';
                }
              }
              const responseCandidates = candidates.filter(
                (outcome): outcome is ProviderOutcome & { body: string; normalized: string } =>
                  outcome.status === 'valid' && outcome.body !== undefined && outcome.normalized !== undefined,
              );
              const validation = strategy.evaluate({
                responses: responseCandidates.map((outcome) => ({
                  endpointId: outcome.endpoint.id, original: outcome.body, normalized: outcome.normalized,
                })),
                requiredQuorum: providers.length, totalEndpoints: providers.length, remainingEndpoints: 0, finished: true,
              });
              const invalidIds = validation.diagnostics?.['invalidEndpoints'];
              if (Array.isArray(invalidIds)) {
                for (const outcome of responseCandidates) {
                  if (invalidIds.includes(outcome.endpoint.id)) {
                    outcome.status = 'invalid';
                    outcome.error = operation.consensusStrategy ? 'Invalid or missing fullHeight' : 'Invalid transaction count response';
                  }
                }
              }
            }
            const valid = providerOutcomes.filter(
              (outcome) =>
                outcome.status === 'valid' &&
                outcome.body !== undefined &&
                outcome.normalized !== undefined,
            );
            const rawDifferences = compareJsonDocuments(
              valid.map((outcome) => ({
                providerId: outcome.endpoint.id,
                text: outcome.body!,
              })),
            );
            if (
              valid.some((outcome) => outcome.body === '') &&
              valid.some((outcome) => outcome.body !== '')
            ) {
              rawDifferences.differences.push({
                path: '$body',
                values: Object.fromEntries(
                  valid.map((outcome) => [
                    outcome.endpoint.id,
                    outcome.body === '' ? '(empty)' : '(JSON response)',
                  ]),
                ),
              });
            }
            const statusValues = Object.fromEntries(
              valid.map((outcome) => [outcome.endpoint.id, String(outcome.httpStatus)]),
            );
            if (new Set(Object.values(statusValues)).size > 1) {
              rawDifferences.differences.push({
                path: '$httpStatus',
                values: statusValues,
              });
            }
            const isPage = strategy.id === 'ergo-transaction-page';
            const isTotalDifference = (path: string) => path === '$["total"]' || path.startsWith('$["total"][');
            const normalizedDifferences = {
              differences: rawDifferences.differences.filter((difference) => !isPage || !isTotalDifference(difference.path)),
              truncated: rawDifferences.truncated,
            };
            const resolvedDifferences = isPage
              ? rawDifferences.differences.filter((difference) => isTotalDifference(difference.path))
              : [];
            const responses = valid.map((outcome) => ({
              endpointId: outcome.endpoint.id,
              original: outcome.body!,
              normalized: outcome.normalized!,
            }));
            const decisions = [];
            for (let quorum = 1; quorum <= providers.length; quorum++) {
              if (!isValidQuorum(quorum, providers.length)) {
                continue;
              }
              const decision = strategy.evaluate({
                responses,
                requiredQuorum: quorum,
                totalEndpoints: providers.length,
                remainingEndpoints: 0,
                finished: true,
              });
              if (decision.state === 'pending') {
                throw new Error('Consensus remained pending after all providers completed');
              }
              decisions.push({
                quorum,
                ...decision,
                ...(operation.consensusStrategy || strategy.id === 'ergo-transaction-count-selection' ? {
                  diagnostics: {
                    ...decision.diagnostics,
                    invalidEndpoints: providerOutcomes.filter((outcome) => outcome.status === 'invalid')
                      .map((outcome) => outcome.endpoint.id).sort(),
                  },
                } : {}),
              });
            }
            const executedQuery = prepared.query.toString();
            const comparisonStatus = new Set(valid.map((outcome) => outcome.normalized)).size === 1
              ? 'identical'
              : 'json-differences';
            const normalizedStatus = isPage && comparisonStatus === 'json-differences' &&
              normalizedDifferences.differences.length === 0 && !normalizedDifferences.truncated
              ? 'identical-after-normalization'
              : comparisonStatus;
            results.push({
              executionId,
              testCaseId,
              request: requestValue,
              executedPath: `${prepared.path}${executedQuery ? `?${executedQuery}` : ''}`,
              executionTimestamp,
              status: controller.signal.aborted
                ? 'cancelled'
                : valid.length === 0
                  ? 'no-successful-responses'
                  : valid.length === 1
                    ? 'insufficient-responses'
                    : normalizedStatus,
              selectedProviders: providers.map(({ id, name }) => ({
                id,
                name,
              })),
              selectedProviderCount: providers.length,
              successfulResponseCount: valid.length,
              failedProviderCount: providerOutcomes.length - valid.length,
              comparedResponseCount: valid.length,
              durationMs: performance.now() - started,
              providerOutcomes: providerOutcomes.map((outcome) => {
                let status = 'transport-error';
                if (outcome.status === 'valid') {status = 'success';}
                else if (outcome.status === 'timed-out') {status = 'timeout';}
                else if (outcome.status === 'cancelled') {status = 'cancelled';}
                else if (outcome.status === 'invalid') {
                  status = outcome.error === 'Invalid or missing fullHeight' || outcome.error === 'Invalid transaction count response' ? 'invalid-response' : 'http-error';
                }
                return {
                  providerId: outcome.endpoint.id,
                  providerName: outcome.endpoint.name,
                  status,
                  contacted: outcome.contacted ?? false,
                  httpStatus: outcome.httpStatus,
                  durationMs: outcome.latencyMs,
                  responseSize: Buffer.byteLength(outcome.body ?? outcome.rawBody ?? ''),
                  rawResponse: outcome.body ?? outcome.rawBody ?? '',
                  normalizedResponse: isPage && outcome.body !== undefined && outcome.normalized !== undefined
                    ? normalizeErgoTransactionTotal(outcome.body, outcome.normalized)
                    : outcome.normalized,
                  transportError: outcome.error,
                  incomplete: false,
                };
              }),
              normalizationRules: [],
              rawDifferences,
              normalizedDifferences,
              resolvedDifferences,
              consensusEvaluations: {
                status: 'evaluated',
                strategy: strategy.id === 'strict-equality' ? 'rest-structural-quorum' : strategy.id,
                agreement: strategy.agreement,
                decisions,
              },
            });
          } catch (error) {
            results.push({
              executionId,
              testCaseId,
              request: requestValue,
              executionTimestamp,
              status: 'invalid-request',
              error: {
                code: null,
                message: error instanceof Error ? error.message : String(error),
              },
              selectedProviders: providers.map(({ id, name }) => ({
                id,
                name,
              })),
              selectedProviderCount: providers.length,
              successfulResponseCount: 0,
              failedProviderCount: 0,
              comparedResponseCount: 0,
              durationMs: performance.now() - started,
              providerOutcomes: [],
              normalizationRules: [],
              rawDifferences: { differences: [], truncated: false },
              normalizedDifferences: { differences: [], truncated: false },
              resolvedDifferences: [],
            });
          }
        }
        reply.header('Cache-Control', 'no-store');
        return { executionId, cancelled: controller.signal.aborted, results };
      } finally {
        activeExecutions.delete(executionId);
      }
    }
    if (!handler) {
      return reply.code(400).send({ error: 'Blockchain handler unavailable' });
    }

    const controller = new AbortController();
    const results: Array<Record<string, unknown>> = [];
    if (activeExecutions.has(executionId)) {
      return reply.code(409).send({ error: 'Execution already in progress' });
    }
    activeExecutions.set(executionId, { controller, results });
    const group = Symbol(`playground-${executionId}`);
    const maxResponseBytes = Math.min(config.maxResponseBytes, config.playgroundMaxResponseBytes);

    try {
      for (const testCaseValue of testCases) {
        const testCase = isRecord(testCaseValue) ? testCaseValue : {};
        const testCaseId = typeof testCase['id'] === 'string' ? testCase['id'] : '';
        const requestValue = testCase['request'];
        const executionTimestamp = new Date().toISOString();
        try {
          if (!isRecord(requestValue)) {
            throw new JsonRpcError(-32600, 'Invalid Request');
          }
          const requestText = JSON.stringify(requestValue);
          const validatedRequest = handler.validatePlaygroundRequest
            ? handler.validatePlaygroundRequest(requestValue)
            : handler.validateRequest(requestText);
          if (!BSC_PLAYGROUND_METHOD_ALLOWLIST.has(validatedRequest.method)) {
            throw new JsonRpcError(
              -32601,
              'Method is not enabled for playground requests',
              undefined,
              validatedRequest.id,
            );
          }

          const requestBody = requestText;
          const normalizationRules = handler.normalizationRules(validatedRequest);
          const providerOutcomes = await Promise.all(
            providers.map(async (endpoint): Promise<ProviderOutcome> => {
              const providerController = new AbortController();
              let contacted = false;
              const cancel = () =>
                providerController.abort(
                  controller.signal.reason ?? new Error('Playground execution cancelled'),
                );
              controller.signal.addEventListener('abort', cancel, {
                once: true,
              });
              if (controller.signal.aborted) {
                cancel();
              }

              try {
                const outcome = await playgroundSemaphore.run(
                  () =>
                    semaphore.run(
                      () => {
                        contacted = true;
                        return verification.callProvider({
                          endpoint,
                          request: validatedRequest,
                          requestBody,
                          handler,
                          timeoutMs,
                          maxResponseBytes,
                          signal: providerController.signal,
                        });
                      },
                      group,
                      providerController.signal,
                    ),
                  group,
                  providerController.signal,
                );
                return { ...outcome, contacted };
              } catch (error) {
                return {
                  endpoint,
                  status: controller.signal.aborted ? 'cancelled' : 'unavailable',
                  error: error instanceof Error ? error.message : String(error),
                  contacted: false,
                };
              } finally {
                controller.signal.removeEventListener('abort', cancel);
              }
            }),
          );

          const resultResponses = providerOutcomes.map((provider) => ({
            provider,
            successful:
              provider.status === 'valid' &&
              provider.body !== undefined &&
              hasSuccessfulJsonRpcResult(provider.body),
          }));
          const successful = resultResponses.filter((item) => item.successful);
          const rules = normalizationRules;
          const rawDocuments = successful.map((item) => ({
            providerId: item.provider.endpoint.id,
            text: item.provider.body as string,
          }));
          const normalizedDocuments = successful
            .filter((item) => item.provider.normalized !== undefined)
            .map((item) => ({
              providerId: item.provider.endpoint.id,
              text: item.provider.normalized as string,
            }));
          const rawDifferences = compareJsonDocuments(rawDocuments);
          const normalizedDifferences = compareJsonDocuments(normalizedDocuments);
          const resolvedDifferences = rawDifferences.differences.filter(
            (difference) =>
              !normalizedDifferences.differences.some(
                (remaining) => remaining.path === difference.path,
              ),
          );
          let status: string;
          if (controller.signal.aborted) {
            status = 'cancelled';
          } else if (successful.length === 0) {
            status = 'no-successful-responses';
          } else if (successful.length === 1) {
            status = 'insufficient-responses';
          } else if (rawDifferences.differences.length === 0) {
            status = 'identical';
          } else if (normalizedDifferences.differences.length === 0) {
            status = 'identical-after-normalization';
          } else {
            status = 'json-differences';
          }

          results.push({
            executionId,
            testCaseId,
            request: requestValue,
            executionTimestamp,
            status,
            selectedProviders: providers.map((provider) => ({
              id: provider.id,
              name: provider.name,
            })),
            selectedProviderCount: providers.length,
            successfulResponseCount: successful.length,
            failedProviderCount: providers.length - successful.length,
            comparedResponseCount: successful.length,
            durationMs: providerOutcomes.reduce(
              (maximum, provider) =>
                Math.max(maximum, provider.latencyMs ?? provider.totalDurationMs ?? 0),
              0,
            ),
            providerOutcomes: resultResponses.map(({ provider, successful: isSuccessful }) => {
              let providerStatus: string;
              if (isSuccessful) {
                providerStatus =
                  parseRpcResult(provider.body ?? '')?.result === null ? 'null-result' : 'success';
              } else if (provider.status === 'valid') {
                providerStatus = 'json-rpc-error';
              } else if (provider.httpStatus === 429) {
                providerStatus = 'rate-limited';
              } else if (provider.httpStatus !== undefined) {
                providerStatus = 'http-error';
              } else if (/timed out/i.test(provider.error ?? '')) {
                providerStatus = 'timeout';
              } else if (/size limit/i.test(provider.error ?? '')) {
                providerStatus = 'size-limit';
              } else if (provider.status === 'invalid') {
                providerStatus = 'malformed-or-invalid-json-rpc';
              } else {
                providerStatus = provider.status;
              }
              let jsonRpcError: ProviderExecution['jsonRpcError'];
              if (providerStatus === 'json-rpc-error') {
                try {
                  const parsed = JSON.parse(provider.body ?? '{}') as {
                    error?: {
                      code?: unknown;
                      message?: unknown;
                      data?: unknown;
                    };
                  };
                  if (parsed.error) {
                    jsonRpcError = {
                      code: typeof parsed.error.code === 'number' ? parsed.error.code : null,
                      message:
                        typeof parsed.error.message === 'string' ? parsed.error.message : null,
                      data: parsed.error.data,
                    };
                  }
                } catch {
                  jsonRpcError = undefined;
                }
              }

              return {
                providerId: provider.endpoint.id,
                providerName: provider.endpoint.name,
                status: providerStatus,
                contacted: provider.contacted ?? false,
                httpStatus: provider.httpStatus,
                durationMs: provider.latencyMs ?? provider.totalDurationMs,
                responseSize: Buffer.byteLength(provider.body ?? provider.rawBody ?? ''),
                rawResponse: provider.body ?? provider.rawBody ?? '',
                normalizedResponse: provider.normalized,
                transportError: provider.error,
                jsonRpcError,
                incomplete: /size limit/i.test(provider.error ?? ''),
              };
            }),
            normalizationRules: rules,
            rawDifferences,
            normalizedDifferences,
            resolvedDifferences,
            consensusEvaluations: evaluatePlaygroundConsensus(
              handler,
              validatedRequest,
              providerOutcomes,
            ),
          });
        } catch (error) {
          const errorCode = error instanceof JsonRpcError ? error.code : null;
          let errorStatus = 'execution-error';
          if (errorCode === -32601) {
            errorStatus = 'unsupported-rpc-method';
          } else if (errorCode === -32600 || errorCode === -32602) {
            errorStatus = 'invalid-request';
          }
          results.push({
            executionId,
            testCaseId,
            request: requestValue,
            executionTimestamp,
            status: errorStatus,
            error: {
              code: errorCode,
              message: error instanceof Error ? error.message : String(error),
            },
            selectedProviders: providers.map((provider) => ({
              id: provider.id,
              name: provider.name,
            })),
            selectedProviderCount: providers.length,
            successfulResponseCount: 0,
            failedProviderCount: 0,
            comparedResponseCount: 0,
            durationMs: 0,
            providerOutcomes: providers.map((provider) => ({
              providerId: provider.id,
              providerName: provider.name,
              status: 'not-dispatched',
              contacted: false,
              durationMs: 0,
              responseSize: 0,
              rawResponse: '',
              transportError: 'Request rejected before provider dispatch',
              incomplete: false,
            })),
            normalizationRules: [],
            rawDifferences: { differences: [], truncated: false },
            normalizedDifferences: {
              differences: [],
              truncated: false,
            },
            resolvedDifferences: [],
          });
        }
      }

      return {
        executionId,
        cancelled: controller.signal.aborted,
        results,
      };
    } finally {
      activeExecutions.delete(executionId);
    }
  });

  app.get<{ Params: { executionId: string }; Querystring: { after?: string } }>(
    '/api/developer/playground/execute/:executionId/progress',
    async (request, reply) => {
      const execution = activeExecutions.get(request.params.executionId);
      if (!execution) {
        return reply.code(404).send({ error: 'Execution not found' });
      }

      const after = Number(request.query.after ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) {
        return reply.code(400).send({ error: 'Invalid progress offset' });
      }

      reply.header('Cache-Control', 'no-store');
      return {
        results: execution.results.slice(after),
        nextOffset: execution.results.length,
      };
    },
  );

  app.post<{ Params: { executionId: string } }>(
    '/api/developer/playground/execute/:executionId/cancel',
    async (request, reply) => {
      const execution = activeExecutions.get(request.params.executionId);
      if (!execution) {
        return reply.code(404).send({ error: 'Execution not found' });
      }
      execution.controller.abort();
      return { executionId: request.params.executionId, cancelled: true };
    },
  );
}

function requestRpc(method: string, params: unknown[]): JsonRpcRequest {
  return { jsonrpc: '2.0', id: randomUUID(), method, params };
}

function parseRpcResult(raw: string): { result?: unknown; error?: unknown } | undefined {
  try {
    const value = JSON.parse(raw);
    return isRecord(value) ? (value as { result?: unknown; error?: unknown }) : undefined;
  } catch {
    return undefined;
  }
}

function hasSuccessfulJsonRpcResult(raw: string): boolean {
  const parsed = parseRpcResult(raw);
  return (
    parsed !== undefined &&
    Object.prototype.hasOwnProperty.call(parsed, 'result') &&
    !Object.prototype.hasOwnProperty.call(parsed, 'error')
  );
}

async function executeJsonRpc(
  provider: UpstreamEndpoint,
  rpcRequest: JsonRpcRequest,
  config: GatewayConfig,
  signal: AbortSignal,
  timeoutMs = 10_000,
): Promise<ProviderExecution> {
  const started = performance.now();
  const timestamp = new Date().toISOString();
  const body = JSON.stringify(rpcRequest);
  try {
    const result = await postUpstream(provider, body, {
      timeoutMs,
      maxResponseBytes: config.playgroundMaxResponseBytes,
      allowPrivate: config.managementApi.allowPrivateUpstreams,
      signal,
    });
    const durationMs = Math.round(performance.now() - started);
    const parsed = parseRpcResult(result.body);
    if (!parsed) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        executionTimestamp: timestamp,
        status: 'malformed',
        httpStatus: result.statusCode,
        durationMs,
        responseSize: Buffer.byteLength(result.body),
        rawResponse: result.body,
        incomplete: false,
      };
    }
    if (Object.prototype.hasOwnProperty.call(parsed, 'error')) {
      const error = isRecord(parsed.error) ? parsed.error : undefined;
      return {
        providerId: provider.id,
        providerName: provider.name,
        executionTimestamp: timestamp,
        status: 'json-rpc-error',
        httpStatus: result.statusCode,
        durationMs,
        responseSize: Buffer.byteLength(result.body),
        rawResponse: result.body,
        jsonRpcError:
          error && typeof error['code'] === 'number' && typeof error['message'] === 'string'
            ? {
                code: error['code'],
                message: error['message'],
                data: error['data'],
              }
            : undefined,
        incomplete: false,
      };
    }
    if (!Object.prototype.hasOwnProperty.call(parsed, 'result')) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        executionTimestamp: timestamp,
        status: 'malformed',
        httpStatus: result.statusCode,
        durationMs,
        responseSize: Buffer.byteLength(result.body),
        rawResponse: result.body,
        incomplete: false,
      };
    }
    return {
      providerId: provider.id,
      providerName: provider.name,
      executionTimestamp: timestamp,
      status: parsed.result === null ? 'null-result' : 'success',
      httpStatus: result.statusCode,
      durationMs,
      responseSize: Buffer.byteLength(result.body),
      rawResponse: result.body,
      incomplete: false,
    };
  } catch (error) {
    const durationMs = Math.round(performance.now() - started);
    if (signal.aborted) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        executionTimestamp: timestamp,
        status: 'cancelled',
        durationMs,
        responseSize: 0,
        rawResponse: '',
        transportError: 'Execution cancelled',
        incomplete: false,
      };
    }
    if (error instanceof UpstreamHttpError) {
      const rateLimited = error.statusCode === 429;
      return {
        providerId: provider.id,
        providerName: provider.name,
        executionTimestamp: timestamp,
        status: rateLimited ? 'rate-limited' : 'http-error',
        httpStatus: error.statusCode,
        durationMs,
        responseSize: Buffer.byteLength(error.body),
        rawResponse: error.body,
        transportError: error.message,
        incomplete: false,
      };
    }
    const message = error instanceof Error ? error.message : String(error);
    if (/timed out/i.test(message)) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        executionTimestamp: timestamp,
        status: 'timeout',
        durationMs,
        responseSize: 0,
        rawResponse: '',
        transportError: message,
        incomplete: false,
      };
    }
    if (/exceeds size limit/i.test(message)) {
      return {
        providerId: provider.id,
        providerName: provider.name,
        executionTimestamp: timestamp,
        status: 'size-limit',
        durationMs,
        responseSize: config.playgroundMaxResponseBytes,
        rawResponse: '',
        transportError: message,
        incomplete: true,
      };
    }
    return {
      providerId: provider.id,
      providerName: provider.name,
      executionTimestamp: timestamp,
      status: 'transport-error',
      durationMs,
      responseSize: 0,
      rawResponse: '',
      transportError: message,
      incomplete: false,
    };
  }
}
