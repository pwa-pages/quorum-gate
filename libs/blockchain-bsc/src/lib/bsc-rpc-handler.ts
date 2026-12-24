import {
  canonicalJson,
  canonicalValidatedJson,
  parseStrictJson,
  type JsonNormalizationRule,
} from '@quorum-gate/core';
import {
  JsonRpcError,
  type BlockchainRpcHandler,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type ProductionSupportCapabilities,
} from '@quorum-gate/blockchain';
import {
  BscBlockHeightConsensusStrategy,
  isBlockHeight,
} from './bsc-block-height-consensus';
import { BSC_PLAYGROUND_METHOD_ALLOWLIST } from './bsc-playground';

const APPROVED_READ_METHODS = new Set([
  'eth_blockNumber',
  'eth_chainId',
  'eth_getBalance',
  'eth_getBlockByHash',
  'eth_getBlockByNumber',
  'eth_getBlockTransactionCountByHash',
  'eth_getBlockTransactionCountByNumber',
  'eth_getCode',
  'eth_getLogs',
  'eth_getStorageAt',
  'eth_getTransactionByBlockHashAndIndex',
  'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionByHash',
  'eth_getTransactionCount',
  'eth_getTransactionReceipt',
  'eth_syncing',
]);

// Methods whose result includes a provider-computed `size` field that is
// excluded from quorum comparison; see `normalizationRules` below.
const BLOCK_SIZE_EXCLUDED_METHODS = new Set([
  'eth_getBlockByHash',
  'eth_getBlockByNumber',
]);

const LATEST_STATE_METHODS = new Set([
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_call',
  'eth_estimateGas',
]);

const PENDING_BLOCK_TAG_METHODS = new Set([
  'eth_getBlockByNumber',
  'eth_getBlockTransactionCountByNumber',
  'eth_getTransactionByBlockNumberAndIndex',
  'eth_getBlockReceipts',
]);

const METHOD_SPECIFIC_REQUEST_VALIDATION = new Set([
  'eth_syncing',
  'eth_getBalance',
  'eth_getTransactionCount',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getBlockByNumber',
  'eth_getBlockTransactionCountByNumber',
  'eth_getTransactionByBlockNumberAndIndex',
  'eth_getLogs',
]);

export class BscRpcHandler implements BlockchainRpcHandler {
  readonly chainId = 'bsc';
  readonly name = 'BNB Smart Chain';

  supportedMethods(): string[] {
    return supportedBscMethods();
  }

  identifyMethod(request: JsonRpcRequest): string {
    return request.method;
  }

  validateRequest(text: string): JsonRpcRequest {
    let value: unknown;
    try {
      value = parseStrictJson(text);
    } catch (error) {
      throw new JsonRpcError(
        -32700,
        error instanceof Error ? error.message : 'Invalid JSON',
      );
    }

    return this.validateParsedRequest(value);
  }

  validateParsedRequest(value: unknown): JsonRpcRequest {
    return this.validateAllowedRequest(value, APPROVED_READ_METHODS);
  }

  validatePlaygroundRequest(value: unknown): JsonRpcRequest {
    return this.validateAllowedRequest(value, BSC_PLAYGROUND_METHOD_ALLOWLIST);
  }

  private validateAllowedRequest(
    value: unknown,
    allowedMethods: ReadonlySet<string>,
  ): JsonRpcRequest {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new JsonRpcError(-32600, 'Invalid Request');
    }
    const request = value as Record<string, unknown>;
    if (
      request['jsonrpc'] !== '2.0' ||
      typeof request['method'] !== 'string' ||
      !Object.prototype.hasOwnProperty.call(request, 'id') ||
      !isValidId(request['id']) ||
      (request['params'] !== undefined && !Array.isArray(request['params']))
    ) {
      throw new JsonRpcError(
        -32600,
        'Invalid Request; notifications and batch requests are unsupported',
      );
    }
    if (!allowedMethods.has(request['method'] as string)) {
      throw new JsonRpcError(
        -32601,
        'Method not supported',
        undefined,
        request['id'] as string | number | null,
      );
    }
    if (
      request['method'] === 'eth_syncing' &&
      Array.isArray(request['params']) &&
      request['params'].length > 0
    ) {
      throw new JsonRpcError(
        -32602,
        'eth_syncing does not accept parameters',
        undefined,
        request['id'] as string | number | null,
      );
    }

