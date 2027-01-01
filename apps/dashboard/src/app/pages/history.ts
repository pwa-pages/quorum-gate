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
import { catchError, firstValueFrom, map, of, startWith, Subscription, switchMap } from 'rxjs';
import { LucideArrowLeft } from '@lucide/angular';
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
import { HistoryJson } from './history-json';

@Component({
  standalone: true,
  selector: 'app-history',
  imports: [DatePipe, DecimalPipe, JsonPipe, RouterLink, LucideArrowLeft, HistoryJson],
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
  protected readonly clearingHistory = signal(false);
  protected readonly clearHistoryError = signal('');
  protected readonly nextCursor = signal<number | null>(null);
  protected readonly newRecords = signal(false);
  protected readonly statistics = signal<ListenerStatistics | null>(null);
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
    if (!diagnostics) {
      return '';
    }
    return JSON.stringify(diagnostics, null, 2);
  });
  protected readonly providerRows = computed(() => {
    const record = this.selectedRecord();
    if (!record) {
      return [];
    }
    const outcomes = record.details?.outcomes ?? [];
    const diagnostics = this.diagnostics()?.endpoints ?? [];
    const ids = [...new Set([...outcomes.map((item) => item.endpointId), ...diagnostics.map((item) => item.endpointId)])];
    return ids.map((id) => {
      const outcome = outcomes.find((item) => item.endpointId === id);
      const diagnostic = diagnostics.find((item) => item.endpointId === id);
      const groupIndex = record.details?.groups.findIndex((group) => group.endpointIds.includes(id)) ?? -1;
      return {
        id,
        name: this.endpointName(record, id),
        outcome: outcome ? this.endpointOutcome(outcome, record) : this.diagnosticOutcome(diagnostic?.state),
        error: outcome?.error ?? diagnostic?.error,
        httpStatus: outcome?.httpStatus ?? diagnostic?.httpStatus,
        latencyMs: diagnostic?.latencyMs,
        group: diagnostic?.group ?? (groupIndex >= 0 ? groupIndex + 1 : undefined),
      };
    });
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
        this.clearingHistory.set(false);
        this.clearHistoryError.set('');
        this.nextCursor.set(null);
        this.newRecords.set(false);
        this.browsingHistory = false;
        this.historyScrollTop = 0;
        this.latestId = 0;
        this.statistics.set(null);
        this.selectedRecord.set(null);
        this.diagnostics.set(null);
      },
    );
  }

  protected async clearHistory(): Promise<void> {
    const listener = this.selectedListener();
    if (
      !listener ||
      this.clearingHistory() ||
      !confirm(`Clear all request history and diagnostics for “${listener.name}”, regardless of filters?`)
    ) {
      return;
    }
    const context = this.currentContext();
    this.clearingHistory.set(true);
    this.clearHistoryError.set('');
    try {
      await firstValueFrom(this.api.clearHistory(listener.id));
      if (this.isCurrent(context)) {
        this.refresh();
      }
    } catch (error) {
      if (this.isCurrent(context)) {
        this.clearHistoryError.set(errorMessage(error));
      }
    } finally {
      if (this.isCurrent(context)) {
        this.clearingHistory.set(false);
      }
    }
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
    afterNextRender(
      () => {
        this.document.defaultView?.scrollTo(0, this.historyScrollTop);
      },
      { injector: this.injector },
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
      matching: 'Matches selected group',
      disagreeing: 'Different response group',
      unresolved: 'Valid response; no quorum',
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
  protected diagnosticEntries(value: unknown): Array<[string, string]> {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
      : [];
  }
  protected endpointOutcome(
    outcome: NonNullable<VerificationRecord['details']>['outcomes'][number],
    record: VerificationRecord,
  ): string {
    const diagnostic = this.diagnostics()?.endpoints.find(
      (item) => item.endpointId === outcome.endpointId,
    );
    const neverDispatched = outcome.contacted === false || diagnostic?.state === 'never-dispatched';
    let label = this.outcomeLabel(outcome.status);
    if (record.details?.consensus?.strategy === 'ergo-quorum-relative-minimum') {
      if (outcome.status === 'matching') {
        label = 'Eligible for height selection';
      }
      if (outcome.status === 'unresolved') {
        label = record.success ? 'Below acceptable height' : 'Valid height; no quorum';
      }
    }
    if (record.details?.consensus?.strategy === 'ergo-transaction-count-selection') {
      if (outcome.status === 'matching') {label = 'Eligible for count selection';}
      if (outcome.status === 'unresolved') {
        label = record.success ? 'Outside count tolerance' : 'Valid count; no quorum';
      }
    }
    if (neverDispatched && outcome.status !== 'cancelled') {
      label = 'Not dispatched';
    } else if (outcome.failureKind === 'dns') {
      label = 'DNS failure';
    } else if (outcome.failureKind === 'connection') {
      label = 'Connection failure';
    }
    return label;
  }
  protected diagnosticOutcome(state: VerificationDiagnostics['endpoints'][number]['state'] | undefined): string {
    const labels: Record<string, string> = {
      'never-dispatched': 'Not dispatched',
      'timed-out': 'Timeout',
      cancelled: 'Cancelled',
      completed: 'Completed',
    };
    return state ? labels[state] : 'Unavailable';
  }
  protected failureReason(record: VerificationRecord): string {
    if (this.requestOutcome(record) === 'Gateway overloaded') {
      return 'Upstream concurrency queue is full.';
    }
    const consensus = record.details?.consensus ?? this.diagnostics()?.consensus;
    if (consensus && consensus.validResponses < consensus.requiredQuorum) {
      const outcomes = record.details?.outcomes ?? [];
      const causes: string[] = [];
      if (outcomes.some((item) => item.failureKind === 'queue-full')) {
        causes.push('concurrency exhaustion');
      }
      if (outcomes.some((item) => item.status === 'timed-out')) {
        causes.push('timeouts');
      }
      if (outcomes.some((item) => ['unavailable', 'http-error', 'rate-limited', 'invalid'].includes(item.status))) {
        causes.push('provider errors or invalid responses');
      }
      const reason = consensus.rejectionReason?.toLowerCase().includes('insufficient')
        ? consensus.rejectionReason : 'Insufficient valid responses to reach quorum';
      return `${reason}.${causes.length ? ` Provider outcomes include ${causes.join(', ')}.` : ''}`;
    }
    if (consensus?.rejectionReason && consensus.rejectionReason !== 'Quorum cannot be reached' && consensus.rejectionReason !== 'No matching provider quorum') {
      return consensus.rejectionReason;
    }
    if ((record.details?.groups.length ?? 0) > 1 && (!consensus || consensus.agreement === 'exact')) {
      return 'Providers returned different responses; no group reached quorum.';
    }
    const outcomes = record.details?.outcomes ?? [];
    if (outcomes.some((item) => item.failureKind === 'queue-full')) {
      return 'Upstream concurrency queue was full for one or more providers.';
    }
    if (outcomes.some((item) => item.status === 'timed-out')) {
      return 'One or more providers timed out.';
    }
    if (outcomes.some((item) => ['unavailable', 'http-error', 'rate-limited', 'invalid'].includes(item.status))) {
      return 'One or more providers returned an error or invalid response.';
    }
    return consensus?.rejectionReason ?? 'The failure reason is unavailable in this historical record.';
  }
  protected baselineGroup(): number | null {
    const diagnostics = this.diagnostics();
    if (diagnostics && 'format' in diagnostics) {
      return 'baselineGroup' in diagnostics && typeof diagnostics.baselineGroup === 'number'
        ? diagnostics.baselineGroup : null;
    }
    if (diagnostics?.structuralDifferences) {return diagnostics.structuralDifferences.baselineGroup;}
    const groups = this.diagnostics()?.endpoints.flatMap((item) => item.group === undefined ? [] : [item.group]) ?? [];
    return groups.length ? Math.min(...groups) : null;
  }
  protected groupNames(record: VerificationRecord, group: number | null): string {
    if (group === null) {return 'Retained baseline response';}
    const ids = record.details?.groups[group - 1]?.endpointIds ??
      this.diagnostics()?.endpoints.filter((endpoint) => endpoint.group === group).map((endpoint) => endpoint.endpointId) ?? [];
    return ids.length ? ids.map((id) => this.endpointName(record, id)).join(', ') : `Group ${group}`;
  }
  protected comparedGroups(record: VerificationRecord): number[] {
    const baseline = this.baselineGroup();
    const ids = new Set<number>(this.differences()?.differences.map((item) => item.group) ?? []);
    for (const endpoint of this.diagnostics()?.endpoints ?? []) {
      if (endpoint.group !== undefined && endpoint.group !== baseline) {ids.add(endpoint.group);}
    }
    for (let index = 0; index < (record.details?.groups.length ?? 0); index++) {
      if (index + 1 !== baseline) {ids.add(index + 1);}
    }
    return [...ids].sort((a, b) => a - b);
  }
  protected groupTruncated(group: number): boolean {
    const diagnostics = this.diagnostics();
    if (diagnostics && 'groupTruncation' in diagnostics && diagnostics.groupTruncation &&
        typeof diagnostics.groupTruncation === 'object' && String(group) in diagnostics.groupTruncation) {
      return true;
    }
    return Boolean(diagnostics?.structuralDifferences?.groupTruncation?.[String(group)]);
  }
  protected groupDifferenceCount(group: number): number {
    return this.differences()?.differences.filter((difference) => difference.group === group).length ?? 0;
  }
  protected shortValue(value: string): string {
    return value.length > 120 ? `${value.slice(0, 120)}…` : value;
  }
  protected payloadsOmitted(): boolean {
    const diagnostics = this.diagnostics();
    return Boolean(diagnostics && (('payloadsOmitted' in diagnostics && diagnostics.payloadsOmitted) ||
      diagnostics.endpoints.some((endpoint) => endpoint.responseOmitted)));
  }
  protected multipleResponseGroups(record: VerificationRecord): boolean {
    const groups = this.diagnostics()?.endpoints.flatMap((item) => item.group === undefined ? [] : [item.group]) ?? [];
    return (record.details?.groups.length ?? 0) > 1 || new Set(groups).size > 1;
  }
  protected contactedCount(record: VerificationRecord): number | null {
    const outcomes = record.details?.outcomes;
    if (!outcomes?.length || (record.executionMode !== 'single-provider-forwarded' && outcomes.length < record.totalProviders)) {
      return null;
    }
    const diagnostics = this.diagnostics()?.endpoints;
    const contacted = outcomes.map((outcome) => {
      if (outcome.contacted !== undefined) {
        return outcome.contacted;
      }
      const state = diagnostics?.find((item) => item.endpointId === outcome.endpointId)?.state;
      return state ? state !== 'never-dispatched' : undefined;
    });
    return contacted.some((value) => value === undefined)
      ? null
      : contacted.filter(Boolean).length;
  }
  protected detailsProtocol(record: VerificationRecord): string {
    return record.details?.restRequest ? 'HTTP response status' : 'JSON-RPC error';
  }
  protected requestOutcome(record: VerificationRecord): string {
    if (record.executionMode === 'single-provider-forwarded') {
      return record.success
        ? 'Forwarded to one provider'
        : 'Forward failed (one provider)';
    }
    if (!record.success && record.details?.outcomes.length === record.totalProviders &&
        record.totalProviders > 0 &&
        record.details.outcomes.every((outcome) => outcome.failureKind === 'queue-full')) {
      return 'Gateway overloaded';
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
