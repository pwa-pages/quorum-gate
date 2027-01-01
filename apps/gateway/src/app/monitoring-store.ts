import type {
  DiagnosticStatus,
  PerformanceFilter,
  RequestPerformanceSample,
  VerificationDiagnostics,
  VerificationRecord,
} from '@quorum-gate/shared-types';

import { aggregatePerformance } from './performance';
import { createDiagnostics } from './diagnostics';
import {
  boundedDetails,
  boundedIdentity,
  boundedText,
  MONITORING_LIMITS,
  providerTiming,
} from './monitoring-store-helpers';
import type {
  FailureDiagnostic,
  MonitoringEvent,
  MonitoringStoreApi,
  ProviderHealth,
} from './monitoring-store-types';

export type {
  FailureDiagnostic,
  MonitoringEvent,
  MonitoringSink,
  MonitoringStoreApi,
  ProviderHealth,
} from './monitoring-store-types';

export { MONITORING_LIMITS } from './monitoring-store-helpers';

export interface StoredEvent {
  record: VerificationRecord;
  sample: RequestPerformanceSample;
  diagnostics?: VerificationDiagnostics;
  diagnosticsEnabled: boolean;
  failure?: FailureDiagnostic;
  persisted?: boolean;
  aggregatesRecorded?: boolean;
}

export interface MonitoringPersistenceEntry {
  event: StoredEvent;
  health: ProviderHealth[];
}

export class InMemoryMonitoringStore implements MonitoringStoreApi {
  private nextId = 1;
  private readonly events = new Map<number, StoredEvent>();
  private readonly listeners = new Map<string, Map<number, StoredEvent>>();
  private readonly health = new Map<string, ProviderHealth>();
  private readonly healthByListener = new Map<
    string,
    Map<string, ProviderHealth>
  >();
  private readonly failures = new Map<number, FailureDiagnostic>();
  private readonly counts = new Map<
    string,
    { successfulVerifications: number; failedVerifications: number }
  >();
  private droppedEvents = 0;
  private persistenceSink?: (entry: MonitoringPersistenceEntry) => void;

  setPersistenceSink(sink: (entry: MonitoringPersistenceEntry) => void): void {
    this.persistenceSink = sink;
  }

  setNextId(nextId: number): void {
    this.nextId = Math.max(this.nextId, nextId);
  }

