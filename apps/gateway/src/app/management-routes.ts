import { createHash, timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';

import type { FastifyInstance, FastifyReply } from 'fastify';

import type { BlockchainHandlerRegistry } from '@quorum-gate/blockchain';
import type { RpcListener } from '@quorum-gate/shared-types';
import { parseStrictJson } from '@quorum-gate/core';

import type { GatewayConfig } from './config';
import type { ListenerConfigurationService } from './listener-config';
import type { MonitoringStoreApi } from './monitoring-store';
import type { MonitoringQueries } from './monitoring-queries';
import type { RpcVerificationService } from './rpc-verification';
import { parseBody, BadRequestError, isRecord, errorMessage } from './errors';
import {
  listenerForApi,
  normalizeEndpoint,
  normalizeListener,
  stripCredentials,
  withPreservedCredentials,
  withPreservedEndpointCredentials,
} from './listener-config';
import { registerMonitoringRoutes } from './monitoring-routes';

export interface ManagementRouteContext {
  app: FastifyInstance;
  config: GatewayConfig;
  listenerConfiguration: ListenerConfigurationService;
  listeners: Map<string, RpcListener>;
  blockchainHandlers: BlockchainHandlerRegistry;
  verification: RpcVerificationService;
  monitoringStore: MonitoringStoreApi;
  monitoringQueries?: MonitoringQueries;
  clearMonitoring: () => number;
  clearHistory: (listenerId: string) => void;
  metrics: () => Record<string, unknown>;
}

function assertConfigurationKeys(
  value: Record<string, unknown>,
  allowed: string[],
  label: string,
): void {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown !== undefined) {
    throw new BadRequestError(
      `${label} contains an unsupported field: ${unknown}`,
    );
  }
}

