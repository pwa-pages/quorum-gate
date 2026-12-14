import { DatePipe, DecimalPipe, JsonPipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { catchError, map, of, startWith, switchMap } from 'rxjs';
import { LucideArrowLeft } from '@lucide/angular';
import { applyEdits, format } from 'jsonc-parser';
import type {
  ListenerStatistics,
  ListenerSummary,
  VerificationRecord,
  VerificationDiagnostics,
  DiagnosticStatus,
} from '@quorum-gate/shared-types';
import { PageState, errorMessage } from '../page-state';
import { responseDifferences } from './response-differences';

@Component({
  standalone: true,
  selector: 'app-history',
  imports: [DatePipe, DecimalPipe, JsonPipe, RouterLink, LucideArrowLeft],
  templateUrl: './history.html',
  styleUrl: './history.scss',
})
export class History extends PageState {
  private static readonly ARCHIVED_DIAGNOSTICS_PAGE_SIZE = 100;
  private readonly router = inject(Router);
  private readonly params = toSignal(this.route.paramMap);
  private archivedDiagnosticsListenerId: string | null = null;
  protected readonly listeners = signal<ListenerSummary[]>([]);
  protected readonly selectedListener = computed(() =>
    this.listeners().find(
      (item) => item.id === this.params()?.get('listenerId'),
    ),
  );
  protected readonly history = signal<VerificationRecord[]>([]);
  protected readonly archivedDiagnostics = signal<
    Array<{ id: number; timestamp: string }>
  >([]);
  protected readonly archivedDiagnosticsLoading = signal(false);
  protected readonly archivedDiagnosticsError = signal('');
  protected readonly archivedDiagnosticsLoadingMore = signal(false);
  protected readonly archivedDiagnosticsMoreError = signal('');
  protected readonly archivedDiagnosticsHasMore = signal(false);
  protected readonly selectedArchivedDiagnostic = signal<{
    id: number;
    timestamp: string;
  } | null>(null);
  protected readonly outcomeFilter = signal('all');
  protected readonly filteredHistory = computed(() =>
    this.history().filter(
      (record) =>
        this.outcomeFilter() === 'all' ||
        (record.outcome ?? (record.success ? 'success' : 'failed')) ===
          this.outcomeFilter(),
    ),
  );
  protected readonly statistics = signal<ListenerStatistics | null>(null);
  protected readonly expandedRecordId = signal<number | null>(null);
  protected readonly selectedRecord = signal<VerificationRecord | null>(null);
  protected readonly diagnostics = signal<VerificationDiagnostics | null>(null);
  protected readonly diagnosticsLoading = signal(false);
  protected readonly diagnosticsError = signal('');
  protected readonly diagnosticsStatus = signal<DiagnosticStatus>('missing');
  protected readonly copyError = signal('');
  protected readonly differences = computed(() => {
    const diagnostics = this.diagnostics();
    return diagnostics ? responseDifferences(diagnostics) : null;
  });
  protected readonly diagnosticsJson = computed(() => {
    const diagnostics = this.diagnostics();
    const record = this.selectedRecord();
    if (!diagnostics) {
      return '';
    }
    const parse = (value: string | undefined): unknown => {
      if (value === undefined) {
        return undefined;
      }
      try {
        return JSON.parse(value);
      } catch {
        return value;
      }
    };
    const comparison = this.differences();
    return JSON.stringify(
      {
        incomingRequest: parse(diagnostics.incomingRequest),
        outgoingResponse: parse(diagnostics.outgoingResponse),
        requestOmitted: diagnostics.requestOmitted,
        responseOmitted: diagnostics.responseOmitted,
        omitted: diagnostics.omitted,
        excludedPaths: diagnostics.excludedPaths,
        compactFormat: 'format' in diagnostics ? diagnostics.format : undefined,
        payloadsOmitted:
          'payloadsOmitted' in diagnostics
            ? diagnostics.payloadsOmitted
            : undefined,
        consensus: diagnostics.consensus ?? record?.details?.consensus,
        endpoints: diagnostics.endpoints.map((endpoint) => ({
          endpoint: record
            ? this.endpointName(record, endpoint.endpointId)
            : (this.selectedListener()?.endpoints.find(
                (item) => item.id === endpoint.endpointId,
              )?.name ?? endpoint.endpointId),
          endpointId: endpoint.endpointId,
          state: endpoint.state,
          group: endpoint.group,
          httpStatus: endpoint.httpStatus,
          latencyMs: endpoint.latencyMs,
          error: endpoint.error,
          responseOmitted: endpoint.responseOmitted,
          normalizationOmitted: endpoint.normalizationOmitted,
          original: parse(endpoint.original),
          normalized: parse(endpoint.normalized),
        })),
        differencesFromGroup1: comparison?.differences,
        comparisonUnavailableGroups: comparison?.unavailableGroups.length
          ? comparison.unavailableGroups
          : undefined,
        comparisonTruncated: comparison?.truncated || undefined,
      },
      null,
      2,
    );
  });
  protected readonly formattedResponse = computed(() => {
    const response = this.history().find(
      (record) => record.id === this.expandedRecordId(),
    )?.details?.agreedResponse;
    return response === undefined
      ? null
      : applyEdits(
          response,
          format(response, undefined, { insertSpaces: true, tabSize: 2 }),
        );
  });
  constructor() {
    super();
    this.load(
      (params) =>
        this.api.listeners().pipe(
          switchMap((listeners) => {
            const id = params.get('listenerId') ?? '';
            if (!listeners.some((item) => item.id === id)) {
              return of({
                listeners,
                monitoring: null,
                error: 'The requested listener was not found.',
              });
            }
            return this.api.monitoring(id).pipe(
              map((monitoring) => ({ listeners, monitoring, error: '' })),
              catchError((error: unknown) =>
                of({ listeners, monitoring: null, error: errorMessage(error) }),
              ),
              startWith({ listeners, monitoring: null, error: '' }),
            );
          }),
        ),
      ({ listeners, monitoring, error }) => {
        this.listeners.set(listeners);
        if (error) {
          this.error.set(error);
        }
        if (monitoring) {
          this.history.set(monitoring.history);
          this.statistics.set(monitoring.statistics);
          const listenerId = this.selectedListener()?.id ?? '';
          this.loadArchivedDiagnostics(listenerId);
        }
      },
      true,
      () => {
        this.listeners.set([]);
        this.history.set([]);
        this.statistics.set(null);
        this.expandedRecordId.set(null);
        this.selectedRecord.set(null);
        this.selectedArchivedDiagnostic.set(null);
        this.diagnostics.set(null);
        this.archivedDiagnostics.set([]);
        this.archivedDiagnosticsError.set('');
        this.archivedDiagnosticsLoading.set(false);
        this.archivedDiagnosticsLoadingMore.set(false);
        this.archivedDiagnosticsMoreError.set('');
        this.archivedDiagnosticsHasMore.set(false);
        this.archivedDiagnosticsListenerId = null;
      },
    );
  }
  protected endpointName(
    record: VerificationRecord,
    endpointId: string,
  ): string {
    return (
      record.details?.outcomes.find(
        (outcome) => outcome.endpointId === endpointId,
      )?.endpointName ??
      this.selectedListener()?.endpoints.find(
        (endpoint) => endpoint.id === endpointId,
      )?.name ??
      'Unknown endpoint'
    );
  }
  protected groupNames(
    record: VerificationRecord,
    endpointIds: string[],
  ): string {
    return endpointIds.map((id) => this.endpointName(record, id)).join(', ');
  }
  protected toggleResponse(id: number): void {
    this.expandedRecordId.update((current) => (current === id ? null : id));
  }
  protected showDetails(record: VerificationRecord): void {
    this.selectedArchivedDiagnostic.set(null);
    this.selectedRecord.set(record);
    this.loadDiagnostics(
      record.listenerId,
      record.id,
      () => this.selectedRecord()?.id === record.id,
    );
  }
  protected showArchivedDetails(diagnostic: {
    id: number;
    timestamp: string;
  }): void {
    const listenerId = this.selectedListener()?.id;
    if (!listenerId) {
      this.archivedDiagnosticsError.set(
        'The selected listener is unavailable.',
      );
      return;
    }
    this.selectedRecord.set(null);
    this.selectedArchivedDiagnostic.set(diagnostic);
    this.loadDiagnostics(
      listenerId,
      diagnostic.id,
      () => this.selectedArchivedDiagnostic()?.id === diagnostic.id,
    );
  }
  private loadDiagnostics(
    listenerId: string,
    recordId: number,
    isSelectionCurrent: () => boolean,
  ): void {
    this.diagnostics.set(null);
    this.diagnosticsError.set('');
    this.diagnosticsStatus.set('missing');
    this.copyError.set('');
    this.diagnosticsLoading.set(true);
    const context = this.currentContext();
    this.api
      .diagnostics(listenerId, recordId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ diagnostics, status }) => {
          if (!this.isCurrent(context) || !isSelectionCurrent()) {
            return;
          }
          this.diagnostics.set(diagnostics);
          this.diagnosticsStatus.set(
            status ?? (diagnostics ? 'available' : 'missing'),
          );
          this.diagnosticsLoading.set(false);
        },
        error: (error: unknown) => {
          if (!this.isCurrent(context) || !isSelectionCurrent()) {
            return;
          }
          this.diagnosticsError.set(errorMessage(error));
          this.diagnosticsLoading.set(false);
        },
      });
  }
  private loadArchivedDiagnostics(listenerId: string): void {
    if (this.archivedDiagnosticsListenerId === listenerId) {
      return;
    }
    this.archivedDiagnosticsListenerId = listenerId;
    this.archivedDiagnostics.set([]);
    this.archivedDiagnosticsLoading.set(true);
    this.archivedDiagnosticsError.set('');
    this.archivedDiagnosticsMoreError.set('');
    this.archivedDiagnosticsHasMore.set(false);
    const context = this.currentContext();
    this.api
      .archivedDiagnostics(listenerId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (diagnostics) => {
          if (!this.isCurrent(context)) {
            return;
          }
          this.archivedDiagnostics.set(diagnostics);
          this.archivedDiagnosticsHasMore.set(
            diagnostics.length === History.ARCHIVED_DIAGNOSTICS_PAGE_SIZE,
          );
          this.archivedDiagnosticsLoading.set(false);
        },
        error: (error: unknown) => {
          if (!this.isCurrent(context)) {
            return;
          }
          this.archivedDiagnosticsError.set(errorMessage(error));
          this.archivedDiagnosticsLoading.set(false);
        },
      });
  }
  protected retryArchivedDiagnostics(): void {
    const listenerId = this.selectedListener()?.id;
    if (!listenerId || this.archivedDiagnosticsLoading()) {
      return;
    }
    this.archivedDiagnosticsListenerId = null;
    this.loadArchivedDiagnostics(listenerId);
  }
  protected loadMoreArchivedDiagnostics(): void {
    const diagnostics = this.archivedDiagnostics();
    const oldestId = diagnostics.reduce(
      (oldest, diagnostic) => Math.min(oldest, diagnostic.id),
      Number.POSITIVE_INFINITY,
    );
    const listenerId = this.archivedDiagnosticsListenerId;
    if (
      !listenerId ||
      !Number.isSafeInteger(oldestId) ||
      !this.archivedDiagnosticsHasMore() ||
      this.archivedDiagnosticsLoadingMore()
    ) {
      return;
    }

    this.archivedDiagnosticsLoadingMore.set(true);
    this.archivedDiagnosticsMoreError.set('');
    const context = this.currentContext();
    this.api
      .archivedDiagnostics(listenerId, oldestId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => {
          if (
            !this.isCurrent(context) ||
            this.archivedDiagnosticsListenerId !== listenerId
          ) {
            return;
          }
          const knownIds = new Set(
            this.archivedDiagnostics().map((diagnostic) => diagnostic.id),
          );
          this.archivedDiagnostics.update((current) => [
            ...current,
            ...page.filter((diagnostic) => !knownIds.has(diagnostic.id)),
          ]);
          this.archivedDiagnosticsHasMore.set(
            page.length === History.ARCHIVED_DIAGNOSTICS_PAGE_SIZE,
          );
          this.archivedDiagnosticsLoadingMore.set(false);
        },
        error: (error: unknown) => {
          if (
            !this.isCurrent(context) ||
            this.archivedDiagnosticsListenerId !== listenerId
          ) {
            return;
          }
          this.archivedDiagnosticsMoreError.set(errorMessage(error));
          this.archivedDiagnosticsLoadingMore.set(false);
        },
      });
  }
  protected closeDetails(): void {
    this.selectedRecord.set(null);
    this.selectedArchivedDiagnostic.set(null);
    this.expandedRecordId.set(null);
  }
  protected formatJson(value: string): string {
    return applyEdits(
      value,
      format(value, undefined, { insertSpaces: true, tabSize: 2 }),
    );
  }
  protected async copyJson(value: string): Promise<void> {
    this.copyError.set('');
    try {
      await navigator.clipboard.writeText(value);
    } catch (error) {
      this.copyError.set(`Could not copy response: ${errorMessage(error)}`);
    }
  }
  protected outcomeLabel(status: string): string {
    const labels: Record<string, string> = {
      response: 'Successful response',
      matching: 'Successful response (matching quorum)',
      disagreeing: 'Successful response (different from quorum)',
      unresolved: 'Successful response (historical, no quorum)',
      invalid: 'Invalid response',
      unavailable: 'Transport failure',
      'rate-limited': 'Rate limited',
      'http-error': 'HTTP error',
      'timed-out': 'Timeout',
      cancelled: 'Cancelled',
      'not-dispatched': 'Not dispatched',
    };
    return labels[status] ?? status;
  }
  protected requestOutcome(record: VerificationRecord): string {
    if (record.outcome === 'rejected') {
      return 'Rejected';
    }
    if (record.success) {
      return 'Quorum met';
    }
    return 'Quorum failed';
  }
  protected showListenerList(): void {
    void this.router.navigate(['/']);
  }
}