  record(event: MonitoringEvent): void {
    const listenerId = boundedIdentity(event.listenerId);
    const providers = event.providers.slice(
      0,
      MONITORING_LIMITS.providersPerRecord,
    );
    const providerTimings = providers.map(providerTiming);
    const timestamp = new Date().toISOString();
    const id = this.nextId++;
    const method = event.method === null ? null : boundedText(event.method);
    let details = event.details;
    if (details && (event.outcome !== 'success' || providers.some((provider) => provider.status !== 'valid'))) {
      const safeEndpoints = createDiagnostics(
        providers.map((provider) => ({
          endpoint: provider.endpoint,
          status: provider.status,
          contacted: provider.contacted,
          error: provider.error,
        })),
        [], [],
      ).endpoints;
      details = {
        ...details,
        outcomes: details.outcomes.map((outcome) => {
          const provider = providers.find((item) => item.endpoint.id === outcome.endpointId);
          const safe = safeEndpoints.find((item) => item.endpointId === outcome.endpointId);
          if (!provider) {
            return outcome;
          }
          let status = outcome.status;
          if (!provider.contacted && provider.status !== 'cancelled') {
            status = 'not-dispatched';
          } else if ((provider.status === 'invalid' || provider.status === 'unavailable') && provider.httpStatus === 429) {
            status = 'rate-limited';
          } else if ((provider.status === 'invalid' || provider.status === 'unavailable') &&
                     provider.httpStatus !== undefined && provider.httpStatus >= 400) {
            status = 'http-error';
          }
          return {
            ...outcome,
            status,
            contacted: Boolean(provider.contacted),
            ...(safe?.error ? { error: safe.error } : {}),
            ...(provider.httpStatus === undefined ? {} : { httpStatus: provider.httpStatus }),
            ...(provider.failureKind ? { failureKind: provider.failureKind } : {}),
          };
        }),
      };
    }
    const record: VerificationRecord = {
      id,
      listenerId,
      timestamp,
      method,
      success: event.outcome === 'success',
      outcome: event.outcome,
      ...(event.executionMode ? { executionMode: event.executionMode } : {}),
      errorCode: event.errorCode,
      agreeingProviders: event.agreeingProviders,
      totalProviders: event.totalProviders,
      durationMs: event.durationMs,
      timedOutProviders: event.providers.reduce(
        (count, provider) => count + Number(provider.contacted && provider.status === 'timed-out'),
        0,
      ),
      disagreements: event.disagreements,
      details: boundedDetails(details),
    };
    const sample: RequestPerformanceSample = {
      id,
      timestamp,
      listenerId,
      blockchain: boundedText(event.blockchain),
      method,
      consensusStrategy: boundedText(event.consensusStrategy),
      quorum: event.quorum,
      enabledProviders: event.totalProviders,
      configurationRevision: '',
      outcome: event.outcome,
      ...(event.executionMode ? { executionMode: event.executionMode } : {}),
      requestDurationMs: event.durationMs,
      validationDurationMs: null,
      timeToQuorumMs: null,
      timeToFinalDecisionMs: null,
      waitingAfterQuorumMs: null,
      responseSelectionWaitingMs: null,
      consensusEvaluationMs: null,
      responsePreparationMs: null,
      finalDecisionToResponseMs: null,
      providerTimings,
    };
    for (const timing of sample.providerTimings) {
      Object.freeze(timing);
    }
    Object.freeze(sample.providerTimings);
    Object.freeze(sample);
    const stored: StoredEvent = {
      record,
      sample,
      ...(event.diagnostics
        ? { diagnostics: event.diagnostics }
        : {}),
      diagnosticsEnabled: event.diagnosticsEnabled ?? true,
    };
    this.addStoredEvent(stored);
    const changedHealth = new Map<string, ProviderHealth>();
    for (const [index, provider] of event.providers.entries()) {
      if (!provider.contacted || provider.status === 'cancelled') {
        continue;
      }
      const endpointId =
        providerTimings[index]?.endpointId ??
        boundedIdentity(provider.endpoint.id);
      const key = `${listenerId.length}:${listenerId}${endpointId}`;
      const previous = this.health.get(key);
      const health: ProviderHealth = {
        listenerId,
        endpointId,
        timestamp,
        status: provider.status,
        latencyMs: provider.latencyMs ?? null,
        httpStatus: provider.httpStatus ?? null,
        lastSuccessAt:
          provider.status === 'valid'
            ? timestamp
            : (previous?.lastSuccessAt ?? null),
        lastError: provider.status === 'valid' ? null : provider.status,
      };
      this.addHealth(health);
      changedHealth.delete(key);
      changedHealth.set(key, health);
      if (changedHealth.size > MONITORING_LIMITS.providerHealth) {
        const oldest = changedHealth.keys().next().value;
        if (oldest !== undefined) {
          changedHealth.delete(oldest);
        }
      }
    }
    if (event.outcome !== 'success') {
      stored.failure = {
        recordId: id,
        listenerId,
        timestamp,
        outcome: event.outcome,
        errorCode: event.errorCode,
        providers: providers.map((provider, index) => ({
          endpointId: providerTimings[index].endpointId,
          status: provider.status,
          contacted: Boolean(provider.contacted),
          httpStatus: provider.httpStatus ?? null,
          disagreed: event.disagreeingEndpointIds.includes(
            provider.endpoint.id,
          ),
        })),
        omittedProviders: event.providers.length - providers.length,
      };
      this.addFailure(stored.failure);
    }
    this.persistenceSink?.({
      event: stored,
      health: [...changedHealth.values()],
    });
  }

