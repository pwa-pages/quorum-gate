import { performance } from 'node:perf_hooks';
import {
  canonicalJson,
  canonicalLosslessJson,
  type ConsensusStrategy,
  type ConsensusContext,
} from '@quorum-gate/core';
import type { BlockchainRpcHandler, JsonRpcRequest } from '@quorum-gate/blockchain';
import type { EndpointTestResult, UpstreamEndpoint } from '@quorum-gate/shared-types';
import type { GatewayConfig } from './config';
import { postUpstream, requestUpstream, UpstreamHttpError } from './upstream';
import { UpstreamQueueFullError, type UpstreamSemaphore } from './upstream-semaphore';
import type { ProviderOutcome } from './diagnostics';
import { errorMessage } from './errors';
import { parseTree } from 'jsonc-parser';

interface ProviderCall {
  endpoint: UpstreamEndpoint;
  request: JsonRpcRequest;
  requestBody: string;
  handler: BlockchainRpcHandler;
  timeoutMs: number;
  maxResponseBytes?: number;
  signal: AbortSignal;
}

interface ProviderCollection {
  endpoints: UpstreamEndpoint[];
  quorum: number;
  timeoutMs: number;
  request: JsonRpcRequest;
  requestBody: string;
  handler: BlockchainRpcHandler;
  strategy: ConsensusStrategy;
  collectAll?: boolean;
  externalSignal?: AbortSignal;
}

export interface RestProviderRequest {
  method: 'GET' | 'POST' | 'HEAD';
  path: string;
  query: URLSearchParams;
  body?: string;
  followRedirects?: boolean;
  onRequestUrl?: (url: URL, redirect: number) => void;
}

function networkFailureKind(error: unknown): 'dns' | 'connection' | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return undefined;
  }
  if (error.code === 'ENOTFOUND' || error.code === 'EAI_AGAIN') {
    return 'dns';
  }
  if (['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH'].includes(String(error.code))) {
    return 'connection';
  }
  return undefined;
}

export class RpcVerificationService {
  constructor(
    private readonly config: GatewayConfig,
    private readonly semaphore: UpstreamSemaphore,
  ) {}

  async callProvider({
    endpoint,
    request,
    requestBody,
    handler,
    timeoutMs,
    maxResponseBytes,
    signal,
  }: ProviderCall): Promise<ProviderOutcome> {
    const started = performance.now();
    let httpStatus: number | undefined;
    let httpDurationMs: number | undefined;
    let bodyDurationMs: number | undefined;
    try {
      const result = await postUpstream(endpoint, requestBody, {
        timeoutMs,
        maxResponseBytes: maxResponseBytes ?? this.config.maxResponseBytes,
        allowPrivate: this.config.managementApi.allowPrivateUpstreams,
        signal,
        onStatus: (status) => {
          httpStatus = status;
        },
      });
      signal.throwIfAborted();
      httpDurationMs = result.latencyMs;
      bodyDurationMs = result.latencyMs;
      let normalized: string;
      try {
        const validationStarted = performance.now();
        const validated = handler.validateResponse(result.body, request);
        const validationDurationMs = performance.now() - validationStarted;
        const rules = handler.normalizationRules(request);
        const normalizationStarted = performance.now();
        normalized = handler.normalizeResponse
          ? handler.normalizeResponse(result.body, validated, rules)
          : canonicalJson(result.body, rules);
        const normalizationDurationMs = performance.now() - normalizationStarted;
        return {
          endpoint,
          body: result.body,
          normalized,
          latencyMs: performance.now() - started,
          httpStatus: result.statusCode,
          httpDurationMs,
          bodyDurationMs,
          validationDurationMs,
          normalizationDurationMs,
          totalDurationMs: performance.now() - started,
          status: 'valid',
        };
      } catch (error) {
        return {
          endpoint,
          error: errorMessage(error),
          latencyMs: result.latencyMs,
          httpStatus: result.statusCode,
          rawBody: result.body,
          status: 'invalid',
        };
      }
    } catch (error) {
      let message = errorMessage(error);

      if (signal.aborted) {
        message = errorMessage(signal.reason);
      }

      let outcomeHttpStatus: number | undefined;

      if (httpStatus !== undefined) {
        outcomeHttpStatus = httpStatus;
      } else if (error instanceof UpstreamHttpError) {
        outcomeHttpStatus = error.statusCode;
      }

      let status: ProviderOutcome['status'] = 'unavailable';

      if (signal.aborted && message.includes('cancelled')) {
        status = 'cancelled';
      } else if (message.toLowerCase().includes('timed out')) {
        status = 'timed-out';
      }

      return {
        endpoint,
        error: message,
        ...(!signal.aborted && networkFailureKind(error) ? { failureKind: networkFailureKind(error) } : {}),
        latencyMs: performance.now() - started,
        ...(error instanceof UpstreamHttpError ? { rawBody: error.body } : {}),
        ...(outcomeHttpStatus !== undefined ? { httpStatus: outcomeHttpStatus } : {}),
        status,
      };
    }
  }

