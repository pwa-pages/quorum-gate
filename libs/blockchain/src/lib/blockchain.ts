import type {
  ConsensusStrategy,
  JsonNormalizationRule,
} from '@quorum-gate/core';

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  method: string;
  params?: unknown[];
  id: string | number | null;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface ProductionSupportCapabilities {
  methodRegistered: boolean;
  parameterVariantSupport: 'supported' | 'partial' | 'unsupported' | 'unknown';
  requestValidation: {
    generic: boolean;
    methodSpecific: boolean;
    description: string;
  };
  responseValidation: {
    generic: boolean;
    methodSpecific: boolean;
    description: string;
  };
  normalizationRules: JsonNormalizationRule[];
  excludedJsonPaths: string[];
  consensusStrategy: string;
  consensusStrategyKind: 'generic' | 'method-specific';
  restrictions: string[];
}

export interface BlockchainRpcHandler {
  readonly chainId: string;
  readonly name: string;
  supportedMethods(): string[];
  identifyMethod(request: JsonRpcRequest): string;
  validateRequest(text: string): JsonRpcRequest;
  /** The caller must first validate the original text with parseStrictJson. */
  validateParsedRequest?(value: unknown): JsonRpcRequest;
  validatePlaygroundRequest?(value: unknown): JsonRpcRequest;
  validateResponse(text: string, request: JsonRpcRequest): JsonRpcResponse;
  normalizationRules(request: JsonRpcRequest): JsonNormalizationRule[];
  normalizeResponse?(
    text: string,
    validated: JsonRpcResponse,
    rules: JsonNormalizationRule[],
  ): string;
  normalizeListenerChainId?(value: unknown): string | undefined;
  consensusStrategy?(request: JsonRpcRequest): ConsensusStrategy | undefined;
  describeProductionSupport?(request: JsonRpcRequest): ProductionSupportCapabilities;
  createErrorResponse(
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcResponse;
}

export interface PlaygroundDiscoveryData {
  referenceHeight: number;
  currentHeight?: number;
  blockHash?: string;
  blockTimestamp?: string;
  transactionHash?: string;
  transactionIndex?: number;
  accountAddress?: string;
  contractAddress?: string;
  discoveryProviderId?: string;
  discoveryProviderName?: string;
  blockHashMatches?: Record<string, boolean>;
  transactionCount?: number;
  recentHeight?: number;
  recentBlockHash?: string;
  recentLogAddress?: string;
  recentLogTopic?: string;
  recentEmptyTopic?: string;
}

export interface PlaygroundTestCase {
  id: string;
  method: string;
  name: string;
  description: string;
  category: 'historical' | 'dynamic' | 'negative';
  request: JsonRpcRequest;
  unavailableReason?: string;
  originalUnavailableReason?: string;
}

export class JsonRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
    readonly id: string | number | null = null,
  ) {
    super(message);
    this.name = 'JsonRpcError';
  }
}

export class BlockchainHandlerRegistry {
  private readonly handlers = new Map<string, BlockchainRpcHandler>();

  register(handler: BlockchainRpcHandler): void {
    if (this.handlers.has(handler.chainId)) {
      throw new Error(
        `Blockchain handler "${handler.chainId}" is already registered`,
      );
    }
    this.handlers.set(handler.chainId, handler);
  }

  get(chainId: string): BlockchainRpcHandler | undefined {
    return this.handlers.get(chainId);
  }

  normalizeListenerChainId(value: unknown): string | undefined {
    for (const handler of this.handlers.values()) {
      if (!handler.normalizeListenerChainId) {
        continue;
      }

      const chainId = handler.normalizeListenerChainId(value);

      if (chainId) {
        return chainId;
      }
    }

    return undefined;
  }

  list(): BlockchainRpcHandler[] {
    return [...this.handlers.values()];
  }
}