  restoreEvent(stored: StoredEvent): void {
    stored.persisted = stored.aggregatesRecorded !== false;
    for (const timing of stored.sample.providerTimings) {
      Object.freeze(timing);
    }
    Object.freeze(stored.sample.providerTimings);
    Object.freeze(stored.sample);
    this.setNextId(stored.record.id + 1);
    this.addStoredEvent(stored);
    if (stored.failure) {
      this.addFailure(stored.failure);
    }
  }

  markPersisted(ids: readonly number[]): void {
    for (const id of ids) {
      const event = this.events.get(id);
      if (event) {
        event.persisted = true;
      }
    }
  }

  unpersistedSamples(listenerId: string): RequestPerformanceSample[] {
    return Array.from(this.listeners.get(listenerId)?.values() ?? [])
      .filter((event) => !event.persisted)
      .map((event) => event.sample);
  }

  private addStoredEvent(stored: StoredEvent): void {
    const { id, listenerId } = stored.record;
    const history =
      this.listeners.get(listenerId) ?? new Map<number, StoredEvent>();
    this.listeners.set(listenerId, history);
    history.set(id, stored);
    this.events.set(id, stored);
    const counts = this.counts.get(listenerId) ?? {
      successfulVerifications: 0,
      failedVerifications: 0,
    };
    if (stored.record.outcome === 'success') {
      counts.successfulVerifications++;
    } else if (stored.record.outcome !== 'rejected') {
      counts.failedVerifications++;
    }
    this.counts.set(listenerId, counts);
    if (history.size > MONITORING_LIMITS.perListener) {
      this.removeOldest(history);
    }
    if (this.events.size > MONITORING_LIMITS.records) {
      this.removeOldest(this.events);
    }
  }

  restoreHealth(health: ProviderHealth): void {
    this.addHealth(health);
  }

  private addHealth(health: ProviderHealth): void {
    const { listenerId, endpointId } = health;
    const key = `${listenerId.length}:${listenerId}${endpointId}`;
    this.health.delete(key);
    this.health.set(key, health);
    const listenerHealth =
      this.healthByListener.get(listenerId) ??
      new Map<string, ProviderHealth>();
    this.healthByListener.set(listenerId, listenerHealth);
    listenerHealth.set(endpointId, health);
    if (this.health.size > MONITORING_LIMITS.providerHealth) {
      const oldest = this.health.keys().next().value;
      if (oldest !== undefined) {
        const evicted = this.health.get(oldest);
        this.health.delete(oldest);
        if (evicted) {
          const healthForListener = this.healthByListener.get(
            evicted.listenerId,
          );
          healthForListener?.delete(evicted.endpointId);
          if (healthForListener?.size === 0) {
            this.healthByListener.delete(evicted.listenerId);
          }
        }
      }
    }
  }

  private addFailure(failure: FailureDiagnostic): void {
    this.failures.set(failure.recordId, failure);
    if (this.failures.size > MONITORING_LIMITS.failures) {
      const oldest = this.failures.keys().next().value;
      if (oldest !== undefined) {
        this.failures.delete(oldest);
        const expired = this.events.get(oldest);
        if (expired) {
          expired.diagnostics = undefined;
        }
      }
    }
  }

  private removeOldest(source: Map<number, StoredEvent>): void {
    const oldest = source.values().next().value;
    if (!oldest) {
      return;
    }
    const { id, listenerId } = oldest.record;
    this.events.delete(id);
    this.failures.delete(id);
    const history = this.listeners.get(listenerId);
    if (history?.delete(id)) {
      const counts = this.counts.get(listenerId);
      if (counts) {
        if (oldest.record.outcome === 'success') {
          counts.successfulVerifications--;
        } else if (oldest.record.outcome !== 'rejected') {
          counts.failedVerifications--;
        }
        if (
          counts.successfulVerifications === 0 &&
          counts.failedVerifications === 0
        ) {
          this.counts.delete(listenerId);
        }
      }
    }
    if (history?.size === 0) {
      this.listeners.delete(listenerId);
    }
    this.droppedEvents++;
  }

