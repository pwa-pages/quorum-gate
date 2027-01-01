import { performance } from 'node:perf_hooks';
import type { FastifyInstance } from 'fastify';

import { canonicalLosslessJson, isValidQuorum, verifyQuorum } from '@quorum-gate/core';
import { parseTree } from 'jsonc-parser';
import { ERGO_API_OPERATIONS, ergoConsensusStrategy, ergoDiagnosticIdentityKey, findErgoApiOperation, normalizeErgoTransactionTotal, type ErgoApiOperation } from '@quorum-gate/blockchain-ergo';
import type { RpcListener, UpstreamEndpoint } from '@quorum-gate/shared-types';

import type { GatewayConfig } from './config';
import { createDiagnostics, type ProviderOutcome } from './diagnostics';
import { isRecord } from './errors';
import type { MonitoringStoreApi } from './monitoring-store';
import type { RpcVerificationService } from './rpc-verification';
import { UpstreamQueueFullError, type UpstreamSemaphore } from './upstream-semaphore';
import { captureProductionTestAnalysis, PRODUCTION_ANALYSIS_HEADER } from './production-test-analysis';
import { createRestRequestMetadata } from './rest-request-metadata';

export interface ErgoRestRouteContext {
  app: FastifyInstance;
  config: GatewayConfig;
  listeners: Map<string, RpcListener>;
  semaphore: UpstreamSemaphore;
  verification: RpcVerificationService;
  monitoringStore: MonitoringStoreApi;
}

