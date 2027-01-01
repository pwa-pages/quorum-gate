import { Component, inject, signal, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute } from '@angular/router';
import { FormsModule } from '@angular/forms';
import { exhaustMap, finalize, timer } from 'rxjs';
import { GatewayApi } from '../gateway-api';
import {
  PlaygroundSession,
  type ExecutionResult,
  type PlaygroundDiscovery,
  type PlaygroundTestCase,
  type ProductionTestResult,
  type ProductionSupportSummary,
} from '../playground-session';
import type { ListenerSummary } from '@quorum-gate/shared-types';
import { buildAnalysisExport } from '../analysis-export';
import {
  RunStore,
  summarizeRun,
  type AnalysisRunItem,
  type RunKind,
  type RunSummary,
} from '../run-store';
import {
  buildCurl,
  comparisonLabel,
  copyText,
  downloadText,
  evaluateQuorum,
} from './playground-view';
import { PlaygroundRun } from './playground-run';

@Component({
  standalone: true,
  selector: 'app-playground',
  imports: [CommonModule, FormsModule, PlaygroundRun],
  templateUrl: './playground.html',
  styleUrls: ['./playground.scss', './playground-status.scss'],
})
export class Playground implements OnInit {
  readonly session = inject(PlaygroundSession);
  private readonly api = inject(GatewayApi);
  referenceHeightOverride: number | null = null;
  timeoutMs = 10000;
  statusMessage = '';
  referenceHeightOffset = 300;
  readonly editingTestCaseId = signal<string | null>(null);
  readonly analysis = signal<{ runId: string; requestId: string | null } | null>(null);
  readonly mode: RunKind =
    inject(ActivatedRoute, { optional: true })?.snapshot.data['mode'] ?? 'direct';
  readonly runs = signal<RunSummary[]>([]);
  readonly lastRunId = signal('');
  private readonly runStore = inject(RunStore);

  ngOnInit(): void {
    this.refreshRuns();
    this.api.listeners().subscribe({
      next: (listeners: ListenerSummary[]) => {
        this.session.listeners.set(
          listeners.map((listener) => ({
            id: listener.id,
            slug: listener.slug,
            name: listener.name,
            blockchain: listener.blockchain,
            quorum: listener.quorum,
            endpoints: listener.endpoints.map((endpoint) => ({
              id: endpoint.id,
              name: endpoint.name,
              enabled: endpoint.enabled,
            })),
          })),
        );
      },
      error: (error) => {
        this.statusMessage = this.managementErrorMessage(
          error,
          'Unable to load listeners',
        );
      },
    });
    this.api.developerPlaygroundStatus().subscribe({
      next: (status) => {
        this.referenceHeightOffset = status.referenceHeightOffset;
      },
      error: (error) => {
        this.statusMessage = this.managementErrorMessage(
          error,
          'Unable to load playground settings',
        );
      },
    });
  }

  selectListener(listenerId: string): void {
    if (
      listenerId === this.session.selectedListenerId() &&
      this.session.testCases().length > 0
    ) {
      return;
    }
    this.editingTestCaseId.set(null);
    this.analysis.set(null);
    this.session.selectedListenerId.set(listenerId);
    this.session.failedExecutionTestCaseIds.set([]);
    const listener = this.currentListener();
    const endpoints =
      listener?.endpoints.filter((endpoint) => endpoint.enabled) ?? [];
    this.session.selectedProviderIds.set(
      endpoints.map((endpoint) => endpoint.id),
    );
    const configuredQuorum = listener?.quorum;
    let defaultQuorum: number | null = null;
    if (
      configuredQuorum !== undefined &&
      Number.isSafeInteger(configuredQuorum) &&
      configuredQuorum > endpoints.length / 2 &&
      configuredQuorum <= endpoints.length
    ) {
      defaultQuorum = configuredQuorum;
    } else if (endpoints.length > 0) {
      defaultQuorum = Math.floor(endpoints.length / 2) + 1;
    }
    this.session.evaluationQuorum.set(defaultQuorum);
    this.session.discovery.set(null);
    this.session.testCases.set([]);
    this.session.requestDrafts.set({});
    this.session.requestValidationErrors.set({});
    this.session.productionSupport.set(null);
    this.session.productionTestResults.set({});
    this.session.runningProductionTestCaseIds.set([]);
    if (!listenerId) {
      return;
    }
    this.api.playgroundCatalogue(listenerId).subscribe({
      next: (value) => {
        this.session.productionSupport.set(
          (value as { productionSupport?: ProductionSupportSummary })
            .productionSupport ?? null,
        );
        this.session.testCases.set(
          value.testCases.map((testCase: PlaygroundTestCase) => ({
            ...testCase,
            originalRequest: structuredClone(testCase.request),
            originalUnavailableReason: testCase.unavailableReason,
            selected: true,
          })),
        );
      },
      error: (error) => {
        this.statusMessage = this.managementErrorMessage(
          error,
          'Unable to load RPC methods',
        );
      },
    });
  }

