import { extname, join } from 'node:path';
import { performance } from 'node:perf_hooks';

import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';

import { BscRpcHandler } from '@quorum-gate/blockchain-bsc';
import { BlockchainHandlerRegistry } from '@quorum-gate/blockchain';
import type { RpcListener } from '@quorum-gate/shared-types';

import { DEFAULT_CONFIG, type GatewayConfig } from './config';
import { GatewayRepository } from './repository';
import { UpstreamSemaphore } from './upstream-semaphore';
import { BadRequestError } from './errors';
import {
  freezeListener,
  ListenerConfigurationService,
  normalizeListener,
} from './listener-config';
import { registerManagementRoutes } from './management-routes';
import { registerRpcRoute } from './rpc-routes';
import { registerPlaygroundRoutes } from './playground-routes';
import { RpcEntryProcessor } from './rpc-entry';
import { RpcRequestVerifier } from './rpc-request-verifier';
import { RpcVerificationService } from './rpc-verification';
import { playgroundRpcContext } from './playground-rpc-context';
import { GatewayMetrics } from './gateway-metrics';
import {
  InMemoryMonitoringStore,
  type MonitoringStoreApi,
} from './monitoring-store';
import { MonitoringWorkerClient } from './monitoring-worker-client';
import { monitoringDatabasePath } from './monitoring-database';

export interface CreateAppOptions {
  dashboardPath?: string;
  config?: Partial<GatewayConfig>;
  repository?: GatewayRepository;
  monitoringStore?: MonitoringStoreApi;
  monitoringDatabasePath?: string;
  monitoringWorkerPath?: string;
}

function mergeGatewayConfig(options: CreateAppOptions): GatewayConfig {
  return {
    ...DEFAULT_CONFIG,
    ...options.config,
    managementApi: {
      ...DEFAULT_CONFIG.managementApi,
      ...options.config?.managementApi,
    },
  };
}

function createBlockchainHandlers(): BlockchainHandlerRegistry {
  const handlers = new BlockchainHandlerRegistry();
  handlers.register(new BscRpcHandler());
  return handlers;
}

function initializeListeners(
  repository: GatewayRepository,
  blockchainHandlers: BlockchainHandlerRegistry,
): Map<string, RpcListener> {
  return new Map<string, RpcListener>(
    repository
      .listListeners()
      .map((listener) =>
        normalizeListener(listener, true, true, false, blockchainHandlers),
      )
      .map((listener) => ({
        ...listener,
        diagnosticResponses: listener.diagnosticResponses ?? false,
      }))
      .map(freezeListener)
      .map((listener) => [listener.id, listener]),
  );
}

function getErrorStatus(error: unknown): number {
  const candidateStatus =
    typeof error === 'object' &&
    error !== null &&
    'statusCode' in error &&
    typeof error.statusCode === 'number'
      ? error.statusCode
      : undefined;

  if (
    candidateStatus !== undefined &&
    candidateStatus >= 400 &&
    candidateStatus < 600
  ) {
    return candidateStatus;
  }
  return error instanceof BadRequestError ? 400 : 500;
}

function getErrorMessage(error: unknown, statusCode: number): string {
  if (statusCode === 413) {
    return 'Request body exceeds size limit';
  }
  if (statusCode >= 500) {
    return 'Internal Server Error';
  }
  return error instanceof Error ? error.message : 'Request rejected';
}

