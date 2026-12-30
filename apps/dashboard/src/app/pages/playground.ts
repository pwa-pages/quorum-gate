import { Component, inject, OnInit } from '@angular/core';
import { CommonModule } from '@angular/common';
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

@Component({
  standalone: true,
  selector: 'app-playground',
  imports: [CommonModule, FormsModule],
  templateUrl: './playground.html',
  styleUrl: './playground.scss',
})
export class Playground implements OnInit {
  readonly session = inject(PlaygroundSession);
  private readonly api = inject(GatewayApi);
  referenceHeightOverride: number | null = null;
  timeoutMs = 10000;
  statusMessage = '';
  referenceHeightOffset = 300;
  readonly expandedTestCases = new Set<string>();

  ngOnInit(): void {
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
    const providerIds = this.session.selectedProviderIds();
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
        const resultWithDiscovery = executionDiscovery
          ? { ...result, discovery: executionDiscovery }
          : result;
        existing[key] = [...(existing[key] ?? []), resultWithDiscovery];
      }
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
        timeoutMs: this.timeoutMs,
        testCases: selected.map((testCase) => ({
          id: testCase.id,
          request: structuredClone(testCase.request),
        })),
      })
      .pipe(
        finalize(() => {
          progress.unsubscribe();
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
      }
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
    if (!result) {
      return false;
    }
    return JSON.stringify(result.request) === JSON.stringify(testCase.request);
  }

  consensus(result: ExecutionResult) {
    const evaluations = result.consensusEvaluations;
    if (!evaluations || evaluations.status !== 'evaluated') {
      return evaluations;
    }

    const quorum = this.session.evaluationQuorum();
    const decision = evaluations.decisions.find(
      (item) => item.quorum === quorum,
    );
    if (!decision) {
      return {
        status: 'invalid-quorum' as const,
        reason: `Quorum must be a strict majority of the ${result.selectedProviderCount} selected providers and no greater than that count.`,
      };
    }

    const selected = result.providerOutcomes.find(
      (provider) => provider.providerId === decision.endpointId,
    );

    return {
      status: 'evaluated' as const,
      strategy: evaluations.strategy,
      agreement: evaluations.agreement,
      ...decision,
      ...(selected ? { selectedResponse: selected.rawResponse } : {}),
    };
  }

  comparisonConsensusState(result: ExecutionResult): 'accepted' | 'rejected' | null {
    const evaluation = this.consensus(result);
    return evaluation?.status === 'evaluated' ? evaluation.state : null;
  }

  providerName(result: ExecutionResult, providerId: string): string {
    return (
      result.selectedProviders.find((provider) => provider.id === providerId)
        ?.name || providerId
    );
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
    return this.statusLabelFor(this.status(testCaseId));
  }

  statusLabelFor(status: string): string {
    const labels: Record<string, string> = {
      'not-executed': 'Not executed',
      running: 'Running',
      identical: 'Identical',
      'identical-after-normalization': 'Identical after normalization',
      'json-differences': 'JSON differences',
      'insufficient-responses': 'Insufficient responses',
      'no-successful-responses': 'No successful responses',
      'unsupported-rpc-method': 'Unsupported RPC method',
      'invalid-request': 'Invalid request',
      'execution-error': 'Execution error',
      cancelled: 'Cancelled',
    };
    return labels[status] ?? status;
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

  toggleExpanded(testCaseId: string): void {
    if (this.expandedTestCases.has(testCaseId)) {
      this.expandedTestCases.delete(testCaseId);
    } else {
      this.expandedTestCases.add(testCaseId);
    }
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

  differenceValue(
    result: ExecutionResult,
    difference: ExecutionResult['rawDifferences']['differences'][number],
    providerId: string,
  ): string {
    const outcome = result.providerOutcomes.find(
      (provider) => provider.providerId === providerId,
    );
    if (
      outcome &&
      outcome.status !== 'success' &&
      outcome.status !== 'null-result'
    ) {
      return `(${outcome.status})`;
    }

    return difference.values[providerId] ?? '(missing)';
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
      this.session.selectedProviderIds().length > 0 &&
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
  formatDuration(duration?: number): string {
    return typeof duration === 'number' ? `${duration.toFixed(1)} ms` : '—';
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
    void navigator.clipboard?.writeText(text);
  }
  copyJson(testCase: PlaygroundTestCase): void {
    this.copy(this.requestJson(testCase));
  }
  download(name: string, text: string): void {
    const url = URL.createObjectURL(
      new Blob([text], { type: 'application/json' }),
    );
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = name;
    anchor.click();
    URL.revokeObjectURL(url);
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
    if (listener?.blockchain === 'ergo') {
      if (this.session.requestValidationErrors()[testCase.id]) {
        this.statusMessage = 'Fix the request JSON before copying curl';
        return;
      }
      const request = testCase.request;
      const match = /^(GET|HEAD|POST) (\/\S+)$/.exec(testCase.method);
      if (
        !match ||
        request.restOperationId !== testCase.originalRequest?.restOperationId
      ) {
        this.statusMessage = 'Unable to construct curl for this REST operation';
        return;
      }
      let missingParameter = false;
      const path = match[2].replace(/\{([^}]+)\}/g, (_placeholder, name: string) => {
        const value = request.pathParameters?.[name];
        if (typeof value !== 'string' || value.length === 0) {
          missingParameter = true;
          return '';
        }
        return encodeURIComponent(value);
      });
      if (missingParameter) {
        this.statusMessage = 'Provide all REST path parameters before copying curl';
        return;
      }
      const query = new URLSearchParams(request.queryParameters ?? {}).toString();
      const url = `${location.origin}/rest/${encodeURIComponent(listener.slug)}${path}${query ? `?${query}` : ''}`;
      const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
      const method = match[1] === 'HEAD' ? '--head' : `--request ${match[1]}`;
      const body = typeof request.body === 'string'
        ? ` --header 'content-type: application/json' --data-raw ${quote(request.body)}`
        : '';
      this.copy(`curl ${method}${body} ${quote(url)}`);
      return;
    }
    const url = listener ? `/rpc/${listener.slug}` : '/rpc/selected-listener';
    const command = `curl --request POST --header 'content-type: application/json' --data '${this.requestJson(testCase).replace(/'/g, `'\\''`)}' '${url}'`;
    this.copy(command);
  }

  rawPreview(result: ExecutionResult, providerId: string): string {
    const provider = result.providerOutcomes.find(
      (item) => item.providerId === providerId,
    );
    const raw = provider?.rawResponse ?? '';
    return raw.length > 4000
      ? `${raw.substring(0, 4000)}\n… preview truncated …`
      : raw;
  }

  providerOutcomes(result: ExecutionResult) {
    return result.selectedProviders.map((selected) => ({
      selected,
      result: result.providerOutcomes.find(
        (outcome) => outcome.providerId === selected.id,
      ),
    }));
  }
}
