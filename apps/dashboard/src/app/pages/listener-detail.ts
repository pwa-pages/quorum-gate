import { DatePipe, DecimalPipe, UpperCasePipe } from '@angular/common';
import { Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import {
  catchError,
  firstValueFrom,
  map,
  of,
  startWith,
  switchMap,
} from 'rxjs';
import {
  LucideActivity,
  LucideArrowLeft,
  LucidePencil,
  LucidePlus,
  LucideTrash,
} from '@lucide/angular';
import type {
  EndpointTestResult,
  ListenerSummary,
  UpstreamEndpoint,
} from '@quorum-gate/shared-types';
import { PageState, errorMessage } from '../page-state';

@Component({
  standalone: true,
  selector: 'app-listener-detail',
  imports: [
    DatePipe,
    DecimalPipe,
    UpperCasePipe,
    RouterLink,
    LucideActivity,
    LucideArrowLeft,
    LucidePencil,
    LucidePlus,
    LucideTrash,
  ],
  templateUrl: './listener-detail.html',
})
export class ListenerDetail extends PageState {
  private readonly router = inject(Router);
  private readonly params = toSignal(this.route.paramMap);
  protected readonly listeners = signal<ListenerSummary[]>([]);
  protected readonly selectedListener = computed(() =>
    this.listeners().find(
      (item) => item.id === this.params()?.get('listenerId'),
    ),
  );
  protected readonly endpointResults = signal<
    Record<string, EndpointTestResult>
  >({});
  protected readonly selectedFailureReason = signal('');
  protected readonly endpointHealth = signal<
    Record<
      string,
      {
        lastSuccessAt: string | null;
        lastError: string | null;
        lastLatencyMs: number | null;
      }
    >
  >({});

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
                health: null,
                error: 'The requested listener was not found.',
              });
            }
            return this.api.health(id).pipe(
              map((health) => ({ listeners, health, error: '' })),
              catchError((error: unknown) =>
                of({ listeners, health: null, error: errorMessage(error) }),
              ),
              startWith({ listeners, health: null, error: '' }),
            );
          }),
        ),
      ({ listeners, health, error }) => {
        this.listeners.set(listeners);
        if (error) {this.error.set(error);}
        if (health)
          {this.endpointHealth.set(
            Object.fromEntries(
              health.map(({ endpointId, ...value }) => [endpointId, value]),
            ),
          );}
      },
      true,
      () => {
        this.listeners.set([]);
        this.endpointResults.set({});
        this.endpointHealth.set({});
      },
    );
  }
  protected showListenerList(): void {
    void this.router.navigate(['/']);
  }
  protected editListener(listener: ListenerSummary): void {
    void this.router.navigate(['/listeners', listener.id, 'edit']);
  }
  protected openEndpointEditor(
    listener: ListenerSummary,
    endpoint?: UpstreamEndpoint,
  ): void {
    void this.router.navigate(
      endpoint
        ? ['/listeners', listener.id, 'endpoints', endpoint.id, 'edit']
        : ['/listeners', listener.id, 'endpoints', 'new'],
    );
  }
  protected listenerUrl(listener: ListenerSummary): string {
    return `${location.origin}/${listener.blockchain === 'ergo' ? 'ergo' : 'rpc'}/${listener.slug}`;
  }
  protected enabledEndpointCount(listener: ListenerSummary): number {
    return listener.endpoints.filter((endpoint) => endpoint.enabled).length;
  }
  protected healthFailureReason(endpointId: string): string {
    const testError = this.endpointResults()[endpointId]?.error;
    const lastError = this.endpointHealth()[endpointId]?.lastError;
    return [
      testError ? `Test: ${testError}` : '',
      lastError && lastError !== testError ? `Last request: ${lastError}` : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  protected showFailureDetails(
    dialog: HTMLDialogElement,
    reason: string,
  ): void {
    this.selectedFailureReason.set(reason);
    if (!dialog.open) {dialog.showModal();}
  }
  protected async deleteEndpoint(endpoint: UpstreamEndpoint): Promise<void> {
    const listener = this.selectedListener();
    if (!listener || !confirm(`Delete endpoint “${endpoint.name}”?`)) {return;}
    const context = this.currentContext();
    try {
      await firstValueFrom(this.api.deleteEndpoint(listener.id, endpoint.id));
      if (this.isCurrent(context)) {this.refresh();}
    } catch (error) {
      if (this.isCurrent(context)) {this.error.set(errorMessage(error));}
    }
  }
  protected async testEndpoint(endpoint: UpstreamEndpoint): Promise<void> {
    const listener = this.selectedListener();
    if (!listener) {return;}
    const context = this.currentContext();
    try {
      const result = await firstValueFrom(
        this.api.testEndpoint(listener.id, endpoint.id),
      );
      if (this.isCurrent(context))
        {this.endpointResults.update((current) => ({
          ...current,
          [endpoint.id]: result,
        }));}
    } catch (error) {
      if (this.isCurrent(context)) {this.error.set(errorMessage(error));}
    }
  }
}