export function createApp(options: CreateAppOptions = {}): FastifyInstance {
  const config = mergeGatewayConfig(options);
  const repositoryStartedAt = performance.now();
  const repository =
    options.repository ??
    new GatewayRepository(config.databasePath);
  const repositoryInitializationDurationMs =
    performance.now() - repositoryStartedAt;
  const blockchainHandlers = createBlockchainHandlers();

  const listenerInitializationStartedAt = performance.now();
  const listeners = initializeListeners(repository, blockchainHandlers);
  const listenerConfiguration = new ListenerConfigurationService(
    repository,
    listeners,
    blockchainHandlers,
  );
  const listenerInitializationDurationMs =
    performance.now() - listenerInitializationStartedAt;

  const app = Fastify({
    logger: { level: config.logLevel },
    bodyLimit: config.maxRequestBytes,
  });
  app.log.info(
    {
      repositoryInitializationDurationMs: Math.round(
        repositoryInitializationDurationMs,
      ),
      listenerInitializationDurationMs: Math.round(
        listenerInitializationDurationMs,
      ),
    },
    'Gateway application initialized',
  );
  const semaphore = new UpstreamSemaphore(
    config.maxConcurrentUpstreamRequests,
    config.maxConcurrentUpstreamRequests * 4,
  );
  const verification = new RpcVerificationService(config, semaphore);
  const monitoringStore =
    options.monitoringStore ?? new InMemoryMonitoringStore();
  let monitoringPersistence: MonitoringWorkerClient | undefined;
  try {
    if (
      !options.monitoringStore &&
      monitoringStore instanceof InMemoryMonitoringStore
    ) {
      monitoringPersistence = new MonitoringWorkerClient(
        options.monitoringDatabasePath ??
          monitoringDatabasePath(repository.databasePath),
        monitoringStore,
        config,
        app.log,
        options.monitoringWorkerPath ??
          join(__dirname, 'monitoring-worker.js'),
      );
    }
  } catch (error) {
    if (!options.repository) {
      repository.close();
    }
    throw error;
  }
  const monitoringQueries = monitoringPersistence;
  const gatewayMetrics = new GatewayMetrics(
    monitoringStore,
    semaphore,
    monitoringPersistence,
  );

  app.addHook('onReady', async () => {
    await monitoringPersistence?.ready();
  });

  app.setErrorHandler((error, request, reply) => {
    app.log.warn({ err: error }, 'Request rejected');
    const statusCode = getErrorStatus(error);
    const errorMessage = getErrorMessage(error, statusCode);

    return reply.code(statusCode).send({ error: errorMessage });
  });

  app.addHook('onResponse', async (request, reply) => {
    if (!request.url.startsWith('/rpc/') || playgroundRpcContext.getStore()) {
      return;
    }
    gatewayMetrics.recordRpcHttpResponse(reply.elapsedTime);
  });
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body, done) => done(null, body),
  );

  const metrics = () => gatewayMetrics.snapshot();

  registerManagementRoutes({
    app,
    config,
    listenerConfiguration,
    listeners,
    blockchainHandlers,
    verification,
    monitoringStore,
    monitoringQueries,
    clearMonitoring: () =>
      monitoringPersistence?.clear() ?? monitoringStore.clear(),
    metrics,
  });
  registerRpcRoute({
    app,
    config,
    listeners,
    processor: new RpcEntryProcessor(
      app.log,
      new RpcRequestVerifier(blockchainHandlers, verification),
      monitoringStore,
    ),
  });

  if (config.developerMode) {
    registerPlaygroundRoutes({
      app,
      config,
      listeners,
      blockchainHandlers,
      semaphore,
      verification,
    });
  }

  if (options.dashboardPath) {
    app.register(fastifyStatic, { root: options.dashboardPath });
    app.setNotFoundHandler((request, reply) => {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      const acceptsHtml = request.headers.accept?.includes('text/html');
      if (
        (request.method === 'GET' || request.method === 'HEAD') &&
        acceptsHtml &&
        pathname !== '/api' &&
        !pathname.startsWith('/api/') &&
        !pathname.startsWith('/rpc/') &&
        !extname(pathname)
      ) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not Found' });
    });
  }

  app.addHook('onClose', async () => {
    gatewayMetrics.close();
    try {
      await monitoringPersistence?.close();
    } finally {
      if (!options.repository) {
        repository.close();
      }
    }
  });
  return app;
}
