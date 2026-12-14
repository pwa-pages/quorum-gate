import { isDevMode } from '@angular/core';
import {
  HttpErrorResponse,
  HttpInterceptorFn,
  HttpResponse,
} from '@angular/common/http';
import { tap } from 'rxjs';

function failureMessage(error: unknown): string {
  if (error instanceof HttpErrorResponse) {
    if (typeof error.error === 'string') {
      return error.error.slice(0, 240);
    }

    if (
      typeof error.error === 'object' &&
      error.error !== null &&
      'error' in error.error
    ) {
      return String(error.error.error).slice(0, 240);
    }

    return error.message;
  }

  return error instanceof Error ? error.message : String(error);
}

export const apiTimingInterceptor: HttpInterceptorFn = (request, next) => {
  if (!isDevMode() || !request.url.startsWith('/api/')) {
    return next(request);
  }

  const startedAt = performance.now();
  const path = new URL(request.url, location.origin).pathname;

  return next(request).pipe(
    tap({
      next: (event) => {
        if (event instanceof HttpResponse) {
          console.info('[QuorumGate API]', {
            method: request.method,
            path,
            status: event.status,
            durationMs: Math.round(performance.now() - startedAt),
          });
        }
      },
      error: (error: unknown) => {
        console.warn('[QuorumGate API] request failed', {
          method: request.method,
          path,
          status: error instanceof HttpErrorResponse ? error.status : undefined,
          statusText:
            error instanceof HttpErrorResponse ? error.statusText : undefined,
          durationMs: Math.round(performance.now() - startedAt),
          message: failureMessage(error),
        });
      },
    }),
  );
};