  toggleProvider(providerId: string): void {
    const selected = new Set(this.session.selectedProviderIds());
    if (selected.has(providerId)) {
      selected.delete(providerId);
    } else {
      selected.add(providerId);
    }
    this.session.selectedProviderIds.set([...selected]);
  }

  selectAllProviders(): void {
    const listener = this.currentListener();
    this.session.selectedProviderIds.set(
      listener?.endpoints
        .filter((endpoint) => listener.blockchain !== 'ergo' || endpoint.enabled)
        .map((endpoint) => endpoint.id) ?? [],
    );
  }

  clearProviders(): void {
    this.session.selectedProviderIds.set([]);
  }

  discover(): void {
    const listenerId = this.session.selectedListenerId();
    const providerIds = this.discoveryProviderIds();
    if (!listenerId || providerIds.length === 0) {
      return;
    }
    this.statusMessage = 'Discovering reference block...';
    this.session.running.set(true);
    this.api
      .playgroundDiscover({
        listenerId,
        providerIds,
        ...(this.referenceHeightOverride === null
          ? {}
          : { referenceHeight: this.referenceHeightOverride }),
      })
      .pipe(finalize(() => this.session.running.set(false)))
      .subscribe({
        next: (value: unknown) => {
          const response = value as {
            discovery: PlaygroundDiscovery;
            testCases: PlaygroundTestCase[];
          };
          this.session.discovery.set(response.discovery);
          this.referenceHeightOverride = response.discovery.referenceHeight;
          this.session.testCases.set(
            response.testCases.map((testCase: PlaygroundTestCase) => ({
              ...testCase,
              originalRequest: structuredClone(testCase.request),
              originalUnavailableReason: testCase.unavailableReason,
              selected: true,
            })),
          );
          this.session.requestDrafts.set({});
          this.session.requestValidationErrors.set({});
          this.session.referenceHeight.set(response.discovery.referenceHeight);
          this.statusMessage = `Reference block ${response.discovery.referenceHeight} discovered`;
        },
        error: (error) => {
          this.statusMessage = this.managementErrorMessage(
            error,
            'Discovery failed',
          );
        },
      });
  }

