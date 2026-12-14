import { errorMessage, isTemporaryApiFailure } from './page-state';

describe('management API errors', () => {
  it('includes the HTTP status and API error body', () => {
    expect(
      errorMessage({
        status: 503,
        statusText: 'Service Unavailable',
        error: { error: 'Gateway starting' },
      }),
    ).toBe('Management API returned HTTP 503: Gateway starting');
  });

  it('reports a network failure as an unreachable API', () => {
    expect(
      errorMessage({
        status: 0,
        statusText: 'Unknown Error',
        error: new ProgressEvent('error'),
      }),
    ).toBe('Unable to reach the management API');
  });

  it('retries only temporary backend and transport failures', () => {
    expect(isTemporaryApiFailure({ status: 0 })).toBe(true);
    expect(isTemporaryApiFailure({ status: 429 })).toBe(true);
    expect(isTemporaryApiFailure({ status: 503 })).toBe(true);
    expect(isTemporaryApiFailure({ status: 401 })).toBe(false);
    expect(isTemporaryApiFailure({ status: 404 })).toBe(false);
  });
});