  history(
    listenerId: string,
    limit: number = MONITORING_LIMITS.perListener,
  ): VerificationRecord[] {
    const history = this.listeners.get(listenerId);
    if (!history || limit <= 0) {
      return [];
    }

    return [...history.values()]
      .slice(-Math.max(0, limit))
      .reverse()
      .map(({ record }) => ({ ...record }));
  }

  historyCounts(listenerId: string): {
    successfulVerifications: number;
    failedVerifications: number;
  } {
    const counts = this.counts.get(listenerId);
    return {
      successfulVerifications: counts?.successfulVerifications ?? 0,
      failedVerifications: counts?.failedVerifications ?? 0,
    };
  }

  providerHealth(listenerId: string): ProviderHealth[] {
    return [...(this.healthByListener.get(listenerId)?.values() ?? [])].map(
      (item) => ({ ...item }),
    );
  }

  failureDiagnostics(listenerId: string): FailureDiagnostic[] {
    return [...this.failures.values()]
      .filter((item) => item.listenerId === listenerId)
      .sort((left, right) => right.recordId - left.recordId)
      .map((item) => ({
        ...item,
        providers: item.providers.map((provider) => ({ ...provider })),
      }));
  }

  listFailureDiagnostics(
    listenerId: string,
    before = Number.MAX_SAFE_INTEGER,
  ): FailureDiagnostic[] {
    return this.failureDiagnostics(listenerId).filter(
      (item) =>
        item.recordId < before &&
        this.events.get(item.recordId)?.diagnostics !== undefined,
    );
  }

  diagnostics(
    listenerId: string,
    recordId: number,
  ): { diagnostics: VerificationDiagnostics | null; status: DiagnosticStatus } {
    const event = this.events.get(recordId);
    if (!event || event.record.listenerId !== listenerId) {
      return { diagnostics: null, status: 'missing' };
    }
    if (!event.diagnosticsEnabled) {
      return { diagnostics: null, status: 'disabled' };
    }

    return {
      diagnostics: event.diagnostics ?? null,
      status: event.diagnostics ? 'available' : 'missing',
    };
  }

  hasRecord(listenerId: string, recordId: number): boolean {
    return this.events.get(recordId)?.record.listenerId === listenerId;
  }

  performance(
    listenerId: string,
    filter: Omit<PerformanceFilter, 'listenerId'> = {},
    granularity: 'recent' | 'hourly' | 'daily' = 'recent',
    runtime: Record<string, unknown> = {},
  ) {
    const samples = Array.from(
      this.listeners.get(listenerId)?.values() ?? [],
      ({ sample }) => sample,
    );
    return aggregatePerformance(
      samples,
      { ...filter, listenerId },
      runtime,
      this.droppedEvents,
      granularity,
    );
  }

  clearHistory(listenerId: string): number {
    const history = this.listeners.get(listenerId);
    const deleted = history?.size ?? 0;
    for (const id of history?.keys() ?? []) {
      this.events.delete(id);
      this.failures.delete(id);
    }
    this.listeners.delete(listenerId);
    this.counts.delete(listenerId);
    return deleted;
  }

  clear(): number {
    const deleted = this.events.size + this.health.size + this.failures.size;
    this.events.clear();
    this.listeners.clear();
    this.health.clear();
    this.healthByListener.clear();
    this.failures.clear();
    this.counts.clear();
    this.droppedEvents = 0;

    return deleted;
  }

  metrics(): { records: number; dropped: number } {
    return { records: this.events.size, dropped: this.droppedEvents };
  }
}