export function registerErgoRestRoutes(ctx: ErgoRestRouteContext): void {
  const { app, config, listeners, semaphore, verification, monitoringStore } = ctx;
  const submissionCursors = new Map<string, number>();
  app.route<{
    Params: { listenerSlug: string; '*': string };
    Querystring: Record<string, unknown>;
  }>({
    method: ['GET', 'POST', 'HEAD'],
    url: '/rest/:listenerSlug/*',
    handler: async (request, reply) => {
      const listener = [...listeners.values()].find((item) => item.slug === request.params.listenerSlug);
      if (!listener || !listener.enabled || listener.blockchain !== 'ergo') {
        return reply.code(404).send({ error: 'Ergo REST listener not found or disabled' });
      }

      const pathSegments = decodePathSegments(request.params['*'] ?? '');
      if (!pathSegments) {
        return reply.code(400).send({ error: 'Invalid Ergo endpoint path' });
      }
      const path = `/${pathSegments.join('/')}`;
      const operation = findErgoApiOperation(request.method, path);
      if (!operation) {
        return reply.code(404).send({ error: 'Ergo operation is not supported' });
      }

      const pathValues = pathParameters(operation, pathSegments);
      if (!pathValues) {
        return reply.code(400).send({ error: 'Invalid Ergo path parameters' });
      }
      const query = buildQuery(operation, request.query);
      if (!query) {
        return reply.code(400).send({ error: 'Invalid Ergo query parameters' });
      }
      const rawBody = typeof request.body === 'string' ? request.body : undefined;
      if (!validateBody(operation, rawBody, request.headers['content-type'])) {
        return reply.code(400).send({ error: 'Invalid Ergo request body' });
      }

      const upstreamPath = buildUpstreamPath(operation, pathValues);
      if (!upstreamPath) {
        return reply.code(400).send({ error: 'Invalid Ergo path parameters' });
      }
      const started = performance.now();
      const timeoutMs = listener.timeoutMs;
      const maxResponseBytes = config.maxResponseBytes;
      const metadata = createRestRequestMetadata(operation, request.raw.url ?? request.url, listener.endpoints);
      if (operation.executionMode === 'forward') {
        const submissionProviders = listener.endpoints.filter(
          (endpoint) =>
            endpoint.enabled && endpoint.transactionSubmissionEnabled === true,
        );
        if (submissionProviders.length === 0) {
          return reply.code(409).send({
            error: 'No enabled Ergo endpoint allows signed transaction submission',
          });
        }
        const cursor = submissionCursors.get(listener.id) ?? 0;
        const provider = submissionProviders[cursor % submissionProviders.length];
        submissionCursors.set(
          listener.id,
          (cursor + 1) % submissionProviders.length,
        );
        return forwardTransaction(
          {
            operation,
            listener,
            provider,
            eligibleProviderCount: submissionProviders.length,
            upstreamPath,
            query,
            body: rawBody ?? '',
            timeoutMs,
            maxResponseBytes,
            diagnosticMaxBytes: config.diagnosticMaxBytes,
            started,
            semaphore,
            verification,
            monitoringStore,
            logger: app.log,
            allowPrivate: config.managementApi.allowPrivateUpstreams,
            metadata,
          },
          reply,
        );
      }

      const endpoints = listener.endpoints.filter((endpoint) => endpoint.enabled);
      if (!isValidQuorum(listener.quorum, endpoints.length)) {
        return reply.code(400).send({ error: 'Invalid quorum configuration' });
      }
      const controller = new AbortController();
      const timeoutReason = new Error('Upstream request timed out');
      const timeout = setTimeout(() => controller.abort(timeoutReason), timeoutMs);
      const cancel = () => controller.abort(new Error('Client request cancelled'));
      const close = () => { if (!reply.raw.writableEnded) {cancel();} };
      request.raw.once('aborted', cancel);
      reply.raw.once('close', close);
      const group = Symbol(`ergo-rest-${operation.operationId}`);
      const upstreamUrls = new Map<string, string[]>();
      const outcomes = await Promise.all(
        endpoints.map(async (endpoint): Promise<ProviderOutcome> => {
          let queueDurationMs: number | undefined;
          const providerStartedAt = performance.now();
          try {
            const outcome = await semaphore.run(
              () =>
                verification.callRestProvider(
                  endpoint,
                  {
                    method: operation.method,
                    path: upstreamPath,
                    query,
                    ...(rawBody === undefined ? {} : { body: rawBody }),
                    onRequestUrl: (url, redirect) => {
                      const urls = upstreamUrls.get(endpoint.id) ?? [];
                      urls.push(metadata.upstreamUrl(url, endpoint, redirect));
                      upstreamUrls.set(endpoint.id, urls);
                    },
                  },
                  Math.max(1, timeoutMs - (performance.now() - started)),
                  maxResponseBytes,
                  controller.signal,
                ),
              group,
              controller.signal,
              (duration) => {
                queueDurationMs = duration;
              },
            );
            return {
              ...outcome,
              ...(queueDurationMs === undefined ? {} : { queueDurationMs }),
              startedAtMs: providerStartedAt,
            };
          } catch (error) {
            let status: ProviderOutcome['status'] = 'unavailable';
            if (controller.signal.aborted) {
              status = controller.signal.reason === timeoutReason ? 'timed-out' : 'cancelled';
            }
            return {
              endpoint,
              status,
              error: error instanceof Error ? error.message : String(error),
              ...(error instanceof UpstreamQueueFullError ? { failureKind: 'queue-full' as const } : {}),
              contacted: false,
              startedAtMs: providerStartedAt,
              ...(queueDurationMs === undefined ? {} : { queueDurationMs }),
              totalDurationMs: performance.now() - providerStartedAt,
            };
          }
        }),
      ).finally(() => {
        clearTimeout(timeout);
        request.raw.off('aborted', cancel);
        reply.raw.off('close', close);
      });

      if (controller.signal.aborted && controller.signal.reason?.message === 'Client request cancelled') {
        return reply;
      }

      let valid = outcomes.filter(
        (outcome): outcome is ProviderOutcome & { body: string; normalized: string } =>
          outcome.status === 'valid' && outcome.body !== undefined && outcome.normalized !== undefined,
      );
      const requestStrategy = ergoConsensusStrategy(operation, query);
      const heightStrategy = operation.consensusStrategy ? requestStrategy : undefined;
      const strategy = requestStrategy.id === 'strict-equality' ? undefined : requestStrategy;
      if (heightStrategy) {
        valid = valid.filter((outcome) => {
          if (outcome.httpStatus !== undefined && outcome.httpStatus >= 200 && outcome.httpStatus < 300) {
            return true;
          }
          outcome.status = 'invalid';
          outcome.error = 'Unsuccessful HTTP response';
          return false;
        });
      }
      const structuralDecision = strategy ? undefined : verifyQuorum(
        valid.map((outcome) => ({
          endpointId: outcome.endpoint.id,
          normalized: outcome.normalized,
          original: outcome,
        })),
        listener.quorum,
        endpoints.length,
      );
      const heightDecision = strategy?.evaluate({
        responses: valid.map((outcome) => ({
          endpointId: outcome.endpoint.id, original: outcome.body, normalized: outcome.normalized,
        })),
        requiredQuorum: listener.quorum, totalEndpoints: endpoints.length, remainingEndpoints: 0, finished: true,
      });
      if (heightDecision?.state === 'pending') {throw new Error('Consensus remained pending after all providers completed');}
      const invalidIds = heightDecision?.diagnostics?.['invalidEndpoints'];
      if (Array.isArray(invalidIds)) {
        for (const outcome of valid) {
          if (invalidIds.includes(outcome.endpoint.id)) {
            outcome.status = 'invalid';
            outcome.error = heightStrategy ? 'Invalid or missing fullHeight' : 'Invalid transaction count response';
          }
        }
        valid = valid.filter((outcome) => outcome.status === 'valid');
      }
      let selected = structuralDecision?.original;
      if (heightDecision) {
        selected = heightDecision.state === 'accepted'
          ? valid.find((outcome) => outcome.endpoint.id === heightDecision.endpointId)
          : undefined;
      }
      const decisionGroups = heightDecision?.groups ?? structuralDecision?.groups ?? [];
      const agreeingIds = heightDecision
        ? heightDecision.supportingEndpoints
        : decisionGroups.find((group) => group.endpointIds.length >= listener.quorum)?.endpointIds ?? [];
      const comparedIds = decisionGroups[0]?.endpointIds ?? [];
      const disagreed = heightStrategy ? [] : heightDecision?.disagreeingEndpoints ?? decisionGroups.flatMap((group) => group.endpointIds).filter((id) => !comparedIds.includes(id));
      const groups = decisionGroups.map((group) => ({
        endpointIds: group.endpointIds,
        count: group.endpointIds.length,
      }));
      let rejectionReason = 'No matching provider quorum';
      if (valid.length < listener.quorum) {
        rejectionReason = 'Insufficient valid responses';
      } else if (heightDecision?.state === 'rejected') {
        rejectionReason = heightDecision.reason;
      }
      const details = {
        restRequest: metadata.request,
        groups,
        consensus: {
          strategy: strategy?.id ?? 'rest-structural-quorum',
          agreement: strategy?.agreement ?? ('exact' as const),
          requiredQuorum: listener.quorum,
          validResponses: valid.length,
          decision: selected ? ('accepted' as const) : ('rejected' as const),
          ...(selected ? { selectedEndpoint: selected.endpoint.id } : {}),
          ...(!selected ? { rejectionReason } : {}),
          ...(heightDecision?.diagnostics ? { diagnostics: heightDecision.diagnostics } : {}),
        },
        outcomes: outcomes.map((outcome) => {
          let status: 'matching' | 'unresolved' | 'disagreeing' | Exclude<ProviderOutcome['status'], 'valid'> =
            outcome.status === 'valid' ? 'unresolved' : outcome.status;
          if (outcome.status === 'valid') {
            if (agreeingIds.includes(outcome.endpoint.id)) {status = 'matching';}
            else if (disagreed.includes(outcome.endpoint.id)) {status = 'disagreeing';}
          }
          return {
            endpointId: outcome.endpoint.id,
            endpointName: outcome.endpoint.name,
            status,
            ...(upstreamUrls.has(outcome.endpoint.id) ? { upstreamUrls: upstreamUrls.get(outcome.endpoint.id) } : {}),
          };
        }),
      };
      const rejection = {
        error: 'Quorum verification failed',
        required: listener.quorum,
        agreeing: agreeingIds.length,
      };
      let diagnostics;
      if (listener.diagnosticResponses !== false) {
        try {
          diagnostics = createDiagnostics(
            restDiagnosticOutcomes(outcomes, strategy?.id === 'ergo-transaction-page'), decisionGroups, [], rawBody,
            selected ? selected.body : JSON.stringify(rejection), details.consensus,
            !selected && (!strategy || strategy.id === 'ergo-transaction-page'),
            { maxBytes: config.diagnosticMaxBytes, identityKey: (path) => ergoDiagnosticIdentityKey(operation.operationId, path) },
          );
        } catch (error) {
          app.log.warn({ err: error }, 'Ergo request diagnostics could not be recorded');
        }
      }
      try {
        captureProductionTestAnalysis(request.headers[PRODUCTION_ANALYSIS_HEADER], listener.id, outcomes, details);
      } catch (error) {
        app.log.warn({ err: error }, 'Production test analysis could not be captured');
      }
      try {
        monitoringStore.record({
          listenerId: listener.id,
          blockchain: listener.blockchain,
          method: operation.operationId,
          consensusStrategy: strategy?.id ?? 'rest-structural-quorum',
          executionMode: 'quorum-verified',
          quorum: listener.quorum,
          totalProviders: endpoints.length,
          agreeingProviders: agreeingIds.length,
          disagreements: disagreed.length,
          disagreeingEndpointIds: disagreed,
          outcome: selected ? 'success' : valid.length < listener.quorum ? 'failed' : 'rejected',
          errorCode: selected ? null : 502,
          durationMs: performance.now() - started,
          providers: outcomes,
          details,
          ...(diagnostics ? { diagnostics } : {}),
          diagnosticsEnabled: listener.diagnosticResponses !== false,
        });
      } catch (error) {
        app.log.warn({ err: error }, 'Ergo REST monitoring event could not be recorded');
      }

      if (!selected) {
        return reply.header('x-quorumgate-verification', 'rejected').code(502).type('application/json').send(rejection);
      }
      reply.header('x-quorumgate-verification', 'accepted');
      if (heightStrategy) {reply.header('x-quorumgate-verification-scope', 'fullHeight-selection');}
      else if (strategy?.id === 'ergo-transaction-count-selection') {reply.header('x-quorumgate-verification-scope', 'transaction-count-selection');}
      else if (strategy?.id === 'ergo-transaction-page') {reply.header('x-quorumgate-verification-scope', 'transaction-page-except-total');}
      reply.code(selected.httpStatus ?? 200);
      if (operation.responseContentType) {
        reply.type(operation.responseContentType);
      }
      return reply.send(selected.body);
    },
  });
}

