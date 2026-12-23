import { performance } from 'node:perf_hooks';

import { parseTree } from 'jsonc-parser';
import type { FastifyInstance } from 'fastify';

import { parseStrictJson } from '@quorum-gate/core';
import type { BlockchainHandlerRegistry } from '@quorum-gate/blockchain';
import type { RpcListener } from '@quorum-gate/shared-types';

import type { GatewayConfig } from './config';
import type { UpstreamSemaphore } from './upstream-semaphore';
import { processRpcEntry } from './rpc-entry';
import { jsonRpcError } from './errors';
import type { MonitoringStoreApi } from './monitoring-store';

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
      const started = performance.now();
      const endpoints = snapshot.endpoints.filter(
        (endpoint) => endpoint.enabled,
      );
      const deadline = started + snapshot.timeoutMs;
      const processEntry = (
        entry: unknown,
        body: string,
        isBatch: boolean,
        parseError = false,
      ): Promise<string | undefined> =>
        processRpcEntry({
          app,
          config,
          snapshot,
          endpoints,
          blockchainHandlers,
          semaphore,
          monitoringStore,
          entry,
          body,
          isBatch,
          parseError,
          deadline,
        });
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
