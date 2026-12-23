import { extname } from 'node:path';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';

import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { DatabaseSync } from 'node:sqlite';

import { BscRpcHandler } from '@quorum-gate/blockchain-bsc';
import { BlockchainHandlerRegistry } from '@quorum-gate/blockchain';
import type { RpcListener } from '@quorum-gate/shared-types';

import { DEFAULT_CONFIG, type GatewayConfig } from './config';
import { GatewayRepository } from './repository';
import { UpstreamSemaphore } from './upstream-semaphore';
import { BadRequestError } from './errors';
import { freezeListener, normalizeListener } from './listener-config';
import { registerManagementRoutes } from './management-routes';
import { registerRpcRoute } from './rpc-routes';
import { registerPlaygroundRoutes } from './playground-routes';
import {
  InMemoryMonitoringStore,
  MONITORING_LIMITS,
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
  const eventLoopDelay = monitorEventLoopDelay({ resolution: 20 });
  eventLoopDelay.enable();
  const eventLoopStart = performance.eventLoopUtilization();
  let httpRequestCount = 0;
  let httpRequestDurationTotalMs = 0;
  let httpRequestDurationMaxMs = 0;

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
    const duration = reply.elapsedTime;
    httpRequestCount++;
    httpRequestDurationTotalMs += duration;
    httpRequestDurationMaxMs = Math.max(httpRequestDurationMaxMs, duration);
  });
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'string' },
    (_request, body, done) => done(null, body),
  );

  const metrics = () => {
    const utilization = performance.eventLoopUtilization(eventLoopStart);
    return {
      eventLoop: {
        utilization: utilization.utilization,
        delayMeanMs: eventLoopDelay.count ? eventLoopDelay.mean / 1e6 : null,
        delayMaxMs: eventLoopDelay.count ? eventLoopDelay.max / 1e6 : null,
        delayP99Ms: eventLoopDelay.count
          ? eventLoopDelay.percentile(99) / 1e6
          : null,
        delaySamples: eventLoopDelay.count,
      },
      rpcHttpRequests: {
        count: httpRequestCount,
        averageDurationMs: httpRequestCount
          ? httpRequestDurationTotalMs / httpRequestCount
          : null,
        maxDurationMs: httpRequestCount ? httpRequestDurationMaxMs : null,
      },
      monitoring: {
        queued: 0,
        ...monitoringStore.metrics(),
        ...monitoringPersistence?.metrics(),
        capacity: MONITORING_LIMITS.records,
        storage: 'in-memory',
      },
      upstream: semaphore.metrics(),
    };
  };

  registerManagementRoutes({
    app,
    config,
    repository,
    listeners,
    blockchainHandlers,
    semaphore,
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
    blockchainHandlers,
    semaphore,
    monitoringStore,
  });

  if (config.developerMode) {
    registerPlaygroundRoutes({
      app,
      config,
      listeners,
      blockchainHandlers,
      semaphore,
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
    eventLoopDelay.disable();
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