function decodePathSegments(value: string): string[] | undefined {
  const segments = value.split('/');
  const decoded: string[] = [];
  for (const segment of segments) {
    let part: string;
    try {
      part = decodeURIComponent(segment);
    } catch {
      return undefined;
    }
    if (!part || part === '.' || part === '..' || /[\\/\u0000-\u001f\u007f]/.test(part)) {
      return undefined;
    }
    decoded.push(part);
  }
  return decoded;
}

function pathParameters(operation: ErgoApiOperation, pathSegments: string[]): Record<string, string> | undefined {
  const template = operation.path.split('/').filter(Boolean);
  if (template.length !== pathSegments.length) {
    return undefined;
  }
  const result: Record<string, string> = {};
  for (const [index, segment] of template.entries()) {
    if (segment.startsWith('{') && segment.endsWith('}')) {
      const name = segment.slice(1, -1);
      const value = pathSegments[index];
      if (!value || !isValidParameter(operation.pathParameters, name, value)) {
        return undefined;
      }
      result[name] = value;
    } else if (segment !== pathSegments[index]) {
      return undefined;
    }
  }
  return result;
}

function buildUpstreamPath(operation: ErgoApiOperation, values: Record<string, string>): string | undefined {
  const parts = operation.path.split('/').filter(Boolean);
  const built: string[] = [];
  for (const part of parts) {
    if (part.startsWith('{') && part.endsWith('}')) {
      const value = values[part.slice(1, -1)];
      if (value === undefined) {
        return undefined;
      }
      built.push(encodeURIComponent(value));
    } else {
      built.push(part);
    }
  }
  return `/${built.join('/')}`;
}