  async callRestProvider(
    endpoint: UpstreamEndpoint,
    request: RestProviderRequest,
    timeoutMs: number,
    maxResponseBytes: number,
    signal: AbortSignal,
  ): Promise<ProviderOutcome> {
    const started = performance.now();
    let httpStatus: number | undefined;
    try {
      const result = await requestUpstream(endpoint, {
        ...request,
        timeoutMs,
        maxResponseBytes,
        allowPrivate: this.config.managementApi.allowPrivateUpstreams,
        signal,
        acceptStatuses: [404],
        onStatus: (status) => {
          httpStatus = status;
        },
      });
      signal.throwIfAborted();
      const validationStarted = performance.now();
      let canonical: string;
      try {
        canonical = result.body.length ? canonicalLosslessJson(result.body) : '';
      } catch (error) {
        return {
          endpoint,
          status: 'invalid',
          error: errorMessage(error),
          httpStatus: result.statusCode,
          rawBody: result.body,
          latencyMs: performance.now() - started,
          contacted: true,
        };
      }
      const validationDurationMs = performance.now() - validationStarted;
      return {
        endpoint,
        body: result.body,
        normalized: `${result.statusCode}:${canonical}`,
        latencyMs: performance.now() - started,
        httpStatus: result.statusCode,
        httpDurationMs: result.latencyMs,
        bodyDurationMs: result.latencyMs,
        validationDurationMs,
        normalizationDurationMs: 0,
        totalDurationMs: performance.now() - started,
        status: 'valid',
        contacted: true,
      };
    } catch (error) {
      const message = signal.aborted
        ? errorMessage(signal.reason)
        : errorMessage(error);
      let status: ProviderOutcome['status'] = 'unavailable';
      if (signal.aborted) {
        status = message.toLowerCase().includes('timed out')
          ? 'timed-out'
          : 'cancelled';
      } else if (error instanceof UpstreamHttpError) {
        httpStatus = error.statusCode;
        status = 'invalid';
      } else if (message.toLowerCase().includes('timed out')) {
        status = 'timed-out';
      }
      return {
        endpoint,
        error: message,
        ...(!signal.aborted && networkFailureKind(error) ? { failureKind: networkFailureKind(error) } : {}),
        latencyMs: performance.now() - started,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
        ...(error instanceof UpstreamHttpError ? { rawBody: error.body } : {}),
        status,
        contacted: true,
      };
    }
  }

