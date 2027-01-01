import { extname } from 'node:path';
import { performance } from 'node:perf_hooks';

import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { DatabaseSync } from 'node:sqlite';

import { BscRpcHandler } from '@quorum-gate/blockchain-bsc';
import { ErgoRestHandler } from '@quorum-gate/blockchain-ergo';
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
import { registerErgoRestRoutes } from './ergo-rest-routes';
import { registerPlaygroundRoutes } from './playground-routes';
import { RpcEntryProcessor } from './rpc-entry';
import { RpcRequestVerifier } from './rpc-request-verifier';
import { RpcVerificationService } from './rpc-verification';
import { GatewayMetrics } from './gateway-metrics';
import {
  InMemoryMonitoringStore,
  type MonitoringStoreApi,
} from './monitoring-store';
import { MonitoringPersistence } from './monitoring-persistence';
import { MonitoringQueries } from './monitoring-queries';
import {
  monitoringDatabasePath,
  openMonitoringDatabase,
} from './monitoring-database';

export interface CreateAppOptions {
  dashboardPath?: string;
  config?: Partial<GatewayConfig>;
  repository?: GatewayRepository;
  monitoringStore?: MonitoringStoreApi;
  monitoringDatabase?: DatabaseSync;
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
  handlers.register(new ErgoRestHandler());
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
  let monitoringDatabase = options.monitoringDatabase;
  if (!options.monitoringStore && !monitoringDatabase) {
    try {
      monitoringDatabase = openMonitoringDatabase(
        monitoringDatabasePath(repository.databasePath),
        app.log,
      );
    } catch (error) {
      if (!options.repository) {
        repository.close();
      }
      throw error;
    }
  }
  let monitoringPersistence: MonitoringPersistence | undefined;
  try {
    if (
      !options.monitoringStore &&
      monitoringStore instanceof InMemoryMonitoringStore &&
      monitoringDatabase
    ) {
      monitoringPersistence = new MonitoringPersistence(
        monitoringDatabase,
        monitoringStore,
        config,
        app.log,
      );
    }
  } catch (error) {
    if (!options.monitoringDatabase) {
      monitoringDatabase?.close();
    }
    if (!options.repository) {
      repository.close();
    }
    throw error;
  }
  const monitoringQueries =
    monitoringPersistence &&
    monitoringDatabase &&
    monitoringStore instanceof InMemoryMonitoringStore
      ? new MonitoringQueries(
          monitoringDatabase,
          monitoringStore,
          monitoringPersistence,
          config,
        )
      : undefined;
  const gatewayMetrics = new GatewayMetrics(
    monitoringStore,
    semaphore,
    monitoringPersistence,
  );

  app.setErrorHandler((error, request, reply) => {
    app.log.warn({ err: error }, 'Request rejected');
    const statusCode = getErrorStatus(error);
    const errorMessage = getErrorMessage(error, statusCode);

    return reply.code(statusCode).send({ error: errorMessage });
  });

  app.addHook('onResponse', async (request, reply) => {
    if (!request.url.startsWith('/rpc/')) {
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
    clearHistory: (listenerId) => {
      if (monitoringPersistence) {
        monitoringPersistence.clearHistory(listenerId);
      } else {
        monitoringStore.clearHistory(listenerId);
      }
    },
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
      config.diagnosticMaxBytes,
    ),
  });
  registerErgoRestRoutes({
    app,
    config,
    listeners,
    semaphore,
    verification,
    monitoringStore,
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
        pathname !== '/rest' &&
        !pathname.startsWith('/rest/') &&
        pathname !== '/ergo' &&
        !pathname.startsWith('/ergo/') &&
        !extname(pathname)
      ) {
        return reply.sendFile('index.html');
      }
      return reply.code(404).send({ error: 'Not Found' });
    });
  }

  app.addHook('onClose', async () => {
    gatewayMetrics.close();
    monitoringPersistence?.close();
    if (!options.monitoringDatabase) {
      monitoringDatabase?.close();
    }
    if (!options.repository) {
      repository.close();
    }
  });
  return app;
}