function buildQuery(operation: ErgoApiOperation, value: unknown): URLSearchParams | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const allowed = new Map(operation.queryParameters.map((parameter) => [parameter.name, parameter]));
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    return undefined;
  }
  const query = new URLSearchParams();
  for (const parameter of operation.queryParameters) {
    const raw = value[parameter.name];
    if (raw === undefined) {
      if (parameter.required) {
        return undefined;
      }
      continue;
    }
    if (typeof raw !== 'string' || !isValidParameter(operation.queryParameters, parameter.name, raw)) {
      return undefined;
    }
    query.append(parameter.name, raw);
  }
  return query;
}

function isValidParameter(
  parameters: readonly ErgoApiOperation['pathParameters'][number][],
  name: string,
  value: string,
): boolean {
  const definition = parameters.find((parameter) => parameter.name === name);
  if (!definition || value.length === 0) {
    return false;
  }
  if (definition.type === 'integer' || definition.type === 'number') {
    if (!/^-?(?:0|[1-9]\d*)$/.test(value)) {
      return false;
    }
    if (definition.format === 'int32') {
      const number = Number(value);
      return Number.isSafeInteger(number) && number >= -2147483648 && number <= 2147483647;
    }
    if (definition.format === 'int64') {
      try {
        const integer = BigInt(value);
        return integer >= BigInt('-9223372036854775808') && integer <= BigInt('9223372036854775807');
      } catch {
        return false;
      }
    }
  }
  if (definition.type === 'boolean') {
    return value === 'true' || value === 'false';
  }
  return !/[\\/\u0000-\u001f\u007f]/.test(value);
}