  async collectProviderOutcomes({
    endpoints,
    quorum,
    timeoutMs,
    request,
    requestBody,
    handler,
    strategy,
    collectAll = false,
    externalSignal,
  }: ProviderCollection): Promise<ProviderOutcome[]> {
    const ordered = [...endpoints].sort((a, b) => {
      if (a.id < b.id) {
        return -1;
      }
      if (a.id > b.id) {
        return 1;
      }
      return 0;
    });
    const controllers = ordered.map(() => new AbortController());
    const outcomes: Array<ProviderOutcome | undefined> = ordered.map(() => undefined);
    const group = Symbol('verification');
    const deadline = performance.now() + timeoutMs;
    const deadlineError = new Error('Upstream request timed out');
    const cancellation = new Error('Upstream request cancelled after verification decision');
    const timer = setTimeout(() => controllers.forEach((controller) => controller.abort(deadlineError)), timeoutMs);
    const onExternalAbort = () => {
      controllers.forEach((controller) =>
        controller.abort(externalSignal?.reason ?? new Error('Upstream request cancelled')),
      );
    };
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    if (externalSignal?.aborted) {
      onExternalAbort();
    }
    let next = 0;

    const cancelUnnecessary = (): void => {
      if (collectAll) {
        return;
      }
      const settled = outcomes.filter((outcome): outcome is ProviderOutcome => outcome !== undefined);
      const context: ConsensusContext = {
        responses: settled.flatMap((outcome) =>
          outcome.body !== undefined && outcome.normalized !== undefined
            ? [
                {
                  endpointId: outcome.endpoint.id,
                  original: outcome.body,
                  normalized: outcome.normalized,
                },
              ]
            : [],
        ),
        requiredQuorum: quorum,
        totalEndpoints: ordered.length,
        remainingEndpoints: ordered.length - settled.length,
        finished: settled.length === ordered.length || performance.now() >= deadline,
      };
      const progress = strategy.evaluate(context);
      if (progress.state === 'pending') {
        return;
      }
      controllers.forEach((controller, index) => {
        if (!outcomes[index] && (progress.state === 'rejected' || ordered[index].id > progress.endpointId)) {
          controller.abort(cancellation);
        }
      });
    };
    const worker = async (): Promise<void> => {
      while (next < ordered.length) {
        const index = next++;
        const endpoint = ordered[index];
        const signal = controllers[index].signal;
        let queueDurationMs: number | undefined;
        const providerStartedAt = performance.now();
        try {
          outcomes[index] = await this.semaphore.run(
            async () => {
              if (performance.now() >= deadline) {
                controllers[index].abort(deadlineError);
              }
              signal.throwIfAborted();
              const outcome = await this.callProvider({
                endpoint,
                request,
                requestBody,
                handler,
                timeoutMs: Math.max(1, deadline - performance.now()),
                signal,
              });
              if (performance.now() >= deadline && !signal.aborted) {
                controllers[index].abort(deadlineError);
                return {
                  endpoint,
                  status: 'timed-out' as const,
                  error: deadlineError.message,
                  latencyMs: outcome.latencyMs,
                  httpStatus: outcome.httpStatus,
                  contacted: true,
                };
              }
              return { ...outcome, contacted: true };
            },
            group,
            signal,
            (duration) => {
              queueDurationMs = duration;
            },
          );
          if (outcomes[index]) {
            outcomes[index] = {
              ...outcomes[index],
              queueDurationMs,
              startedAtMs: providerStartedAt,
              totalDurationMs: outcomes[index]?.totalDurationMs ?? outcomes[index]?.latencyMs,
            };
          }
        } catch (error) {
          let message = errorMessage(error);

          if (signal.aborted) {
            message = errorMessage(signal.reason);
          }

          let status: ProviderOutcome['status'] = 'unavailable';

          if (signal.aborted) {
            if (message.includes('timed out')) {
              status = 'timed-out';
            } else {
              status = 'cancelled';
            }
          }

          outcomes[index] = {
            endpoint,
            error: message,
            status,
            ...(error instanceof UpstreamQueueFullError ? { failureKind: 'queue-full' as const } : {}),
            startedAtMs: providerStartedAt,
            queueDurationMs,
            totalDurationMs: performance.now() - providerStartedAt,
          };
        }
        cancelUnnecessary();
      }
    };
    try {
      await Promise.all(
        Array.from(
          {
            length: Math.min(ordered.length, this.config.maxConcurrentUpstreamRequests),
          },
          () => worker(),
        ),
      );
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
    return outcomes.map((outcome) => {
      if (!outcome) {
        throw new Error('Missing upstream outcome');
      }
      return outcome;
    });
  }

  async testEndpoint(endpoint: UpstreamEndpoint, handler: BlockchainRpcHandler): Promise<EndpointTestResult> {
    if (handler.chainId === 'ergo') {
      try {
        const result = await requestUpstream(endpoint, {
          method: 'GET',
          path: '/info',
          timeoutMs: 10000,
          maxResponseBytes: this.config.maxResponseBytes,
          allowPrivate: this.config.managementApi.allowPrivateUpstreams,
        });
        canonicalLosslessJson(result.body);
        if (parseTree(result.body)?.type !== 'object') {
          throw new Error('Ergo /info response must be a JSON object');
        }
        return { endpointId: endpoint.id, success: true, latencyMs: result.latencyMs };
      } catch (error) {
        return { endpointId: endpoint.id, success: false, error: errorMessage(error) };
      }
    }
    const request: JsonRpcRequest = {
      jsonrpc: '2.0',
      method: 'web3_clientVersion',
      id: 1,
    };
    try {
      const result = await postUpstream(endpoint, JSON.stringify(request), {
        timeoutMs: 10000,
        maxResponseBytes: this.config.maxResponseBytes,
        allowPrivate: this.config.managementApi.allowPrivateUpstreams,
      });
      handler.validateResponse(result.body, request);
      return {
        endpointId: endpoint.id,
        success: true,
        latencyMs: result.latencyMs,
      };
    } catch (error) {
      return {
        endpointId: endpoint.id,
        success: false,
        error: errorMessage(error),
      };
    }
  }
}
