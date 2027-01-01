import type {
  PerformanceFilter,
  RpcListener,
  VerificationHistoryFilter,
} from '@quorum-gate/shared-types';
import type { FastifyInstance } from 'fastify';

import { historyStatistics } from './listener-config';
import type { MonitoringQueries } from './monitoring-queries';
import type { MonitoringStoreApi } from './monitoring-store';
import { matchesHistoryFilter } from './monitoring-queries';

interface MonitoringRouteDependencies {
  app: FastifyInstance;
  listeners: Map<string, RpcListener>;
  monitoringStore: MonitoringStoreApi;
  monitoringQueries?: MonitoringQueries;
  clearMonitoring: () => number;
  clearHistory: (listenerId: string) => void;
  metrics: () => Record<string, unknown>;
}

export function registerMonitoringRoutes(
  ctx: MonitoringRouteDependencies,
): void {
  const { app, listeners, monitoringStore } = ctx;

  app.delete('/api/monitoring', async () => {
    const deleted = ctx.clearMonitoring();
    return { deleted };
  });

  app.delete<{ Params: { id: string } }>(
    '/api/listeners/:id/history',
    async (request, reply) => {
      if (!listeners.has(request.params.id)) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      ctx.clearHistory(request.params.id);
      return reply.code(204).send();
    },
  );

  app.get<{
    Params: { id: string };
    Querystring: Record<string, string | undefined>;
  }>('/api/listeners/:id/history', async (request, reply) => {
    if (!listeners.has(request.params.id)) {
      return reply.code(404).send({ error: 'Listener not found' });
    }
    const { before: rawBefore, outcome, method, since, until } = request.query;
    const before =
      rawBefore === undefined ? Number.MAX_SAFE_INTEGER : Number(rawBefore);
    if (!Number.isSafeInteger(before) || before < 1) {
      return reply
        .code(400)
        .send({ error: 'before must be a positive integer' });
    }
    if (
      outcome &&
      outcome !== 'success' &&
      outcome !== 'failed' &&
      outcome !== 'rejected'
    ) {
      return reply.code(400).send({ error: 'Invalid history outcome' });
    }
    const parseDate = (value: string | undefined): string | undefined =>
      value === undefined ? undefined : new Date(value).toISOString();
    if (
      (since !== undefined && !Number.isFinite(Date.parse(since))) ||
      (until !== undefined && !Number.isFinite(Date.parse(until)))
    ) {
      return reply.code(400).send({ error: 'Invalid history time range' });
    }
    const filter: VerificationHistoryFilter = {
      outcome:
        outcome === 'success' || outcome === 'failed' || outcome === 'rejected'
          ? outcome
          : undefined,
      method: method || undefined,
      since: parseDate(since),
      until: parseDate(until),
    };
    if (filter.since && filter.until && filter.since > filter.until) {
      return reply.code(400).send({ error: 'since must not be after until' });
    }
    const records = ctx.monitoringQueries
      ? ctx.monitoringQueries.history(request.params.id, 101, before, filter)
      : monitoringStore
          .history(request.params.id)
          .filter(
            (record) =>
              record.id < before && matchesHistoryFilter(record, filter),
          )
          .slice(0, 101);
    const hasMore = records.length > 100;
    const page = records.slice(0, 100);
    return {
      records: page,
      nextCursor: hasMore ? page[page.length - 1].id : null,
    };
  });

  app.get<{ Params: { id: string }; Querystring: { before?: string } }>(
    '/api/listeners/:id/monitoring',
    async (request, reply) => {
      if (!listeners.has(request.params.id)) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      const before =
        request.query.before === undefined
          ? Number.MAX_SAFE_INTEGER
          : Number(request.query.before);
      if (!Number.isSafeInteger(before) || before < 1) {
        return reply
          .code(400)
          .send({ error: 'before must be a positive integer' });
      }
      const history =
        ctx.monitoringQueries?.history(request.params.id, 100, before) ??
        monitoringStore.history(request.params.id, 100);
      return {
        history,
        statistics: historyStatistics(history),
        droppedMonitoringEvents: monitoringStore.metrics().dropped,
      };
    },
  );
  app.get<{
    Params: { id: string };
    Querystring: Record<string, string | undefined>;
  }>('/api/listeners/:id/performance', async (request, reply) => {
    if (!listeners.has(request.params.id)) {
      return reply.code(404).send({ error: 'Listener not found' });
    }
    const query = request.query;
    if (
      query.granularity !== undefined &&
      query.granularity !== 'recent' &&
      query.granularity !== 'hourly' &&
      query.granularity !== 'daily'
    ) {
      return reply.code(400).send({ error: 'Invalid performance granularity' });
    }
    const sinceValue = query.since ? Number(query.since) : undefined;
    const quorumValue = query.quorum ? Number(query.quorum) : undefined;
    if (
      sinceValue !== undefined &&
      (!Number.isFinite(sinceValue) ||
        !Number.isFinite(new Date(sinceValue).getTime()))
    ) {
      return reply.code(400).send({ error: 'since must be a valid timestamp' });
    }
    const filter: PerformanceFilter = {
      listenerId: request.params.id,
      ...(query.method ? { method: query.method } : {}),
      ...(query.provider ? { providerId: query.provider } : {}),
      ...(query.strategy ? { consensusStrategy: query.strategy } : {}),
      ...(quorumValue !== undefined && Number.isFinite(quorumValue)
        ? { quorum: quorumValue }
        : {}),
      ...(query.revision ? { configurationRevision: query.revision } : {}),
      ...(query.outcome === 'success' ||
      query.outcome === 'failed' ||
      query.outcome === 'rejected'
        ? { outcome: query.outcome }
        : {}),
      ...(sinceValue !== undefined && Number.isFinite(sinceValue)
        ? { since: sinceValue }
        : {}),
    };
    if (query.granularity === 'hourly' || query.granularity === 'daily') {
      return ctx.monitoringQueries
        ? ctx.monitoringQueries.performance(
            request.params.id,
            filter,
            query.granularity,
            ctx.metrics(),
          )
        : monitoringStore.performance(
            request.params.id,
            filter,
            query.granularity,
            ctx.metrics(),
          );
    }
    return ctx.monitoringQueries
      ? ctx.monitoringQueries.recentPerformance(
          request.params.id,
          filter,
          ctx.metrics(),
        )
      : monitoringStore.performance(
          request.params.id,
          filter,
          'recent',
          ctx.metrics(),
        );
  });
  app.get<{ Params: { id: string; recordId: string } }>(
    '/api/listeners/:id/history/:recordId/diagnostics',
    async (request, reply) => {
      const id = Number(request.params.recordId);
      if (
        !listeners.has(request.params.id) ||
        !Number.isSafeInteger(id) ||
        id < 1
      ) {
        return reply.code(404).send({ error: 'History record not found' });
      }
      let result;
      if (ctx.monitoringQueries) {
        result = ctx.monitoringQueries.diagnostics(request.params.id, id);
      } else if (monitoringStore.hasRecord(request.params.id, id)) {
        result = monitoringStore.diagnostics(request.params.id, id);
      }
      if (!result) {
        return reply.code(404).send({ error: 'History record not found' });
      }
      return result;
    },
  );
  app.get<{ Params: { id: string }; Querystring: { before?: string } }>(
    '/api/listeners/:id/diagnostics',
    async (request, reply) => {
      if (!listeners.has(request.params.id)) {
        return reply.code(404).send({ error: 'Listener not found' });
      }
      const before =
        request.query.before === undefined
          ? Number.MAX_SAFE_INTEGER
          : Number(request.query.before);
      if (!Number.isSafeInteger(before) || before < 1) {
        return reply
          .code(400)
          .send({ error: 'before must be a positive integer' });
      }
      if (ctx.monitoringQueries) {
        return ctx.monitoringQueries.listDiagnostics(request.params.id, before);
      }
      return monitoringStore.history(request.params.id)
        .filter((record) => record.id < before &&
          monitoringStore.diagnostics(request.params.id, record.id).status === 'available')
        .slice(0, 100)
        .map(({ id, timestamp }) => ({ id, timestamp }));
    },
  );
}