function validateBody(
  operation: ErgoApiOperation,
  body: string | undefined,
  contentType: string | string[] | undefined,
): boolean {
  if (!operation.requestBody) {
    return body === undefined || body.length === 0;
  }
  if (
    body === undefined ||
    (contentType !== undefined &&
      !(Array.isArray(contentType) ? contentType[0] : contentType)
        .toLowerCase()
        .startsWith(operation.requestBody.contentType))
  ) {
    return false;
  }
  try {
    canonicalLosslessJson(body);
    const root = parseTree(body);
    if (!root) {
      return false;
    }
    if (operation.requestBody.schema === 'string') {
      return root.type === 'string';
    }
    if (operation.requestBody.schema === 'array') {
      return root.type === 'array';
    }
    return root.type === 'object';
  } catch {
    return false;
  }
}

export function prepareErgoRestRequest(
  operation: ErgoApiOperation,
  pathParameterValues: unknown,
  queryParameterValues: unknown,
  body: string | undefined,
  contentType: string | string[] | undefined,
) {
  if (!isRecord(pathParameterValues)) {
    return undefined;
  }
  const pathValues: Record<string, string> = {};
  for (const parameter of operation.pathParameters) {
    const value = pathParameterValues[parameter.name];
    if (typeof value !== 'string' || !isValidParameter(operation.pathParameters, parameter.name, value)) {
      return undefined;
    }
    pathValues[parameter.name] = value;
  }
  const path = buildUpstreamPath(operation, pathValues);
  const query = buildQuery(operation, queryParameterValues);
  if (!path || !query || !validateBody(operation, body, contentType)) {
    return undefined;
  }
  return {
    method: operation.method,
    path,
    query,
    ...(body === undefined ? {} : { body }),
  } as const;
}