  run(testCases?: PlaygroundTestCase[]): void {
    const listenerId = this.session.selectedListenerId();
    const selected =
      testCases ??
      this.session.testCases().filter((testCase) => testCase.selected);
    const providerIds = [...this.session.selectedProviderIds()];
    if (!listenerId || providerIds.length === 0 || selected.length === 0) {
      return;
    }
    const invalidRequest = selected.find(
      (testCase) => this.session.requestValidationErrors()[testCase.id],
    );
    if (invalidRequest) {
      this.statusMessage = `Fix invalid JSON for ${invalidRequest.method} before running`;
      return;
    }

    const executionId = crypto.randomUUID();
    const timeoutMs = this.timeoutMs;
    const recorder = this.runRecorder(executionId, 'direct', selected, providerIds);
    this.session.running.set(true);
    this.session.executionId.set(executionId);
    this.session.runningTestCaseIds.set(
      selected.map((testCase) => testCase.id),
    );
    this.session.failedExecutionTestCaseIds.update((failedIds) =>
      failedIds.filter(
        (id) => !selected.some((testCase) => testCase.id === id),
      ),
    );
    this.statusMessage = 'Running RPC requests...';
    const completed = new Set<string>();
    let offset = 0;
    const recordResults = (results: ExecutionResult[]) => {
      const existing = { ...this.session.executionResults() };
      const executionDiscovery = structuredClone(this.session.discovery());
      for (const result of results) {
        completed.add(result.testCaseId);
        const key = this.executionKey(result.testCaseId, listenerId);
        const resultWithDiscovery = {
          ...result,
          timeoutMs,
          ...(executionDiscovery ? { discovery: executionDiscovery } : {}),
        };
        existing[key] = [...(existing[key] ?? []), resultWithDiscovery];
        recorder.add(result.testCaseId, { result: resultWithDiscovery });
      }
      recorder.save(false);
      this.session.executionResults.set(existing);
      this.session.runningTestCaseIds.update((ids) =>
        ids.filter((id) => !completed.has(id)),
      );
      this.session.failedExecutionTestCaseIds.update((ids) =>
        ids.filter((id) => !completed.has(id)),
      );
    };
    const progress = timer(500, 500)
      .pipe(exhaustMap(() => this.api.playgroundProgress(executionId, offset)))
      .subscribe({
        next: (value) => {
          offset = value.nextOffset;
          recordResults(value.results);
          this.statusMessage = `Running RPC requests... ${completed.size} of ${selected.length} completed`;
        },
        error: (error) => {
          const message = this.managementErrorMessage(
            error,
            'Unknown progress error',
          );
          this.statusMessage = `Live progress unavailable; waiting for final results: ${message}`;
        },
      });
    this.api
      .playgroundExecute({
        listenerId,
        providerIds,
        executionId,
        timeoutMs,
        testCases: selected.map((testCase) => ({
          id: testCase.id,
          request: structuredClone(testCase.request),
        })),
      })
      .pipe(
        finalize(() => {
          progress.unsubscribe();
          recorder.save(true);
          this.session.running.set(false);
          this.session.executionId.set(null);
          this.session.runningTestCaseIds.set([]);
        }),
      )
      .subscribe({
        next: (value: unknown) => {
          const response = value as { results: ExecutionResult[] };
          recordResults(response.results.slice(offset));
          this.statusMessage = 'Execution completed';
        },
        error: (error) => {
          this.session.failedExecutionTestCaseIds.set(
            selected
              .filter((testCase) => !completed.has(testCase.id))
              .map((testCase) => testCase.id),
          );
          this.statusMessage = this.managementErrorMessage(
            error,
            'Execution failed',
          );
        },
      });
  }

  runAll(): void {
    this.run(this.session.testCases());
  }

  runProduction(testCases?: PlaygroundTestCase[]): void {
    const listenerId = this.session.selectedListenerId();
    const selected =
      testCases ??
      this.session.testCases().filter((testCase) => testCase.selected);
    if (!listenerId || selected.length === 0) {
      return;
    }
    const invalidRequest = selected.find(
      (testCase) => this.session.requestValidationErrors()[testCase.id],
    );
    if (invalidRequest) {
      this.statusMessage = `Fix invalid JSON for ${invalidRequest.method} before production testing`;
      return;
    }

    const executionId = crypto.randomUUID();
    const providerIds =
      this.currentListener()?.endpoints.filter((endpoint) => endpoint.enabled).map((endpoint) => endpoint.id) ?? [];
    const recorder = this.runRecorder(executionId, 'production', selected, providerIds);
    this.session.productionTestRunning.set(true);
    this.session.productionTestExecutionId.set(executionId);
    this.session.runningProductionTestCaseIds.set(
      selected.map((testCase) => testCase.id),
    );
    this.statusMessage = `Testing selected requests through the production ${this.currentListener()?.blockchain === 'ergo' ? 'REST' : 'RPC'} endpoint...`;

    const completed = new Set<string>();
    let offset = 0;
    const recordResults = (results: ProductionTestResult[]) => {
      const existing = { ...this.session.productionTestResults() };
      for (const result of results) {
        completed.add(result.testCaseId);
        const key = this.productionExecutionKey(result.testCaseId, listenerId);
        existing[key] = [...(existing[key] ?? []), result];
        recorder.add(result.testCaseId, { production: result });
      }
      recorder.save(false);
      this.session.productionTestResults.set(existing);
      this.session.runningProductionTestCaseIds.update((ids) =>
        ids.filter((id) => !completed.has(id)),
      );
    };
    const progress = timer(500, 500)
      .pipe(
        exhaustMap(() => this.api.playgroundProductionProgress(executionId, offset)),
      )
      .subscribe({
        next: (value) => {
          offset = value.nextOffset;
          recordResults(value.results);
          this.statusMessage = `Testing production requests... ${completed.size} of ${selected.length} completed`;
        },
        error: (error) => {
          const message = this.managementErrorMessage(
            error,
            'Unknown progress error',
          );
          this.statusMessage = `Live progress unavailable; waiting for final results: ${message}`;
        },
      });

    this.api
      .playgroundTestProduction({
        listenerId,
        executionId,
        testCases: selected.map((testCase) => ({
          id: testCase.id,
          request: structuredClone(testCase.request),
        })),
      })
      .pipe(
        finalize(() => {
          progress.unsubscribe();
          recorder.save(true);
          this.session.runningProductionTestCaseIds.set([]);
          this.session.productionTestRunning.set(false);
          this.session.productionTestExecutionId.set(null);
        }),
      )
      .subscribe({
        next: (value: unknown) => {
          const response = value as { results: ProductionTestResult[] };
          recordResults(response.results.slice(offset));
          this.statusMessage = 'Production testing completed';
        },
        error: (error) => {
          this.statusMessage = this.managementErrorMessage(
            error,
            'Production testing failed',
          );
        },
      });
  }

