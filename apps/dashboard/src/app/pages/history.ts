import { DatePipe, DecimalPipe, DOCUMENT, JsonPipe } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  ElementRef,
  HostListener,
  inject,
  Injector,
  signal,
  ViewChild,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import { catchError, map, of, startWith, Subscription, switchMap } from 'rxjs';
import { LucideArrowLeft } from '@lucide/angular';
import { applyEdits, format } from 'jsonc-parser';
import type {
  ListenerStatistics,
  ListenerSummary,
  VerificationRecord,
  VerificationDiagnostics,
  DiagnosticStatus,
  VerificationHistoryFilter,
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
  private static readonly MAX_HISTORY_RECORDS = 500;
  private readonly router = inject(Router);
  private readonly injector = inject(Injector);
  private readonly document = inject(DOCUMENT);
  private readonly params = toSignal(this.route.paramMap);
  private historyRequest?: Subscription;
  private historyGeneration = 0;
  private latestId = 0;
  private historyListenerId = '';
  private browsingHistory = false;
  private historyScrollTop = 0;
  @ViewChild('historyContainer')
  private historyContainer?: ElementRef<HTMLElement>;
  protected readonly listeners = signal<ListenerSummary[]>([]);
  protected readonly selectedListener = computed(() =>
    this.listeners().find(
      (item) => item.id === this.params()?.get('listenerId'),
    ),
  );
  protected readonly history = signal<VerificationRecord[]>([]);
  protected readonly outcomeFilter = signal('all');
  protected readonly methodFilter = signal('');
  protected readonly sinceFilter = signal('');
  protected readonly untilFilter = signal('');
  protected readonly historyLoading = signal(false);
  protected readonly historyError = signal('');
  protected readonly nextCursor = signal<number | null>(null);
  protected readonly newRecords = signal(false);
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
          this.statistics.set(monitoring.statistics);
          const listenerId = this.selectedListener()?.id ?? '';
          if (this.historyListenerId !== listenerId) {
            this.historyListenerId = listenerId;
            this.resetHistory();
          } else {
            this.loadHistoryPage();
          }
        }
      },
      true,
      () => {
        this.listeners.set([]);
        this.history.set([]);
        this.historyRequest?.unsubscribe();
        this.historyGeneration++;
        this.historyListenerId = '';
        this.historyLoading.set(false);
        this.historyError.set('');
        this.nextCursor.set(null);
        this.newRecords.set(false);
        this.browsingHistory = false;
        this.historyScrollTop = 0;
        this.latestId = 0;
        this.statistics.set(null);
        this.expandedRecordId.set(null);
        this.selectedRecord.set(null);
        this.diagnostics.set(null);
      },
    );
  }

  protected resetHistory(): void {
    this.historyRequest?.unsubscribe();
    this.historyGeneration++;
    this.historyLoading.set(false);
    this.historyError.set('');
    this.history.set([]);
    this.nextCursor.set(null);
    this.newRecords.set(false);
    this.latestId = 0;
    this.browsingHistory = false;
    this.historyScrollTop = 0;
    this.loadHistoryPage();
  }

  @HostListener('window:scroll')
  protected onHistoryScroll(): void {
    const container = this.historyContainer?.nativeElement;
    const window = this.document.defaultView;
    if (!container || !window) {
      return;
    }
    const bounds = container.getBoundingClientRect();
    if (bounds.top < -24) {
      this.browsingHistory = true;
    }
    if (bounds.bottom <= window.innerHeight + 200) {
      this.loadMoreHistory();
    }
  }

  protected returnToLatest(): void {
    const window = this.document.defaultView;
    const container = this.historyContainer?.nativeElement;
    if (window && container) {
      window.scrollTo(
        0,
        Math.max(0, window.scrollY + container.getBoundingClientRect().top),
      );
    }
    this.resetHistory();
  }

  protected loadMoreHistory(): void {
    const cursor = this.nextCursor();
    if (cursor !== null) {
      this.loadHistoryPage(cursor);
    }
  }

  private loadHistoryPage(before?: number): void {
    if (
      !this.historyListenerId ||
      this.historyLoading() ||
      (before !== undefined && before !== this.nextCursor())
    ) {
      return;
    }
    if (before !== undefined) {
      this.browsingHistory = true;
    }
    const outcome = this.outcomeFilter();
    const filter: VerificationHistoryFilter = {
      ...(outcome === 'success' ||
      outcome === 'failed' ||
      outcome === 'rejected'
        ? { outcome }
        : {}),
      ...(this.methodFilter().trim()
        ? { method: this.methodFilter().trim() }
        : {}),
      ...(this.sinceFilter()
        ? { since: new Date(this.sinceFilter()).toISOString() }
        : {}),
      ...(this.untilFilter()
        ? { until: new Date(this.untilFilter()).toISOString() }
        : {}),
    };
    const generation = this.historyGeneration;
    this.historyLoading.set(true);
    this.historyError.set('');
    this.historyRequest = this.api
      .historyPage(this.historyListenerId, filter, before)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (page) => {
          if (generation !== this.historyGeneration) {
            return;
          }
          if (before === undefined) {
            if (this.browsingHistory) {
              if ((page.records[0]?.id ?? 0) > this.latestId) {
                this.newRecords.set(true);
              }
            } else {
              this.history.set(page.records);
              this.nextCursor.set(page.nextCursor);
              this.latestId = page.records[0]?.id ?? 0;
              this.newRecords.set(false);
            }
          } else {
            const known = new Set(this.history().map((record) => record.id));
            const combined = [
              ...this.history(),
              ...page.records.filter((record) => !known.has(record.id)),
            ];
            const dropped = Math.max(
              0,
              combined.length - History.MAX_HISTORY_RECORDS,
            );
            const anchorId = combined[dropped]?.id;
            const container = this.historyContainer?.nativeElement;
            const anchor = dropped
              ? container?.querySelector<HTMLElement>(
                  `[data-record-id="${anchorId}"]`,
                )
              : undefined;
            const oldTop = anchor?.getBoundingClientRect().top;
            this.history.set(combined.slice(dropped));
            this.nextCursor.set(page.nextCursor);
            if (container && oldTop !== undefined && anchorId !== undefined) {
              afterNextRender(
                () => {
                  if (
                    generation !== this.historyGeneration ||
                    container !== this.historyContainer?.nativeElement
                  ) {
                    return;
                  }
                  const newAnchor = container.querySelector<HTMLElement>(
                    `[data-record-id="${anchorId}"]`,
                  );
                  const window = this.document.defaultView;
                  if (newAnchor && window) {
                    window.scrollBy(
                      0,
                      newAnchor.getBoundingClientRect().top - oldTop,
                    );
                  }
                },
                { injector: this.injector },
              );
            }
          }
          this.historyLoading.set(false);
        },
        error: (error: unknown) => {
          if (generation !== this.historyGeneration) {
            return;
          }
          this.historyError.set(errorMessage(error));
          this.historyLoading.set(false);
        },
      });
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
    this.historyScrollTop = this.document.defaultView?.scrollY ?? 0;
    this.selectedRecord.set(record);
    this.loadDiagnostics(record.listenerId, record.id);
  }
  private isSelectedRecord(recordId: number): boolean {
    return this.selectedRecord()?.id === recordId;
  }
  private loadDiagnostics(listenerId: string, recordId: number): void {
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
          if (!this.isCurrent(context) || !this.isSelectedRecord(recordId)) {
            return;
          }
          this.diagnostics.set(diagnostics);
          this.diagnosticsStatus.set(
            status ?? (diagnostics ? 'available' : 'missing'),
          );
          this.diagnosticsLoading.set(false);
        },
        error: (error: unknown) => {
          if (!this.isCurrent(context) || !this.isSelectedRecord(recordId)) {
            return;
          }
          this.diagnosticsError.set(errorMessage(error));
          this.diagnosticsLoading.set(false);
        },
      });
  }
  protected closeDetails(): void {
    this.selectedRecord.set(null);
    this.expandedRecordId.set(null);
    afterNextRender(
      () => {
        this.document.defaultView?.scrollTo(0, this.historyScrollTop);
      },
      { injector: this.injector },
    );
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
    if (record.executionMode === 'single-provider-forwarded') {
      return record.success
        ? 'Forwarded to one provider'
        : 'Forward failed (one provider)';
    }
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
  protected selectListener(id: string): void {
    void this.router.navigate(['/listeners', id, 'history']);
  }
}