async function forwardTransaction(
  args: {
    operation: ErgoApiOperation;
    listener: RpcListener;
    provider: UpstreamEndpoint;
    eligibleProviderCount: number;
    upstreamPath: string;
    query: URLSearchParams;
    body: string;
    timeoutMs: number;
    maxResponseBytes: number;
    diagnosticMaxBytes: number;
    started: number;
    semaphore: UpstreamSemaphore;
    verification: RpcVerificationService;
    monitoringStore: MonitoringStoreApi;
    logger: FastifyInstance['log'];
    allowPrivate: boolean;
    metadata: ReturnType<typeof createRestRequestMetadata>;
  },
  reply: import('fastify').FastifyReply,
) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(new Error('Upstream request timed out')), args.timeoutMs);
  let outcome: ProviderOutcome;
  const upstreamUrls: string[] = [];
  try {
    outcome = await args.semaphore.run(
      () =>
        args.verification.callRestProvider(
          args.provider,
          {
            method: args.operation.method,
            path: args.upstreamPath,
            query: args.query,
            body: args.body,
            followRedirects: false,
            onRequestUrl: (url, redirect) => {
              upstreamUrls.push(args.metadata.upstreamUrl(url, args.provider, redirect));
            },
          },
          args.timeoutMs,
          args.maxResponseBytes,
          controller.signal,
        ),
      Symbol('ergo-transaction-submit'),
      controller.signal,
    );
  } finally {
    clearTimeout(timeout);
  }
  const success = outcome.status === 'valid' && outcome.body !== undefined;
  const mode = 'single-provider-forwarded' as const;
  const ambiguousResponse = {
    error: 'Transaction submission outcome is ambiguous; check the selected node before retrying.',
    forwarded: true,
  };
  const responseBody = success
    ? outcome.body
    : outcome.httpStatus !== undefined
      ? (outcome.rawBody ?? '')
      : JSON.stringify(ambiguousResponse);
  let diagnostics;
  if (args.listener.diagnosticResponses !== false) {
    try {
      diagnostics = createDiagnostics(restDiagnosticOutcomes([outcome]), [], [], args.body, responseBody,
        undefined, false, { maxBytes: args.diagnosticMaxBytes });
    } catch (error) {
      args.logger.warn({ err: error }, 'Ergo request diagnostics could not be recorded');
    }
  }
  try {
    args.monitoringStore.record({
      listenerId: args.listener.id,
      blockchain: args.listener.blockchain,
      method: args.operation.operationId,
      consensusStrategy: 'single-provider-forward',
      executionMode: mode,
      quorum: args.listener.quorum,
      totalProviders: args.eligibleProviderCount,
      agreeingProviders: 0,
      disagreements: 0,
      disagreeingEndpointIds: [],
      outcome: success ? 'success' : 'failed',
      errorCode: success ? null : (outcome.httpStatus ?? 502),
      durationMs: performance.now() - args.started,
      providers: [outcome],
      details: {
        restRequest: args.metadata.request,
        groups: [],
        outcomes: [{
          endpointId: args.provider.id,
          endpointName: args.provider.name,
          status: outcome.status === 'valid' ? 'response' : outcome.status,
          ...(upstreamUrls.length ? { upstreamUrls } : {}),
        }],
      },
      ...(diagnostics ? { diagnostics } : {}),
      diagnosticsEnabled: args.listener.diagnosticResponses !== false,
    });
  } catch (error) {
    args.logger.warn({ err: error }, 'Ergo transaction forwarding event could not be recorded');
  }
  if (success) {
    reply.code(outcome.httpStatus ?? 200);
    reply.header('X-QuorumGate-Execution-Mode', mode);
    return reply.type(args.operation.responseContentType ?? 'application/json').send(outcome.body);
  }
  if (outcome.httpStatus !== undefined) {
    return reply
      .code(outcome.httpStatus)
      .header('X-QuorumGate-Execution-Mode', mode)
      .type(args.operation.responseContentType ?? 'application/json')
      .send(outcome.rawBody ?? '');
  }
  return reply.code(502).header('X-QuorumGate-Execution-Mode', mode).send(ambiguousResponse);
}

export function ergoApiCatalogue(): readonly ErgoApiOperation[] {
  return ERGO_API_OPERATIONS;
}

function restDiagnosticOutcomes(outcomes: ProviderOutcome[], normalizeTotal = false): ProviderOutcome[] {
  return outcomes.map((outcome) => {
    const prefix = `${outcome.httpStatus}:`;
    const normalized = normalizeTotal && outcome.body !== undefined && outcome.normalized !== undefined
      ? normalizeErgoTransactionTotal(outcome.body, outcome.normalized)
      : outcome.normalized;
    return normalized?.startsWith(prefix)
      ? { ...outcome, normalized: normalized.slice(prefix.length) || undefined }
      : outcome;
  });
}
