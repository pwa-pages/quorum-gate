import { HttpClient, HttpHeaders } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  EndpointTestResult,
  ListenerStatistics,
  ListenerSummary,
  VerificationRecord,
  VerificationDiagnostics,
  VerificationHistoryFilter,
  VerificationHistoryPage,
  DiagnosticStatus,
  PerformanceAggregate,
  RpcListener,
} from '@quorum-gate/shared-types';

export interface ListenerConfigurationSnapshot {
  revision: string;
  configuration: { version: number; listeners: RpcListener[] };
}

@Injectable({ providedIn: 'root' })
export class GatewayApi {
  private readonly http = inject(HttpClient);
  token = '';

  private get headers(): HttpHeaders {
    return new HttpHeaders({ Authorization: `Bearer ${this.token}` });
  }

  listeners() {
    return this.http.get<ListenerSummary[]>('/api/listeners', {
      headers: this.headers,
    });
  }

  listenerConfiguration() {
    return this.http.get<ListenerConfigurationSnapshot>('/api/listener-config', {
      headers: this.headers,
    });
  }

  saveListenerConfiguration(revision: string, text: string) {
    return this.http.put<ListenerConfigurationSnapshot>(
      '/api/listener-config',
      { revision, text },
      { headers: this.headers },
    );
  }

  developerPlaygroundStatus() {
    return this.http.get<{
      developerMode: boolean;
      referenceHeightOffset: number;
      maxResponseBytes: number;
      maxConcurrency: number;
    }>('/api/developer/playground/status', { headers: this.headers });
  }

  playgroundCatalogue(listenerId: string) {
    return this.http.get<{
      blockchain: string;
      allowlist: string[];
      testCases: Array<{
        id: string;
        method: string;
        name: string;
        description: string;
        category: 'historical' | 'dynamic' | 'negative';
        request: {
          jsonrpc: '2.0';
          id: string | number | null;
          method: string;
          params?: unknown[];
        };
      }>;
    }>(
      `/api/developer/playground/catalogue?listenerId=${encodeURIComponent(listenerId)}`,
      {
        headers: this.headers,
      },
    );
  }

  playgroundDiscover(value: unknown) {
    return this.http.post<unknown>(
      '/api/developer/playground/discover',
      value,
      {
        headers: this.headers,
      },
    );
  }

  playgroundExecute(value: unknown) {
    return this.http.post<unknown>('/api/developer/playground/execute', value, {
      headers: this.headers,
    });
  }

  playgroundProgress(executionId: string, after: number) {
    return this.http.get<{
      results: import('./playground-session').ExecutionResult[];
      nextOffset: number;
    }>(
      `/api/developer/playground/execute/${encodeURIComponent(executionId)}/progress?after=${after}`,
      { headers: this.headers },
    );
  }

  playgroundTestProduction(value: unknown) {
    return this.http.post<unknown>(
      '/api/developer/playground/test-production',
      value,
      { headers: this.headers },
    );
  }

  playgroundProductionProgress(executionId: string, after: number) {
    return this.http.get<{
      results: import('./playground-session').ProductionTestResult[];
      nextOffset: number;
    }>(
      `/api/developer/playground/test-production/${encodeURIComponent(executionId)}/progress?after=${after}`,
      { headers: this.headers },
    );
  }

  playgroundCancelProductionTest(executionId: string) {
    return this.http.post<unknown>(
      `/api/developer/playground/test-production/${encodeURIComponent(executionId)}/cancel`,
      {},
      { headers: this.headers },
    );
  }

  playgroundCancel(executionId: string) {
    return this.http.post<unknown>(
      `/api/developer/playground/execute/${encodeURIComponent(executionId)}/cancel`,
      {},
      { headers: this.headers },
    );
  }

  blockchains() {
    return this.http.get<
      Array<{ id: string; name: string; methods: string[] }>
    >('/api/blockchains', { headers: this.headers });
  }

  createListener(listener: unknown) {
    return this.http.post<ListenerSummary>('/api/listeners', listener, {
      headers: this.headers,
    });
  }

  updateListener(id: string, listener: unknown) {
    return this.http.put<ListenerSummary>(`/api/listeners/${id}`, listener, {
      headers: this.headers,
    });
  }

  deleteListener(id: string) {
    return this.http.delete<void>(`/api/listeners/${id}`, {
      headers: this.headers,
    });
  }

  setListenerEnabled(id: string, enabled: boolean) {
    return this.http.post<ListenerSummary[]>(
      `/api/listeners/${id}/enabled`,
      { enabled },
      { headers: this.headers },
    );
  }

  addEndpoint(listenerId: string, endpoint: unknown) {
    return this.http.post<ListenerSummary[]>(
      `/api/listeners/${listenerId}/endpoints`,
      endpoint,
      { headers: this.headers },
    );
  }

  updateEndpoint(listenerId: string, endpointId: string, endpoint: unknown) {
    return this.http.put<ListenerSummary[]>(
      `/api/listeners/${listenerId}/endpoints/${endpointId}`,
      endpoint,
      { headers: this.headers },
    );
  }

  deleteEndpoint(listenerId: string, endpointId: string) {
    return this.http.delete<void>(
      `/api/listeners/${listenerId}/endpoints/${endpointId}`,
      { headers: this.headers },
    );
  }

  testEndpoint(listenerId: string, endpointId: string) {
    return this.http.post<EndpointTestResult>(
      `/api/listeners/${listenerId}/endpoints/${endpointId}/test`,
      {},
      { headers: this.headers },
    );
  }

  monitoring(listenerId: string) {
    return this.http.get<{
      history: VerificationRecord[];
      statistics: ListenerStatistics;
      droppedMonitoringEvents: number;
    }>(`/api/listeners/${listenerId}/monitoring`, { headers: this.headers });
  }

  historyPage(
    listenerId: string,
    filter: VerificationHistoryFilter,
    before?: number,
  ) {
    const params = new URLSearchParams();
    if (before !== undefined) {
      params.set('before', String(before));
    }
    if (filter.outcome) {
      params.set('outcome', filter.outcome);
    }
    if (filter.method) {
      params.set('method', filter.method);
    }
    if (filter.since) {
      params.set('since', filter.since);
    }
    if (filter.until) {
      params.set('until', filter.until);
    }
    return this.http.get<VerificationHistoryPage>(
      `/api/listeners/${encodeURIComponent(listenerId)}/history?${params.toString()}`,
      { headers: this.headers },
    );
  }

  clearHistory(listenerId: string) {
    return this.http.delete<void>(
      `/api/listeners/${encodeURIComponent(listenerId)}/history`,
      { headers: this.headers },
    );
  }

  performance(
    listenerId: string,
    limit = 1000,
    granularity?: 'hourly' | 'daily',
    since?: number,
  ) {
    const query =
      (granularity ? `&granularity=${granularity}` : '') +
      (since !== undefined ? `&since=${since}` : '');
    return this.http.get<PerformanceAggregate>(
      `/api/listeners/${listenerId}/performance?limit=${limit}${query}`,
      { headers: this.headers },
    );
  }

  diagnostics(listenerId: string, recordId: number) {
    return this.http.get<{
      diagnostics: VerificationDiagnostics | null;
      status: DiagnosticStatus;
    }>(`/api/listeners/${listenerId}/history/${recordId}/diagnostics`, {
      headers: this.headers,
    });
  }

  health(listenerId: string) {
    return this.http.get<
      Array<{
        endpointId: string;
        lastSuccessAt: string | null;
        lastError: string | null;
        lastLatencyMs: number | null;
      }>
    >(`/api/listeners/${listenerId}/health`, { headers: this.headers });
  }

}