  runProductionAll(): void {
    this.runProduction(this.session.testCases());
  }

  cancelProduction(): void {
    const executionId = this.session.productionTestExecutionId();
    if (!executionId) {
      return;
    }
    this.api.playgroundCancelProductionTest(executionId).subscribe({
      next: () => (this.statusMessage = 'Production test cancellation requested'),
      error: (error) => {
        this.statusMessage = this.managementErrorMessage(
          error,
          'Production test cancellation failed',
        );
      },
    });
  }

  cancel(): void {
    const executionId = this.session.executionId();
    if (executionId) {
      this.api.playgroundCancel(executionId).subscribe({
        next: () => (this.statusMessage = 'Cancellation requested'),
        error: (error) => {
          this.statusMessage = this.managementErrorMessage(
            error,
            'Cancellation request failed',
          );
        },
      });
    }
  }

  private runRecorder(
    id: string,
    kind: RunKind,
    selected: PlaygroundTestCase[],
    providerIds: string[],
  ) {
    const listener = this.currentListener();
    const requests = new Map(selected.map((testCase) => [testCase.id, structuredClone(testCase)]));
    const items: AnalysisRunItem[] = [];
    const run = {
      id,
      kind,
      startedAt: new Date().toISOString(),
      listener: {
        id: listener?.id ?? '',
        name: listener?.name ?? '',
        slug: listener?.slug ?? '',
        blockchain: listener?.blockchain ?? 'bsc',
      },
      providers: providerIds.map((providerId) => ({
        id: providerId,
        name: listener?.endpoints.find((endpoint) => endpoint.id === providerId)?.name || providerId,
      })),
      total: selected.length,
      quorum: kind === 'direct' ? this.session.evaluationQuorum() : (listener?.quorum ?? null),
      ...(kind === 'direct' ? { timeoutMs: this.timeoutMs } : {}),
      referenceHeight: this.session.discovery()?.referenceHeight ?? null,
    };
    return {
      add: (testCaseId: string, outcome: Partial<AnalysisRunItem>) => {
        const testCase = requests.get(testCaseId);
        if (testCase) {
          items.push({ testCase, ...outcome });
        }
      },
      save: (complete: boolean) => {
        if (!items.length) {
          return;
        }
        this.lastRunId.set(id);
        this.runStore
          .save({ ...run, complete, items: [...items] })
          .then(() => this.refreshRuns())
          .catch(() => {
            this.statusMessage = 'Unable to store this run for analysis; browser storage may be full';
          });
      },
    };
  }

  private refreshRuns(): void {
    this.runStore.list().then(
      (runs) => this.runs.set(runs.map(summarizeRun)),
      () => this.runs.set([]),
    );
  }

  recentRuns(): RunSummary[] {
    return this.runs()
      .filter((run) => run.kind === this.mode && run.listenerId === this.session.selectedListenerId())
      .slice(0, 5);
  }

  clearRuns(): void {
    void this.runStore.clear().then(() => {
      this.lastRunId.set('');
      this.analysis.set(null);
      this.refreshRuns();
    }, () => {
      this.statusMessage = 'Unable to clear runs from browser storage';
    });
  }

  openRun(runId: string, testCaseId?: string): void {
    this.editingTestCaseId.set(null);
    this.analysis.set({ runId, requestId: testCaseId ?? null });
  }

