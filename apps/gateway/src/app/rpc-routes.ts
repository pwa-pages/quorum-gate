import { performance } from 'node:perf_hooks';

import { parseTree } from 'jsonc-parser';
import type { FastifyInstance } from 'fastify';

import {
  isValidQuorum,
  parseStrictJson,
  StrictEqualityConsensusStrategy,
  type JsonNormalizationRule,
} from '@quorum-gate/core';
import {
  JsonRpcError,
  type BlockchainHandlerRegistry,
} from '@quorum-gate/blockchain';
import type {
  RpcListener,
  VerificationDetails,
  VerificationDiagnostics,
} from '@quorum-gate/shared-types';

import type { GatewayConfig } from './config';
import type { UpstreamSemaphore } from './upstream-semaphore';
import { createDiagnostics, type ProviderOutcome } from './diagnostics';
import { collectProviderOutcomes } from './rpc-verification';
import { isRecord, jsonRpcError } from './errors';
import type { MonitoringEvent, MonitoringStoreApi } from './monitoring-store';

export interface RpcRouteContext {
  app: FastifyInstance;
  config: GatewayConfig;
  listeners: Map<string, RpcListener>;
  blockchainHandlers: BlockchainHandlerRegistry;
  semaphore: UpstreamSemaphore;
  monitoringStore: MonitoringStoreApi;
}

