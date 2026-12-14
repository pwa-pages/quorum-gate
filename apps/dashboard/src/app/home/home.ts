import { Component, DestroyRef, inject, signal } from '@angular/core';
import { FormControl, ReactiveFormsModule } from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  Router,
  RouterLink,
  RouterLinkActive,
  RouterOutlet,
} from '@angular/router';
import { LucideServer, LucideSettings2 } from '@lucide/angular';
import {
  EMPTY,
  catchError,
  defer,
  exhaustMap,
  map,
  of,
  retry,
  switchMap,
  takeWhile,
  tap,
  throwError,
  timer,
} from 'rxjs';
import { Session } from '../session';
import { GatewayApi } from '../gateway-api';
import { isTemporaryApiFailure } from '../page-state';

@Component({
  standalone: true,
  imports: [
    RouterOutlet,
    RouterLink,
    RouterLinkActive,
    ReactiveFormsModule,
    LucideServer,
    LucideSettings2,
  ],
  selector: 'app-home',
  templateUrl: './home.html',
})
export class Home {
  protected readonly session = inject(Session);
  protected readonly router = inject(Router);
  private readonly api = inject(GatewayApi);
  private readonly destroyRef = inject(DestroyRef);
  protected readonly developerMode = signal(false);
  protected readonly token = new FormControl(this.session.token(), {
    nonNullable: true,
  });

  constructor() {
    this.session.tokenChanges
      .pipe(
        switchMap((token) => {
          this.developerMode.set(false);
          if (
            !token ||
            typeof this.api.developerPlaygroundStatus !== 'function'
          ) {
            return EMPTY;
          }

          return timer(0, 8000).pipe(
            exhaustMap(() =>
              defer(() => this.api.developerPlaygroundStatus()).pipe(
                retry({
                  count: 2,
                  delay: (error, retryCount) =>
                    isTemporaryApiFailure(error)
                      ? timer(retryCount * 500)
                      : throwError(() => error),
                }),
                map(() => true),
                catchError((error: unknown) =>
                  isTemporaryApiFailure(error) ? of(null) : of(false),
                ),
              ),
            ),
            tap((enabled) => {
              if (enabled !== null) {
                this.developerMode.set(enabled);
              }
            }),
            takeWhile((enabled) => enabled === null, true),
          );
        }),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe();
  }

  protected connect(): void {
    this.session.connect(this.token.value);
  }
}
