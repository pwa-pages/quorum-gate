import {
  JsonRpcError,
  type BlockchainRpcHandler,
  type JsonRpcRequest,
  type JsonRpcResponse,
} from '@quorum-gate/blockchain';

export class ErgoRestHandler implements BlockchainRpcHandler {
  readonly chainId = 'ergo';
  readonly name = 'Ergo';

  supportedMethods(): string[] {
    return [];
  }

  identifyMethod(request: JsonRpcRequest): string {
    return request.method;
  }

  validateRequest(): JsonRpcRequest {
    throw new JsonRpcError(-32601, 'Ergo supports REST requests only');
  }

  validateResponse(): JsonRpcResponse {
    throw new Error('Ergo supports REST responses only');
  }

  normalizationRules() {
    return [];
  }

  normalizeListenerChainId(value: unknown): string | undefined {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return undefined;
    }
    const listener = value as Record<string, unknown>;
    return listener['nodeType'] === 'ergo' ? 'ergo' : undefined;
  }

  createErrorResponse(id: string | number | null, code: number, message: string, data?: unknown): JsonRpcResponse {
    return {
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    };
  }
}