export function registerRpcRoute(ctx: RpcRouteContext): void {
  const {
    app,
    config,
    listeners,
    blockchainHandlers,
    semaphore,
    monitoringStore,
  } = ctx;
  app.post<{ Params: { listenerSlug: string } }>(
    '/rpc/:listenerSlug',
    async (request, reply) => {
      const listener = [...listeners.values()].find(
        (item) => item.slug === request.params.listenerSlug,
      );
      if (!listener || !listener.enabled) {
        return reply
          .code(404)
          .type('application/json')
          .send(
            jsonRpcError(null, -32004, 'RPC listener not found or disabled'),
          );
      }
      const snapshot = listener;
      const handler = blockchainHandlers.get(snapshot.blockchain);
      const started = performance.now();
      const endpoints = snapshot.endpoints.filter(
        (endpoint) => endpoint.enabled,
      );
      const deadline = started + snapshot.timeoutMs;
      const processEntry = async (
        entry: unknown,
        body: string,
        isBatch: boolean,
        parseError = false,
      ): Promise<string | undefined> => {
        const entryStarted = performance.now();
        let isNotification = false;
        const notificationCandidate =
          isRecord(entry) &&
          entry.jsonrpc === '2.0' &&
          typeof entry.method === 'string' &&
          (entry.params === undefined ||
            Array.isArray(entry.params) ||
            isRecord(entry.params)) &&
          !Object.prototype.hasOwnProperty.call(entry, 'id');
        let gatewayResponse: string | undefined;
        let providerOutcomes: ProviderOutcome[] = [];
        let agreeingProviders = 0;
        let disagreements = 0;
        let disagreeingEndpointIds: readonly string[] = [];
        let outcome: MonitoringEvent['outcome'] = 'failed';
        let errorCode: number | null = null;
        let method: string | null = null;
        let consensusStrategy = '';
        let details: VerificationDetails | undefined;
        let diagnostics: VerificationDiagnostics | undefined;
        let normalizationRules: JsonNormalizationRule[] = [];
        try {
          if (parseError) {
            throw new JsonRpcError(-32700, 'Parse error');
          }
          let validatedEntry = entry;
          if (isBatch) {
            try {
              validatedEntry = parseStrictJson(body);
            } catch {
              throw new JsonRpcError(-32600, 'Invalid Request');
            }
          }
          isNotification = notificationCandidate;
          if (!handler) {
            throw new JsonRpcError(-32005, 'Blockchain handler unavailable');
          }
          const validationBody =
            isNotification && isRecord(entry)
              ? JSON.stringify({ ...entry, id: null })
              : body;
          const validationValue =
            isNotification && isRecord(validatedEntry)
              ? { ...validatedEntry, id: null }
              : validatedEntry;
          const rpcRequest = handler.validateParsedRequest
            ? handler.validateParsedRequest(validationValue)
            : handler.validateRequest(validationBody);
          method = rpcRequest.method;
          if (!isValidQuorum(snapshot.quorum, endpoints.length)) {
            outcome = 'rejected';
            errorCode = -32001;
            gatewayResponse = jsonRpcError(
              rpcRequest.id,
              -32001,
              'Invalid quorum configuration',
              {
                required: snapshot.quorum,
                enabled: endpoints.length,
              },
            );
          } else {
            const strategy =
              handler.consensusStrategy?.(rpcRequest) ??
              new StrictEqualityConsensusStrategy();
            consensusStrategy = strategy.id;
            normalizationRules = handler.normalizationRules(rpcRequest);
            providerOutcomes = await collectProviderOutcomes(
              endpoints,
              snapshot.quorum,
              Math.max(0, deadline - performance.now()),
              rpcRequest,
              validationBody,
              handler,
              config,
              semaphore,
              strategy,
            );
            const valid = providerOutcomes.filter(
              (
                provider,
              ): provider is ProviderOutcome & {
                body: string;
                normalized: string;
              } =>
                provider.body !== undefined &&
                provider.normalized !== undefined,
            );
            const decision = strategy.evaluate({
              responses: valid.map((provider) => ({
                endpointId: provider.endpoint.id,
                original: provider.body,
                normalized: provider.normalized,
              })),
              requiredQuorum: snapshot.quorum,
              totalEndpoints: endpoints.length,
              remainingEndpoints: 0,
              finished: true,
            });
            if (decision.state === 'pending') {
              throw new Error(
                'Consensus strategy returned pending after collection finished',
              );
            }
            const accepted = decision.state === 'accepted';
            agreeingProviders = decision.supportingEndpoints.length;
            disagreements = decision.disagreeingEndpoints.length;
            disagreeingEndpointIds = decision.disagreeingEndpoints;
            const selected =
              decision.state === 'accepted'
                ? valid.find(
                    (provider) => provider.endpoint.id === decision.endpointId,
                  )
                : undefined;
            if (decision.state === 'accepted' && !selected) {
              throw new Error(
                'Consensus strategy selected an unavailable response',
              );
            }
            gatewayResponse = selected
              ? selected.body
              : jsonRpcError(
                  rpcRequest.id,
                  -32001,
                  'Quorum verification failed',
                  {
                    required: snapshot.quorum,
                    agreeing: agreeingProviders,
                    groups: decision.groups.map(
                      (group) => group.endpointIds.length,
                    ),
                  },
                );
            outcome = selected ? 'success' : 'rejected';
            errorCode = selected ? null : -32001;
            details = {
              groups: decision.groups.map((group) => ({
                endpointIds: [...group.endpointIds],
                count: group.endpointIds.length,
              })),
              consensus: {
                strategy: strategy.id,
                agreement: strategy.agreement,
                requiredQuorum: snapshot.quorum,
                validResponses: decision.validResponses,
                decision: accepted ? 'accepted' : 'rejected',
                ...(selected ? { selectedEndpoint: selected.endpoint.id } : {}),
                ...(!accepted && decision.state === 'rejected'
                  ? { rejectionReason: decision.reason }
                  : {}),
                ...(decision.diagnostics
                  ? { diagnostics: decision.diagnostics }
                  : {}),
              },
              outcomes: providerOutcomes.map((provider) => {
                let status: VerificationDetails['outcomes'][number]['status'];
                if (provider.status === 'valid') {
                  status = decision.supportingEndpoints.includes(
                    provider.endpoint.id,
                  )
                    ? 'matching'
                    : 'disagreeing';
                } else if (provider.status === 'invalid') {
                  status = 'invalid';
                } else {
                  status = provider.status;
                }

                return {
                  endpointId: provider.endpoint.id,
                  endpointName: provider.endpoint.name,
                  status,
                };
              }),
            };
          }
        } catch (error) {
          if (error instanceof JsonRpcError) {
            errorCode = error.code;
            gatewayResponse = jsonRpcError(
              error.id,
              error.code,
              error.message,
              error.data,
            );
          } else {
            errorCode = -32603;
            app.log.error({ err: error }, 'RPC request failed');
            const id =
              isRecord(entry) &&
              (typeof entry.id === 'string' ||
                (typeof entry.id === 'number' &&
                  Number.isSafeInteger(entry.id)) ||
                entry.id === null)
                ? entry.id
                : null;
            gatewayResponse = jsonRpcError(id, -32603, 'Internal error');
          }
        }
        if (snapshot.diagnosticResponses !== false && outcome !== 'success') {
          try {
            diagnostics = createDiagnostics(
              providerOutcomes,
              details?.groups ?? [],
              normalizationRules,
              body,
              gatewayResponse,
              details?.consensus,
            );
          } catch (error) {
            app.log.warn(
              { err: error },
              'Failure diagnostics could not be recorded',
            );
          }
        }
        try {
          monitoringStore.record({
            listenerId: snapshot.id,
            blockchain: snapshot.blockchain,
            method,
            consensusStrategy,
            quorum: snapshot.quorum,
            totalProviders: endpoints.length,
            agreeingProviders,
            disagreements,
            disagreeingEndpointIds,
            outcome,
            errorCode,
            durationMs: performance.now() - entryStarted,
            providers: providerOutcomes,
            ...(details ? { details } : {}),
            ...(diagnostics ? { diagnostics } : {}),
            diagnosticsEnabled: snapshot.diagnosticResponses !== false,
          });
        } catch (error) {
          app.log.warn(
            { err: error },
            'Monitoring event could not be recorded',
          );
        }
        return isNotification ? undefined : gatewayResponse;
      };
      let payload: unknown;
      const rawBody =
        typeof request.body === 'string'
          ? request.body
          : JSON.stringify(request.body);
      try {
        payload = JSON.parse(rawBody);
        if (!Array.isArray(payload)) {
          payload = parseStrictJson(rawBody);
        }
      } catch {
        const response = await processEntry(undefined, rawBody, false, true);
        return reply.type('application/json').send(response);
      }
      if (Array.isArray(payload)) {
        if (payload.length === 0 || payload.length > config.maxBatchSize) {
          const response = await processEntry(payload, rawBody, true);
          return reply.type('application/json').send(response);
        }
        const nodes = parseTree(rawBody)?.children;
        if (!nodes || nodes.length !== payload.length) {
          const response = await processEntry(undefined, rawBody, false, true);
          return reply.type('application/json').send(response);
        }
        const responses: Array<string | undefined> = new Array(payload.length);
        let next = 0;
        const workers = Math.max(
          1,
          Math.floor(
            config.maxConcurrentUpstreamRequests /
              Math.max(
                1,
                Math.min(
                  endpoints.length,
                  config.maxConcurrentUpstreamRequests,
                ),
              ),
          ),
        );
        await Promise.all(
          Array.from(
            { length: Math.min(workers, payload.length) },
            async () => {
              while (next < payload.length) {
                const index = next++;
                const node = nodes[index];
                responses[index] = await processEntry(
                  payload[index],
                  rawBody.slice(node.offset, node.offset + node.length),
                  true,
                );
              }
            },
          ),
        );
        const present = responses.filter(
          (response): response is string => response !== undefined,
        );
        if (!present.length) {
          return reply.code(204).send();
        }
        return reply.type('application/json').send(`[${present.join(',')}]`);
      }
      const response = await processEntry(payload, rawBody, false);
      if (response === undefined) {
        return reply.code(204).send();
      }
      return reply.type('application/json').send(response);
    },
  );
}