  private productionExecutionKey(testCaseId: string, listenerId: string): string {
    return `${listenerId}:${testCaseId}`;
  }

  latestProduction(testCaseId: string): ProductionTestResult | undefined {
    const executions =
      this.session.productionTestResults()[
        this.productionExecutionKey(
          testCaseId,
          this.session.selectedListenerId(),
        )
      ];
    return executions?.[executions.length - 1];
  }

  productionStatus(testCaseId: string): string {
    if (this.session.runningProductionTestCaseIds().includes(testCaseId)) {
      return 'running';
    }
    return this.latestProduction(testCaseId)?.status ?? 'not-tested';
  }

  productionStatusLabel(testCaseId: string): string {
    const labels: Record<string, string> = {
      'not-tested': 'Not tested',
      running: 'Running',
      accepted: 'Accepted',
      rejected: 'Rejected',
      failed: 'Failed',
      cancelled: 'Cancelled',
    };
    return labels[this.productionStatus(testCaseId)] ?? this.productionStatus(testCaseId);
  }

  productionSupportStatus(testCase: PlaygroundTestCase): string {
    const support = this.session.productionSupport()?.methods.find(
      (item) => item.method === testCase.method,
    );
    return support?.status ?? 'unknown';
  }

  productionSupportStatusLabel(testCase: PlaygroundTestCase): string {
    const labels: Record<string, string> = {
      supported: 'Supported',
      partial: 'Partial',
      unsupported: 'Unsupported',
      unknown: 'Unknown',
    };
    return labels[this.productionSupportStatus(testCase)] ?? 'Unknown';
  }

  latest(testCaseId: string): ExecutionResult | undefined {
    const executions =
      this.session.executionResults()[
        this.executionKey(testCaseId, this.session.selectedListenerId())
      ];
    return executions?.[executions.length - 1];
  }

  hasCurrentProductionResult(testCase: PlaygroundTestCase): boolean {
    const result = this.latestProduction(testCase.id);
    if (!result || this.session.requestValidationErrors()[testCase.id]) {
      return false;
    }
    return JSON.stringify(result.request) === JSON.stringify(testCase.request);
  }

  consensus(result: ExecutionResult) {
    return evaluateQuorum(result, this.session.evaluationQuorum());
  }

  comparisonConsensusState(result: ExecutionResult): 'accepted' | 'rejected' | null {
    const evaluation = this.consensus(result);
    return evaluation?.status === 'evaluated' ? evaluation.state : null;
  }

  private exportExecution(testCaseId: string) {
    const result = this.latest(testCaseId);

    return result
      ? { ...result, consensus: this.consensus(result) ?? null }
      : null;
  }

  status(testCaseId: string): string {
    if (this.session.runningTestCaseIds().includes(testCaseId)) {
      return 'running';
    }
    if (this.session.failedExecutionTestCaseIds().includes(testCaseId)) {
      return 'execution-error';
    }
    return this.latest(testCaseId)?.status ?? 'not-executed';
  }

  statusLabel(testCaseId: string): string {
    return comparisonLabel(this.status(testCaseId));
  }

  shortStatusLabel(testCaseId: string): string {
    return comparisonLabel(this.status(testCaseId), true);
  }

  visibleTestCases(): PlaygroundTestCase[] {
    const search = this.session.search().toLowerCase();
    return this.session.testCases().filter((testCase) => {
      return (
        !search ||
        `${testCase.method} ${testCase.name}`.toLowerCase().includes(search)
      );
    });
  }

  editRequest(testCaseId: string): void {
    this.analysis.set(null);
    this.editingTestCaseId.set(testCaseId);
  }

  editingTestCase(): PlaygroundTestCase | undefined {
    return this.session.testCases().find((testCase) => testCase.id === this.editingTestCaseId());
  }

  closePanel(): void {
    this.analysis.set(null);
    this.editingTestCaseId.set(null);
  }

  productionCapabilities(testCase: PlaygroundTestCase) {
    return this.session
      .productionSupport()
      ?.methods.find((item) => item.method === testCase.method)?.capabilities;
  }

  toggleTestCase(testCase: PlaygroundTestCase): void {
    testCase.selected = !testCase.selected;
  }

  hasSelectedTestCases(): boolean {
    return this.session.testCases().some((testCase) => testCase.selected);
  }