    const params = Array.isArray(request['params']) ? request['params'] : [];
    const method = request['method'] as string;
    const stateIndex = method === 'eth_getStorageAt' ? 2 : 1;
    if (
      LATEST_STATE_METHODS.has(method) &&
      params.length > stateIndex &&
      params[stateIndex] !== 'latest'
    ) {
      throw new JsonRpcError(
        -32602,
        `${method} supports latest state only`,
        undefined,
        request['id'] as string | number | null,
      );
    }

    const filter = params[0];
    if (
      (PENDING_BLOCK_TAG_METHODS.has(method) && params[0] === 'pending') ||
      (method === 'eth_getLogs' &&
        filter !== null &&
        typeof filter === 'object' &&
        !Array.isArray(filter) &&
        ((filter as Record<string, unknown>)['fromBlock'] === 'pending' ||
          (filter as Record<string, unknown>)['toBlock'] === 'pending'))
    ) {
      throw new JsonRpcError(
        -32602,
        'Pending-state queries are not supported',
        undefined,
        request['id'] as string | number | null,
      );
    }

    return request as unknown as JsonRpcRequest;
  }

  validateResponse(text: string, request: JsonRpcRequest): JsonRpcResponse {
    let value: unknown;
    try {
      value = parseStrictJson(text);
    } catch {
      throw new Error('Upstream returned invalid JSON');
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('Upstream returned an invalid JSON-RPC response');
    }
    const response = value as Record<string, unknown>;
    const hasResult = Object.prototype.hasOwnProperty.call(response, 'result');
    const hasError = Object.prototype.hasOwnProperty.call(response, 'error');
    if (
      response['jsonrpc'] !== '2.0' ||
      !isValidId(response['id']) ||
      !idsEqual(response['id'], request.id) ||
      hasResult === hasError
    ) {
      throw new Error('Upstream returned an invalid JSON-RPC response');
    }
    if (hasError) {
      const rpcError = response['error'];
      if (
        rpcError === null ||
        typeof rpcError !== 'object' ||
        Array.isArray(rpcError) ||
        typeof (rpcError as Record<string, unknown>)['code'] !== 'number' ||
        !Number.isSafeInteger((rpcError as Record<string, unknown>)['code']) ||
        typeof (rpcError as Record<string, unknown>)['message'] !== 'string'
      ) {
        throw new Error('Upstream returned an invalid JSON-RPC error');
      }
    }
    if (
      request.method === 'eth_syncing' &&
      hasResult &&
      !isValidSyncingResult(response['result'])
    ) {
      throw new Error('Upstream returned an invalid eth_syncing result');
    }
    if (
      request.method === 'eth_blockNumber' &&
      (!hasResult || !isBlockHeight(response['result']))
    ) {
      throw new Error('Upstream returned an invalid eth_blockNumber result');
    }
    return response as unknown as JsonRpcResponse;
  }

  describeProductionSupport(request: JsonRpcRequest): ProductionSupportCapabilities {
    const methodSpecificRequestValidation =
      METHOD_SPECIFIC_REQUEST_VALIDATION.has(request.method);
    const strategy = this.consensusStrategy(request);
    const rules = this.normalizationRules(request);

    let parameterVariantSupport: 'supported' | 'partial' | 'unsupported' | 'unknown' = 'unknown';
    try {
      this.validateParsedRequest(request);
      parameterVariantSupport = 'supported';
    } catch (error) {
      parameterVariantSupport = error instanceof JsonRpcError ? 'unsupported' : 'unknown';
    }

    return {
      methodRegistered: this.supportedMethods().includes(request.method),
      parameterVariantSupport,
      requestValidation: {
        generic: true,
        methodSpecific: methodSpecificRequestValidation,
        description: 'Strict JSON-RPC 2.0 envelope, approved read-method allowlist, and parameter restrictions.',
      },
      responseValidation: {
        generic: true,
        methodSpecific: request.method === 'eth_syncing' || request.method === 'eth_blockNumber',
        description: (() => {
          if (request.method === 'eth_syncing') {
            return 'Generic JSON-RPC envelope plus eth_syncing result shape validation.';
          }
          if (request.method === 'eth_blockNumber') {
            return 'Generic JSON-RPC envelope plus hexadecimal block-height validation.';
          }
          return 'Generic JSON-RPC envelope and matching request ID validation.';
        })(),
      },
      normalizationRules: rules,
      excludedJsonPaths: rules
        .map((rule) => {
          const lastPart = rule.path[rule.path.length - 1];
          return typeof lastPart === 'string' ? `result.${lastPart}` : 'result';
        })
        .filter((path) => path !== 'result'),
      consensusStrategy: strategy?.id ?? 'strict-equality',
      consensusStrategyKind: strategy ? 'method-specific' : 'generic',
      restrictions: [
        'Notifications and batch requests are unsupported.',
        'Pending-state queries are unsupported.',
        'Non-latest state queries are unsupported for supported state methods.',
      ],
    };
  }

  normalizeListenerChainId(value: unknown): string | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }

    const listener = value as Record<string, unknown>;

    if (listener['nodeType'] === 'evm' && listener['network'] === 'bsc') {
      return 'bsc';
    }

    return undefined;
  }

  consensusStrategy(
    request: JsonRpcRequest,
  ): BscBlockHeightConsensusStrategy | undefined {
    return request.method === 'eth_blockNumber'
      ? new BscBlockHeightConsensusStrategy()
      : undefined;
  }

  normalizeResponse(
    text: string,
    validated: JsonRpcResponse,
    rules: JsonNormalizationRule[],
  ): string {
    return rules.every(
      (rule) =>
        rule.replacement === undefined &&
        rule.path.length > 0 &&
        rule.path.every((part) => typeof part === 'string'),
    )
      ? canonicalValidatedJson(validated, rules)
      : canonicalJson(text, rules);
  }

  normalizationRules(request: JsonRpcRequest): JsonNormalizationRule[] {
    // BSC providers have been observed to report different `result.size`
    // values (from a single byte to hundreds of thousands) for the same
    // historical block, independent of whether full transactions or only
    // transaction hashes were requested. Size is provider-reported metadata
    // derived from re-encoding the block, not part of its canonical
    // identity, so it is excluded from quorum comparison while every other
    // property remains subject to strict equality.
    if (BLOCK_SIZE_EXCLUDED_METHODS.has(request.method)) {
      return [{ path: ['result', 'size'], replacement: undefined }];
    }
    return [];
  }

  createErrorResponse(
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    };
  }
}

function isValidId(value: unknown): value is string | number | null {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isSafeInteger(value))
  );
}

const HEX_QUANTITY = /^0x(?:0|[1-9a-f][0-9a-f]*)$/i;

function isValidSyncingResult(value: unknown): boolean {
  if (value === false) {
    return true;
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const status = value as Record<string, unknown>;
  return ['startingBlock', 'currentBlock', 'highestBlock'].every(
    (field) =>
      typeof status[field] === 'string' && HEX_QUANTITY.test(status[field]),
  );
}

function idsEqual(left: unknown, right: unknown): boolean {
  return typeof left === typeof right && left === right;
}

export function supportedBscMethods(): string[] {
  return [...APPROVED_READ_METHODS].sort();
}
