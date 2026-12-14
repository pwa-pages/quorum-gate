import type { PerformanceFilter } from '@quorum-gate/shared-types';

import { historyStatistics } from './listener-config';
import type { ManagementRouteContext } from './management-routes';

export function registerMonitoringRoutes(ctx: ManagementRouteContext): void {
  const { app, listeners, monitoringStore } = ctx;

  app.delete('/api/monitoring', async () => {
    const deleted = ctx.clearMonitoring();
    return { deleted };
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
      return monitoringStore
        .listFailureDiagnostics(request.params.id, before)
        .map(({ recordId, timestamp }) => ({ id: recordId, timestamp }));
    },
  );
}