  allTestCasesSelected(): boolean {
    const testCases = this.session.testCases();
    return testCases.length > 0 && testCases.every((testCase) => testCase.selected);
  }

  setAllTestCasesSelected(selected: boolean): void {
    this.session.testCases.update((testCases) =>
      testCases.map((testCase) => ({ ...testCase, selected })),
    );
  }

  canRunSelected(): boolean {
    return this.canRun(
      this.session.testCases().filter((testCase) => testCase.selected),
    );
  }

  canRunAll(): boolean {
    return this.canRun(this.session.testCases());
  }

  canRunTestCase(testCase: PlaygroundTestCase): boolean {
    return this.canRun([testCase]);
  }

  /** Production runs always use the listener's enabled providers. */
  discoveryProviderIds(): string[] {
    return this.mode === 'production'
      ? (this.currentListener()?.endpoints.filter((endpoint) => endpoint.enabled).map((endpoint) => endpoint.id) ?? [])
      : this.session.selectedProviderIds();
  }

  currentListener() {
    return this.session
      .listeners()
      .find((listener) => listener.id === this.session.selectedListenerId());
  }
  requestJson(testCase: PlaygroundTestCase): string {
    return (
      this.session.requestDrafts()[testCase.id] ??
      JSON.stringify(testCase.request, null, 2)
    );
  }
  restore(testCase: PlaygroundTestCase): void {
    const request = structuredClone(
      testCase.originalRequest ?? testCase.request,
    );
    testCase.request = request;
    testCase.unavailableReason = testCase.originalUnavailableReason;
    this.session.requestDrafts.update((drafts) => {
      const next = { ...drafts };
      delete next[testCase.id];
      return next;
    });
    this.session.requestValidationErrors.update((errors) => {
      const next = { ...errors };
      delete next[testCase.id];
      return next;
    });
  }
  updateRequest(testCase: PlaygroundTestCase, text: string): void {
    this.session.requestDrafts.update((drafts) => ({
      ...drafts,
      [testCase.id]: text,
    }));
    try {
      const parsed: unknown = JSON.parse(text);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('RPC request must be a JSON object');
      }
      testCase.request = parsed as PlaygroundTestCase['request'];
      if (
        Array.isArray(testCase.request.params) &&
        testCase.request.params.length > 0
      ) {
        testCase.unavailableReason = undefined;
      }
      this.session.requestValidationErrors.update((errors) => {
        const next = { ...errors };
        delete next[testCase.id];
        return next;
      });
    } catch (error) {
      this.session.requestValidationErrors.update((errors) => ({
        ...errors,
        [testCase.id]: error instanceof Error ? error.message : 'Invalid JSON',
      }));
    }
  }
  isRequestModified(testCase: PlaygroundTestCase): boolean {
    const draft = this.session.requestDrafts()[testCase.id];
    if (draft !== undefined) {
      return (
        draft !==
        JSON.stringify(testCase.originalRequest ?? testCase.request, null, 2)
      );
    }

    return (
      JSON.stringify(testCase.request) !==
      JSON.stringify(testCase.originalRequest ?? testCase.request)
    );
  }
  hasCurrentResult(testCase: PlaygroundTestCase): boolean {
    if (
      this.session.requestValidationErrors()[testCase.id] ||
      this.session.runningTestCaseIds().includes(testCase.id) ||
      this.session.failedExecutionTestCaseIds().includes(testCase.id)
    ) {
      return false;
    }

    const result = this.latest(testCase.id);
    return Boolean(
      result &&
      JSON.stringify(result.request) === JSON.stringify(testCase.request),
    );
  }

  private canRun(testCases: PlaygroundTestCase[]): boolean {
    return (
      testCases.length > 0 &&
      this.discoveryProviderIds().length > 0 &&
      !this.session.running() &&
      !testCases.some(
        (testCase) =>
          this.session.requestValidationErrors()[testCase.id] ||
          testCase.unavailableReason,
      )
    );
  }

  private executionKey(testCaseId: string, listenerId: string): string {
    return `${listenerId}:${testCaseId}`;
  }
  private managementErrorMessage(
    error: {
      status?: number;
      error?: { error?: string; message?: string };
      message?: string;
    },
    fallback: string,
  ): string {
    const message =
      error.error?.error ?? error.error?.message ?? error.message ?? fallback;
    return error.status ? `HTTP ${error.status}: ${message}` : message;
  }
  copy(text: string): void {
    copyText(text);
  }
  download(name: string, text: string): void {
    downloadText(name, text);
  }
  exportFixture(testCase: PlaygroundTestCase): void {
    const fixture = {
      fixtureSchemaVersion: 3,
      blockchain: this.currentListener()?.blockchain ?? 'bsc',
      testCase: {
        id: testCase.id,
        name: testCase.name,
        description: testCase.description,
        request: testCase.request,
      },
      discovery: this.session.discovery(),
      selectedProviders: this.latest(testCase.id)?.selectedProviders ?? [],
      execution: this.exportExecution(testCase.id),
      productionTest: this.latestProduction(testCase.id) ?? null,
      exportedAt: new Date().toISOString(),
    };
    this.download(
      `quorumgate-${testCase.id}.fixture.json`,
      JSON.stringify(fixture, null, 2),
    );
  }
  exportResults(testCases: PlaygroundTestCase[]): void {
    const fixture = {
      fixtureSchemaVersion: 3,
      blockchain: this.currentListener()?.blockchain ?? 'bsc',
      discovery: this.session.discovery(),
      testCases: testCases.map((testCase) => ({
        id: testCase.id,
        name: testCase.name,
        description: testCase.description,
        request: testCase.request,
        execution: this.exportExecution(testCase.id),
        productionTest: this.latestProduction(testCase.id) ?? null,
      })),
      exportedAt: new Date().toISOString(),
    };
    this.download(
      'quorumgate-playground-results.fixture.json',
      JSON.stringify(fixture, null, 2),
    );
  }

  private exportAnalysis(testCases: PlaygroundTestCase[]): void {
    const listener = this.currentListener();
    const report = buildAnalysisExport({
      blockchain: listener?.blockchain ?? 'bsc',
      discovery: this.session.discovery(),
      quorum: this.session.evaluationQuorum(),
      providers:
        listener?.endpoints
          .filter((endpoint) => endpoint.enabled)
          .map((endpoint) => ({ id: endpoint.id, name: endpoint.name })) ?? [],
      testCases,
      latest: (testCaseId) => this.latest(testCaseId),
      productionSupport: this.session.productionSupport() ?? undefined,
      latestProduction: (testCaseId) => this.latestProduction(testCaseId),
    });
    this.download(
      'quorumgate-playground-analysis.json',
      JSON.stringify(report, null, 2),
    );
  }

  exportAnalysisSelected(): void {
    this.exportAnalysis(
      this.session.testCases().filter((testCase) => testCase.selected),
    );
  }

  exportAnalysisChoice(choice: string): void {
    if (choice === 'selected') {
      this.exportAnalysisSelected();
    } else if (choice === 'remaining') {
      this.exportAnalysis(
        this.session
          .testCases()
          .filter(
            (testCase) =>
              (this.latest(testCase.id)?.normalizedDifferences.differences
                .length ?? 0) > 0,
          ),
      );
    } else {
      this.exportAnalysis(this.session.testCases());
    }
  }

  exportAnalysisFixture(testCase: PlaygroundTestCase): void {
    this.exportAnalysis([testCase]);
  }

  exportSelected(): void {
    this.exportResults(
      this.session.testCases().filter((testCase) => testCase.selected),
    );
  }

  exportChoice(choice: string): void {
    if (choice === 'selected') {
      this.exportSelected();
    } else if (choice === 'remaining') {
      this.exportRemainingDifferences();
    } else {
      this.exportAll();
    }
  }

  exportRemainingDifferences(): void {
    this.exportResults(
      this.session
        .testCases()
        .filter(
          (testCase) =>
            (this.latest(testCase.id)?.normalizedDifferences.differences
              .length ?? 0) > 0,
        ),
    );
  }

  exportAll(): void {
    this.exportResults(this.session.testCases());
  }

  copyCurl(testCase: PlaygroundTestCase): void {
    const listener = this.currentListener();
    if (listener?.blockchain === 'ergo' && this.session.requestValidationErrors()[testCase.id]) {
      this.statusMessage = 'Fix the request JSON before copying curl';
      return;
    }
    const curl = buildCurl(listener, testCase, testCase.request, this.requestJson(testCase));
    if ('error' in curl) {
      this.statusMessage = curl.error;
      return;
    }
    this.copy(curl.command);
  }
}
