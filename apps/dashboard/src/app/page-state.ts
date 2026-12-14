import { Directive, DestroyRef, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { ActivatedRoute, ParamMap } from '@angular/router';
import {
  EMPTY,
  Observable,
  Subject,
  combineLatest,
  defer,
  of,
  retry,
  throwError,
  timer,
} from 'rxjs';
import {
  catchError,
  exhaustMap,
  startWith,
  switchMap,
  tap,
} from 'rxjs/operators';
import { GatewayApi } from './gateway-api';
import { Session } from './session';

export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object') {
    const response = 'error' in error ? error.error : undefined;
    let detail: string | undefined;

    if (typeof response === 'string') {
      detail = response;
    } else if (
      response &&
      typeof response === 'object' &&
      'error' in response
    ) {
      detail = String(response.error);
    } else if (error instanceof Error) {
      detail = error.message;
    }

    const status =
      'status' in error && typeof error.status === 'number'
        ? error.status
        : undefined;
    const statusText =
      'statusText' in error && typeof error.statusText === 'string'
        ? error.statusText
        : undefined;

    if (status === 0) {
      return `Unable to reach the management API${detail ? `: ${detail}` : ''}`;
    }

    if (status !== undefined) {
      const description = detail || statusText || 'Request failed';
      return `Management API returned HTTP ${status}: ${description.slice(0, 240)}`;
    }
  }

  return error instanceof Error
    ? error.message
    : 'Request failed: unknown error';
}

export function isTemporaryApiFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object' || !('status' in error)) {
    return false;
  }
  const status = error.status;
  return (
    typeof status === 'number' &&
    (status === 0 || status === 429 || status >= 500)
  );
}

@Directive()
export abstract class PageState {
  protected readonly api = inject(GatewayApi);
  protected readonly route = inject(ActivatedRoute);
  protected readonly session = inject(Session);
  protected readonly destroyRef = inject(DestroyRef);
  private readonly refreshRequests = new Subject<void>();
  private context = 0;
  protected readonly error = signal('');
  protected readonly busy = signal(false);

  protected constructor() {
    this.destroyRef.onDestroy(() => this.context++);
  }

  protected currentContext(): number {
    return this.context;
  }

  protected isCurrent(context: number): boolean {
    return context === this.context;
  }

  protected load<T>(
    request: (params: ParamMap) => Observable<T>,
    receive: (value: T, params: ParamMap) => void,
    polling = false,
    reset: () => void = () => undefined,
  ): void {
    combineLatest([this.session.tokenChanges, this.route.paramMap])
      .pipe(
        switchMap(([token, params]) => {
          this.context++;
          return this.refreshRequests.pipe(
            startWith(undefined),
            switchMap(() => {
              this.error.set('');
              reset();
              if (!token) {
                this.busy.set(false);
                return EMPTY;
              }
              this.busy.set(true);
              return (polling ? timer(0, 8000) : of(0)).pipe(
                exhaustMap(() =>
                  defer(() => request(params)).pipe(
                    retry({
                      count: 2,
                      delay: (error, retryCount) =>
                        isTemporaryApiFailure(error)
                          ? timer(retryCount * 500)
                          : throwError(() => error),
                    }),
                    tap((value) => {
                      this.error.set('');
                      receive(value, params);
                      this.busy.set(false);
                    }),
                    catchError((error: unknown) => {
                      this.error.set(errorMessage(error));
                      this.busy.set(false);
                      return EMPTY;
                    }),
                  ),
                ),
              );
            }),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();
  }

  protected refresh(): void {
    this.refreshRequests.next();
  }
}