export function registerManagementRoutes(ctx: ManagementRouteContext): void {
  const {
    app,
    config,
    listenerConfiguration,
    listeners,
    blockchainHandlers,
    verification,
    monitoringStore,
    monitoringQueries,
    clearMonitoring,
    clearHistory,
    metrics,
  } = ctx;
  const saveListenerSet = (
    reply: FastifyReply,
    nextListeners: RpcListener[],
    statusCode = 200,
  ) => {
    try {
      listenerConfiguration.validate(nextListeners);
    } catch (error) {
      app.log.warn({ err: error }, 'Listener configuration was rejected');
      return reply.code(400).send({ error: errorMessage(error) });
    }
    listenerConfiguration.save(nextListeners);
    if (statusCode === 204) {
      return reply.code(204).send();
    }
    return reply
      .code(statusCode)
      .send(
        nextListeners.map((listener) =>
          listenerForApi(listener, monitoringStore),
        ),
      );
  };
  const configurationSnapshot = () => {
    const configuration = { version: 2, listeners: [...listeners.values()] };
    const revision = createHash('sha256')
      .update(JSON.stringify(configuration))
      .digest('hex');
    return { configuration, revision };
  };
  app.get('/api/health', async () => ({ status: 'ok' }));
  app.addHook('onRequest', async (request, reply) => {
    if (!request.url.startsWith('/api/') || request.url === '/api/health') {
      return;
    }
    if (!config.managementApi.bearerToken) {
      return reply.code(503).send({
        error: 'Management API authentication is not configured',
      });
    }
    const expected = Buffer.from(config.managementApi.bearerToken);
    const supplied = Buffer.from(
      request.headers.authorization?.replace(/^Bearer\s+/i, '') ?? '',
    );
    if (
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      return reply.code(401).send({ error: 'Unauthorized' });
    }
  });

  app.get('/api/blockchains', async () =>
    blockchainHandlers.list().map((handler) => ({
      id: handler.chainId,
      name: handler.name,
      methods: handler.supportedMethods(),
    })),
  );

  app.get('/api/metrics', async () => metrics());
  app.get('/api/listener-config', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return configurationSnapshot();
  });
  app.put('/api/listener-config', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const body = parseBody(request);
    if (
      !isRecord(body) ||
      typeof body.revision !== 'string' ||
      typeof body.text !== 'string'
    ) {
      throw new BadRequestError(
        'Configuration revision and JSON text are required',
      );
    }
    if (body.revision !== configurationSnapshot().revision) {
      return reply.code(409).send({
        error: 'Listener configuration changed since it was loaded. Reload before saving.',
      });
    }
    let value: unknown;
    try {
      value = parseStrictJson(body.text);
    } catch (error) {
      throw new BadRequestError(
        `Invalid configuration JSON: ${errorMessage(error)}`,
      );
    }
    if (
      !isRecord(value) ||
      value.version !== 2 ||
      !Array.isArray(value.listeners)
    ) {
      throw new BadRequestError(
        'Configuration must contain version 2 and a listeners array',
      );
    }
    assertConfigurationKeys(value, ['version', 'listeners'], 'Configuration');
    const nextListeners = value.listeners.map((item, index) => {
      const label = `Listener ${index + 1}`;
      if (
        !isRecord(item) ||
        typeof item.id !== 'string' ||
        !Array.isArray(item.endpoints)
      ) {
        throw new BadRequestError(
          `${label} must have an ID and endpoints array`,
        );
      }
      assertConfigurationKeys(
        item,
        [
          'id',
          'slug',
          'name',
          'blockchain',
          'enabled',
          'quorum',
          'timeoutMs',
          'diagnosticResponses',
          'submissionProviderId',
          'endpoints',
        ],
        label,
      );
      for (const endpoint of item.endpoints) {
        if (!isRecord(endpoint) || typeof endpoint.id !== 'string') {
          throw new BadRequestError(`${label} endpoint must have an ID`);
        }
        assertConfigurationKeys(
          endpoint,
          [
            'id',
            'name',
            'url',
            'enabled',
            'transactionSubmissionEnabled',
            'authentication',
          ],
          `${label} endpoint`,
        );
        if (endpoint.authentication !== undefined) {
          if (!isRecord(endpoint.authentication)) {
            throw new BadRequestError(`${label} endpoint authentication is invalid`);
          }
          assertConfigurationKeys(
            endpoint.authentication,
            endpoint.authentication.type === 'basic'
              ? ['type', 'username', 'password']
              : ['type', 'token'],
            `${label} endpoint authentication`,
          );
        }
      }
      const existing = listeners.get(item.id);
      if (
        existing &&
        isDeepStrictEqual(item, parseStrictJson(JSON.stringify(existing)))
      ) {
        return existing;
      }
      try {
        return normalizeListener(item, true, true, false, blockchainHandlers);
      } catch (error) {
        throw new BadRequestError(`${label}: ${errorMessage(error)}`);
      }
    });
    listenerConfiguration.validate(nextListeners);
    listenerConfiguration.save(nextListeners);
    return configurationSnapshot();
  });
  registerMonitoringRoutes({
    app,
    listeners,
    monitoringStore,
    monitoringQueries,
    clearMonitoring,
    clearHistory,
    metrics,
  });

  app.get('/api/listeners', async () =>
    [...listeners.values()].map((listener) =>
      listenerForApi(listener, monitoringStore),
    ),
  );
  app.get<{ Params: { id: string } }>(
    '/api/listeners/:id',
    async (request, reply) => {
      const listener = listeners.get(request.params.id);
      if (!listener) {
        return reply.code(404).send({ error: 'Listener not found' });
      }

      return listenerForApi(listener, monitoringStore);
    },
  );
  app.post('/api/listeners', async (request, reply) => {
    const input = parseBody(request);
    const normalized = normalizeListener(
      input,
      true,
      false,
      false,
      blockchainHandlers,
    );
    const listener = {
      ...normalized,
      diagnosticResponses: normalized.diagnosticResponses ?? false,
    };
    if (listeners.has(listener.id)) {
      return reply.code(409).send({ error: 'Listener ID already exists' });
    }
    return saveListenerSet(reply, [...listeners.values(), listener]);
  });
  app.put<{ Params: { id: string } }>(
    '/api/listeners/:id',
    async (request, reply) => {
      const existing = listeners.get(request.params.id);
      if (!existing) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      const prepared = withPreservedCredentials(parseBody(request), existing);
      const normalized = normalizeListener(
        prepared,
        true,
        false,
        false,
        blockchainHandlers,
      );
      const listener = {
        ...normalized,
        diagnosticResponses:
          normalized.diagnosticResponses ??
          existing.diagnosticResponses ??
          false,
      };
      if (listener.id !== existing.id) {
        return reply.code(400).send({ error: 'Listener ID cannot be changed' });
      }
      return saveListenerSet(
        reply,
        [...listeners.values()].map((item) =>
          item.id === listener.id ? listener : item,
        ),
      );
    },
  );
  app.delete<{ Params: { id: string } }>(
    '/api/listeners/:id',
    async (request, reply) => {
      if (!listeners.has(request.params.id)) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      return saveListenerSet(
        reply,
        [...listeners.values()].filter((item) => item.id !== request.params.id),
        204,
      );
    },
  );

  app.post<{ Params: { id: string }; Body: { enabled: boolean } }>(
    '/api/listeners/:id/enabled',
    async (request, reply) => {
      const current = listeners.get(request.params.id);
      if (!current) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      const body = parseBody(request);
      if (!isRecord(body) || typeof body['enabled'] !== 'boolean') {
        return reply.code(400).send({ error: 'enabled must be a boolean' });
      }
      const next = { ...current, enabled: body['enabled'] };
      return saveListenerSet(
        reply,
        [...listeners.values()].map((item) =>
          item.id === next.id ? next : item,
        ),
      );
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/listeners/:id/endpoints',
    async (request, reply) => {
      const current = listeners.get(request.params.id);
      if (!current) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      const endpoint = normalizeEndpoint(
        withPreservedEndpointCredentials(parseBody(request), current.endpoints),
      );
      if (current.endpoints.some((item) => item.id === endpoint.id)) {
        return reply.code(409).send({ error: 'Endpoint ID already exists' });
      }
      const next = { ...current, endpoints: [...current.endpoints, endpoint] };
      return saveListenerSet(
        reply,
        [...listeners.values()].map((item) =>
          item.id === next.id ? next : item,
        ),
      );
    },
  );
  app.put<{ Params: { id: string; endpointId: string } }>(
    '/api/listeners/:id/endpoints/:endpointId',
    async (request, reply) => {
      const current = listeners.get(request.params.id);
      if (!current) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      const endpoint = normalizeEndpoint(
        withPreservedEndpointCredentials(parseBody(request), current.endpoints),
      );
      if (endpoint.id !== request.params.endpointId) {
        return reply.code(400).send({ error: 'Endpoint ID cannot be changed' });
      }
      if (!current.endpoints.some((item) => item.id === endpoint.id)) {
        return reply.code(404).send({ error: 'Endpoint not found' });
      }
      const next = {
        ...current,
        endpoints: current.endpoints.map((item) =>
          item.id === endpoint.id ? endpoint : item,
        ),
      };
      return saveListenerSet(
        reply,
        [...listeners.values()].map((item) =>
          item.id === next.id ? next : item,
        ),
      );
    },
  );
  app.delete<{ Params: { id: string; endpointId: string } }>(
    '/api/listeners/:id/endpoints/:endpointId',
    async (request, reply) => {
      const current = listeners.get(request.params.id);
      if (!current) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      const next = {
        ...current,
        endpoints: current.endpoints.filter(
          (item) => item.id !== request.params.endpointId,
        ),
      };
      if (next.endpoints.length === current.endpoints.length) {
        return reply.code(404).send({ error: 'Endpoint not found' });
      }
      return saveListenerSet(
        reply,
        [...listeners.values()].map((item) =>
          item.id === next.id ? next : item,
        ),
      );
    },
  );

  app.post<{ Params: { id: string; endpointId: string } }>(
    '/api/listeners/:id/endpoints/:endpointId/test',
    async (request, reply) => {
      const listener = listeners.get(request.params.id);
      const endpoint = listener?.endpoints.find(
        (item) => item.id === request.params.endpointId,
      );
      if (!listener || !endpoint) {
        return reply
          .code(404)
          .send({ error: 'Listener or endpoint not found' });
      }
      const handler = blockchainHandlers.get(listener.blockchain);
      if (!handler) {
        return reply
          .code(503)
          .send({ error: 'Blockchain handler unavailable' });
      }
      const result = await verification.testEndpoint(endpoint, handler);
      return result;
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/listeners/:id/health',
    async (request, reply) => {
      if (!listeners.has(request.params.id)) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      return monitoringStore.providerHealth(request.params.id).map((health) => ({
        endpointId: health.endpointId,
        lastSuccessAt: health.lastSuccessAt,
        lastError: health.lastError,
        lastLatencyMs: health.latencyMs,
      }));
    },
  );
  app.get('/api/listeners/export', async () => ({
    version: 2,
    listeners: [...listeners.values()].map(stripCredentials),
  }));

  app.post('/api/listeners/import', async (request, reply) => {
    const value = parseBody(request);
    if (
      !isRecord(value) ||
      (value.version !== 1 && value.version !== 2) ||
      !Array.isArray(value.listeners)
    ) {
      return reply.code(400).send({ error: 'Invalid configuration export' });
    }
    const imported = value.listeners.map((item) => {
      const existing =
        isRecord(item) && typeof item.id === 'string'
          ? listeners.get(item.id)
          : undefined;
      const prepared = existing
        ? withPreservedCredentials(item, existing)
        : item;
      if (isRecord(prepared) && Array.isArray(prepared.endpoints)) {
        for (const endpoint of prepared.endpoints) {
          if (
            isRecord(endpoint) &&
            endpoint.authenticationConfigured === true &&
            !endpoint.authentication &&
            endpoint.clearAuthentication !== true
          ) {
            throw new BadRequestError(
              `Credentials for imported endpoint "${String(endpoint.id)}" are not included in the export and must be configured`,
            );
          }
        }
      }
      try {
        const normalized = normalizeListener(
          prepared,
          true,
          false,
          value.version === 1,
          blockchainHandlers,
        );
        return {
          ...normalized,
          diagnosticResponses:
            normalized.diagnosticResponses ??
            existing?.diagnosticResponses ??
            false,
        };
      } catch (error) {
        throw new BadRequestError(
          `Imported listener "${isRecord(item) ? String(item.id ?? item.name ?? 'unknown') : 'unknown'}": ${errorMessage(error)}`,
        );
      }
    });
    return saveListenerSet(reply, imported);
  });
}
