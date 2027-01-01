import {
  fakeAsync,
  flushMicrotasks,
  TestBed,
  tick,
} from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { map, Observable, Subject, of, throwError } from 'rxjs';
import type { ListenerSummary } from '@quorum-gate/shared-types';
import { appRoutes } from '../app.routes';
import { GatewayApi } from '../gateway-api';

const listener = (id: string): ListenerSummary => ({
  id,
  name: `Listener ${id}`,
  slug: id,
  blockchain: 'bsc',
  enabled: false,
  quorum: 1,
  quorumValid: true,
  timeoutMs: 10000,
  providerAvailability: 1,
  successfulVerifications: 0,
  failedVerifications: 0,
  endpoints: [
    {
      id: 'node',
      name: 'Node',
      url: 'https://node.example',
      enabled: true,
      authenticationConfigured: true,
      authenticationType: 'bearer',
    },
  ],
});

describe('routed dashboard', () => {
  let api: {
    token: string;
    listeners: jest.Mock;
    listenerConfiguration: jest.Mock;
    blockchains: jest.Mock;
    health: jest.Mock;
    monitoring: jest.Mock;
    historyPage: jest.Mock;
    performance: jest.Mock;
    diagnostics: jest.Mock;
    archivedDiagnostics: jest.Mock;
    updateListener: jest.Mock;
    createListener: jest.Mock;
    updateEndpoint: jest.Mock;
    addEndpoint: jest.Mock;
    testEndpoint: jest.Mock;
    developerPlaygroundStatus?: jest.Mock;
  };
  let harness: RouterTestingHarness;

  beforeEach(() => {
    sessionStorage.clear();
    jest.spyOn(window, 'scrollTo').mockImplementation(() => undefined);
    jest.spyOn(window, 'scrollBy').mockImplementation(() => undefined);
    api = {
      token: '',
      listeners: jest.fn(() => of([listener('one'), listener('two')])),
      listenerConfiguration: jest.fn(() =>
        of({ revision: 'revision', configuration: { version: 2, listeners: [] } }),
      ),
      blockchains: jest.fn(() => of([{ id: 'bsc', name: 'BSC', methods: [] }])),
      health: jest.fn(() => of([])),
      monitoring: jest.fn(() =>
        of({
          history: [],
          statistics: {
            successfulVerifications: 3,
            failedVerifications: 1,
            disagreements: 0,
            timeouts: 0,
            averageLatencyMs: 10,
          },
        }),
      ),
      historyPage: jest.fn(() =>
        api.monitoring.mock.results[
          api.monitoring.mock.results.length - 1
        ].value.pipe(
          map((monitoring: { history: unknown[] }) => ({
            records: monitoring.history,
            nextCursor: null,
          })),
        ),
      ),
      performance: jest.fn(() =>
        throwError(() => ({
          status: 400,
          error: { error: 'Performance query exceeds the result limit' },
        })),
      ),
      diagnostics: jest.fn(() => of({ diagnostics: null })),
      archivedDiagnostics: jest.fn(() => of([])),
      updateListener: jest.fn(() => of(listener('one'))),
      createListener: jest.fn(() => of(listener('new'))),
      updateEndpoint: jest.fn(() => of([])),
      addEndpoint: jest.fn(() => of([])),
      testEndpoint: jest.fn(() => of({ endpointId: 'node', success: true })),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter(appRoutes),
        { provide: GatewayApi, useValue: api },
      ],
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function start(url: string): HTMLElement {
    void RouterTestingHarness.create().then((value) => {
      harness = value;
    });
    flushMicrotasks();
    navigate(url);
    return harness.routeNativeElement as HTMLElement;
  }
  function navigate(url: string): void {
    void harness.navigateByUrl(url);
    flushMicrotasks();
    tick(0);
    harness.detectChanges();
    flushMicrotasks();
    harness.detectChanges();
  }

  it('displays and copies protocol-specific listener URLs', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([
      { ...listener('ergo'), blockchain: 'ergo' },
      listener('bsc'),
    ]));
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      const element = start('/');
      expect(element.textContent).toContain('/rest/ergo');
      expect(element.textContent).toContain('/rpc/bsc');
      click(element, 'Copy REST URL');
      click(element, 'Copy RPC URL');
      expect(writeText).toHaveBeenCalledWith(`${location.origin}/rest/ergo`);
      expect(writeText).toHaveBeenCalledWith(`${location.origin}/rpc/bsc`);
      navigate('/listeners/ergo');
      expect(harness.routeNativeElement?.textContent).toContain(`${location.origin}/rest/ergo`);
      navigate('/listeners/bsc');
      expect(harness.routeNativeElement?.textContent).toContain(`${location.origin}/rpc/bsc`);
      harness.fixture.destroy();
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, 'clipboard', descriptor);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
  }));

  it('pages history once, preserves older results during refresh, and resets filters', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const record = (id: number) => ({
      id,
      listenerId: 'one',
      timestamp: '2026-01-01T00:00:00.000Z',
      success: false,
      outcome: 'failed',
      method: 'eth_call',
      agreeingProviders: 0,
      totalProviders: 1,
      durationMs: 1,
      timedOutProviders: 0,
      disagreements: 0,
      details: null,
    });
    const older = new Subject<{
      records: ReturnType<typeof record>[];
      nextCursor: number | null;
    }>();
    let latest = 300;
    api.historyPage.mockImplementation((_id, filter, before) => {
      if (before) {
        return older;
      }
      return of({
        records: [record(filter.outcome === 'success' ? 100 : latest)],
        nextCursor: filter.outcome ? null : 300,
      });
    });
    const element = start('/listeners/one/history');
    const region = element.querySelector<HTMLElement>(
      '.history-table',
    ) as HTMLElement;
    const rect = {
      x: 0,
      y: -700,
      top: -700,
      bottom: window.innerHeight + 100,
      left: 0,
      right: 100,
      width: 100,
      height: 1500,
      toJSON: () => ({}),
    };
    jest.spyOn(region, 'getBoundingClientRect').mockReturnValue(rect);
    jest.replaceProperty(window, 'scrollY', 700);
    window.dispatchEvent(new Event('scroll'));
    window.dispatchEvent(new Event('scroll'));
    expect(
      api.historyPage.mock.calls.filter((call) => call[2] === 300),
    ).toHaveLength(1);
    older.next({ records: [record(200)], nextCursor: null });
    older.complete();
    harness.detectChanges();
    latest = 301;
    tick(8000);
    harness.detectChanges();
    expect(element.textContent).toContain('New records are available');
    expect(region.querySelector('[data-record-id="300"]')).not.toBeNull();
    expect(region.querySelector('[data-record-id="200"]')).not.toBeNull();
    expect(window.scrollY).toBe(700);
    expect(window.scrollTo).not.toHaveBeenCalled();
    click(element, 'View details');
    click(element, 'Back to history');
    expect(window.scrollTo).toHaveBeenCalledWith(0, 700);
    const select = element.querySelector<HTMLSelectElement>(
      '#outcome-filter',
    ) as HTMLSelectElement;
    select.value = 'success';
    select.dispatchEvent(new Event('change'));
    harness.detectChanges();
    expect(api.historyPage).toHaveBeenLastCalledWith(
      'one',
      { outcome: 'success' },
      undefined,
    );
    expect(element.querySelector('[data-record-id="100"]')).not.toBeNull();
    expect(element.textContent).not.toContain('New records are available');
    harness.fixture.destroy();
  }));

  it('bounds the rendered history window and stops at the last page', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.historyPage.mockImplementation((_id, _filter, before?: number) => {
      const top = before === undefined ? 600 : before - 1;
      const records = Array.from({ length: 100 }, (_, index) => ({
        id: top - index,
        listenerId: 'one',
        timestamp: '2026-01-01T00:00:00.000Z',
        success: true,
        agreeingProviders: 1,
        totalProviders: 1,
        durationMs: 1,
        timedOutProviders: 0,
        disagreements: 0,
        details: null,
      }));
      return of({ records, nextCursor: top > 100 ? top - 99 : null });
    });
    const element = start('/listeners/one/history');
    for (let page = 1; page < 5; page++) {
      click(element, 'Load older records');
    }
    const anchor = element.querySelector<HTMLElement>('[data-record-id="500"]');
    expect(anchor).not.toBeNull();
    const anchorRect = {
      x: 0,
      y: 100,
      top: 100,
      bottom: 120,
      left: 0,
      right: 100,
      width: 100,
      height: 20,
      toJSON: () => ({}),
    };
    if (anchor) {
      jest
        .spyOn(anchor, 'getBoundingClientRect')
        .mockReturnValueOnce(anchorRect)
        .mockReturnValue({ ...anchorRect, top: 30 });
    }
    click(element, 'Load older records');
    expect(window.scrollBy).toHaveBeenCalledWith(0, -70);
    expect(element.querySelectorAll('[data-record-id]')).toHaveLength(500);
    expect(element.querySelector('[data-record-id="600"]')).toBeNull();
    expect(element.querySelector('[data-record-id="1"]')).not.toBeNull();
    expect(api.historyPage).toHaveBeenCalledTimes(6);
    expect(element.textContent).not.toContain('Load older records');
    click(element, 'Return to latest');
    expect(element.querySelectorAll('[data-record-id]')).toHaveLength(100);
    expect(element.querySelector('[data-record-id="600"]')).not.toBeNull();
    harness.fixture.destroy();
  }));
  function click(element: HTMLElement, text: string): void {
    const button = Array.from(element.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === text,
    );
    expect(button).toBeDefined();
    button?.click();
    flushMicrotasks();
    tick(0);
    harness.detectChanges();
  }
  function setInput(element: HTMLElement, name: string, value: string): void {
    const input = element.querySelector<HTMLInputElement>(
      `input[name="${name}"]`,
    );
    expect(input).not.toBeNull();
    if (input) {
      input.value = value;
      input.dispatchEvent(new Event('input'));
    }
    harness.detectChanges();
  }
  function setSelect(element: HTMLElement, name: string, value: string): void {
    const select = element.querySelector<HTMLSelectElement>(
      `select[name="${name}"]`,
    );
    expect(select).not.toBeNull();
    if (select) {
      select.value = value;
      select.dispatchEvent(new Event('change'));
    }
    harness.detectChanges();
  }

  it('requests persistent performance with the selected resolution and range', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/listeners/one/performance');
    expect(api.performance).toHaveBeenLastCalledWith(
      'one',
      1000,
      undefined,
      undefined,
    );
    expect(element.textContent).toContain(
      'Performance query exceeds the result limit',
    );

    const resolution = element.querySelector<HTMLSelectElement>(
      '#performance-granularity',
    );
    expect(resolution).not.toBeNull();
    if (!resolution) {
      throw new Error('Missing performance resolution selector');
    }
    resolution.value = 'hourly';
    resolution.dispatchEvent(new Event('change'));
    tick(0);
    harness.detectChanges();
    expect(api.performance).toHaveBeenLastCalledWith(
      'one',
      1000,
      'hourly',
      undefined,
    );

    const range = element.querySelector<HTMLSelectElement>(
      '#performance-window',
    );
    expect(range).not.toBeNull();
    if (!range) {
      throw new Error('Missing performance range selector');
    }
    range.value = '7';
    range.dispatchEvent(new Event('change'));
    tick(0);
    expect(api.performance).toHaveBeenLastCalledWith(
      'one',
      1000,
      'hourly',
      expect.any(Number),
    );
    navigate('/');
  }));

  it('uses the tab session only after connecting and restores it on startup', fakeAsync(() => {
    const element = start('/');
    expect(element.textContent).toContain('Management API connection');
    expect(element.querySelector('.connect-panel')?.textContent).toContain(
      'field in the sidebar (at the bottom on desktop), then select',
    );
    expect(api.listeners).not.toHaveBeenCalled();
    const token = element.querySelector<HTMLInputElement>('#api-token');
    expect(token).not.toBeNull();
    if (token) {
      token.value = 'test-token';
      token.dispatchEvent(new Event('input'));
    }
    click(element, 'Connect');
    expect(api.token).toBe('test-token');
    expect(sessionStorage.getItem('quorumgate-api-token')).toBe('test-token');
    expect(element.querySelector('.listener-table')).not.toBeNull();
    harness.fixture.destroy();
  }));

  it('recovers the developer capability after temporary backend failures', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    let attempts = 0;
    api.developerPlaygroundStatus = jest.fn(() => {
      attempts++;
      return attempts === 1
        ? throwError(() => ({
            status: 0,
            statusText: 'Unknown Error',
            message: 'Network error',
          }))
        : of({
            developerMode: true,
            referenceHeightOffset: 300,
            maxResponseBytes: 1024,
            maxConcurrency: 4,
          });
    });

    const element = start('/');
    expect(api.developerPlaygroundStatus).toHaveBeenCalledTimes(1);
    tick(500);
    harness.detectChanges();

    expect(api.developerPlaygroundStatus).toHaveBeenCalledTimes(2);
    expect(element.textContent).toContain('Playground runs');
    harness.fixture.destroy();
  }));

  it('does not present a failed listener request as an empty configuration', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockImplementation(() =>
      throwError(() => ({
        status: 503,
        statusText: 'Service Unavailable',
        error: { error: 'Gateway starting' },
      })),
    );

    const element = start('/');
    tick(1500);
    harness.detectChanges();

    expect(element.textContent).toContain(
      'Management API returned HTTP 503: Gateway starting',
    );
    expect(element.textContent).toContain('Listener list unavailable');
    expect(element.textContent).not.toContain('No RPC listeners configured');
    harness.fixture.destroy();
  }));

  it('provides persistent navigation for listeners', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/');
    const navigation = element.querySelector<HTMLElement>(
      '[aria-label="Main navigation"]',
    );
    expect(navigation).not.toBeNull();
    const links = navigation?.querySelectorAll<HTMLAnchorElement>('a');
    expect(links?.[0].textContent).toContain('RPC listeners');
    expect(links?.[0].getAttribute('aria-current')).toBe('page');
    expect(links).toHaveLength(2);
    expect(links?.[1].textContent).toContain('Config');
    navigate('/listeners/one');
    expect(links?.[0].classList.contains('section-active')).toBe(true);
    navigate('/config');
    expect(links?.[1].getAttribute('aria-current')).toBe('page');
    expect(element.querySelector('#listener-config')).not.toBeNull();
    harness.fixture.destroy();
  }));

  it('routes management, history and listener editing without refetching definitions', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/');
    expect(api.token).toBe('test-token');
    click(element, 'Manage');
    expect(TestBed.inject(Router).url).toBe('/listeners/one');
    expect(element.querySelector('.endpoint-table')).not.toBeNull();
    expect(api.health).toHaveBeenCalledWith('one');
    navigate('/listeners/two/history');
    expect(element.querySelector('.monitoring')?.textContent).toContain(
      'Listener two',
    );
    expect(api.monitoring).toHaveBeenCalledWith('two');
    navigate('/listeners/one/edit');
    setInput(element, 'name', 'Updated');
    const diagnosticsToggle = element.querySelector<HTMLInputElement>(
      'input[name="diagnosticResponses"]',
    );
    expect(diagnosticsToggle).not.toBeNull();
    diagnosticsToggle?.click();
    harness.detectChanges();
    click(element, 'Save listener');
    expect(api.updateListener).toHaveBeenCalledWith(
      'one',
      expect.objectContaining({
        name: 'Updated',
        diagnosticResponses: true,
        endpoints: expect.arrayContaining([
          expect.objectContaining({ id: 'node' }),
        ]),
      }),
    );
    navigate('/listeners/new');
    expect(api.blockchains).toHaveBeenCalledTimes(1);
    expect(element.querySelector('.listener-editor')).not.toBeNull();
    harness.fixture.destroy();
  }));

  it('shows endpoint columns and health failure reasons without expanding rows', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const item = listener('one');
    item.endpoints.push(
      {
        id: 'basic',
        name: 'Basic node',
        url: 'https://basic.example',
        enabled: true,
        authenticationType: 'basic',
        authenticationConfigured: true,
      },
      {
        id: 'none',
        name: 'Public node',
        url: 'https://public.example',
        enabled: false,
      },
      {
        id: 'unknown',
        name: 'Unknown node',
        url: 'https://unknown.example',
        enabled: false,
        authenticationConfigured: true,
      },
    );
    api.listeners.mockReturnValue(of([item]));
    api.health.mockReturnValue(
      of([
        {
          endpointId: 'node',
          lastSuccessAt: null,
          lastError: 'Request failed',
          lastLatencyMs: null,
        },
        {
          endpointId: 'basic',
          lastSuccessAt: '2026-01-01T00:00:00Z',
          lastError: null,
          lastLatencyMs: 42,
        },
      ]),
    );
    api.testEndpoint.mockReturnValue(
      of({ endpointId: 'node', success: false, error: 'Test failed' }),
    );
    const element = start('/listeners/one');
    const headers = Array.from(
      element.querySelectorAll('.endpoint-table th'),
      (th) => th.textContent?.trim(),
    );
    expect(headers).toEqual([
      'Endpoint',
      'URL',
      'Auth type',
      'Administrative status',
      'Provider health',
      'Actions',
    ]);
    const rows = element.querySelectorAll<HTMLTableRowElement>(
      '.endpoint-table tbody tr',
    );
    expect(
      Array.from(rows[0].cells, (cell) => cell.textContent?.trim()).slice(0, 3),
    ).toEqual(['Node', 'https://node.example', 'Bearer']);
    expect(rows[1].cells[2].textContent?.trim()).toBe('Basic');
    expect(rows[2].cells[2].textContent?.trim()).toBe('None');
    expect(rows[3].cells[2].textContent?.trim()).toBe('Configured');
    expect(rows[1].cells[4].textContent).toContain('42 ms');
    expect(rows[2].cells[4].textContent).toContain('Not tested');
    expect(rows[0].querySelector('.health-reason')?.getAttribute('title')).toBe(
      'Last request: Request failed',
    );
    click(rows[0], 'Test');
    const reason = rows[0].querySelector('.health-reason');
    expect(reason?.getAttribute('title')).toBe(
      'Test: Test failed\nLast request: Request failed',
    );
    expect(reason?.getAttribute('aria-label')).toContain('Test: Test failed');
    const dialog = element.querySelector<HTMLDialogElement>('.failure-dialog');
    expect(dialog).not.toBeNull();
    if (!dialog) {
      throw new Error('Failure details dialog missing');
    }
    dialog.showModal = jest.fn(() => dialog.setAttribute('open', ''));
    dialog.close = jest.fn(() => dialog.removeAttribute('open'));
    click(rows[0], 'Failure details');
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain(
      'Test: Test failed\nLast request: Request failed',
    );
    click(dialog, 'Close');
    expect(dialog.open).toBe(false);
    click(rows[0], 'Failure details');
    expect(dialog.open).toBe(true);
    harness.fixture.destroy();
  }));

  it('keeps existing endpoint credentials and reports missing endpoints and save errors', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/listeners/one/endpoints/node/edit');
    expect(
      element.querySelector<HTMLSelectElement>('[name="endpointAuthType"]')
        ?.value,
    ).toBe('bearer');
    api.updateEndpoint.mockReturnValueOnce(
      throwError(() => new Error('Rejected')),
    );
    click(element, 'Save endpoint');
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Rejected',
    );
    click(element, 'Save endpoint');
    expect(api.updateEndpoint).toHaveBeenCalledWith(
      'one',
      'node',
      expect.not.objectContaining({ authentication: expect.anything() }),
    );
    expect(TestBed.inject(Router).url).toBe('/listeners/one');
    navigate('/listeners/one/endpoints/missing/edit');
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'endpoint was not found',
    );
    expect(element.querySelector('.endpoint-form')).toBeNull();
    harness.fixture.destroy();
  }));

  it('validates replacement basic credentials and explicitly clears existing authentication', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/listeners/one/endpoints/node/edit');
    setSelect(element, 'endpointAuthType', 'basic');
    setInput(element, 'endpointUsername', 'user');
    click(element, 'Save endpoint');
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'username and password',
    );
    expect(api.updateEndpoint).not.toHaveBeenCalled();
    setInput(element, 'endpointPassword', 'password');
    click(element, 'Save endpoint');
    expect(api.updateEndpoint).toHaveBeenCalledWith(
      'one',
      'node',
      expect.objectContaining({
        authentication: {
          type: 'basic',
          username: 'user',
          password: 'password',
        },
      }),
    );
    navigate('/listeners/one/endpoints/node/edit');
    setSelect(element, 'endpointAuthType', 'none');
    click(element, 'Save endpoint');
    expect(api.updateEndpoint).toHaveBeenLastCalledWith(
      'one',
      'node',
      expect.objectContaining({ clearAuthentication: true }),
    );
    harness.fixture.destroy();
  }));

  it('does not overlap polls and cancels stale requests on navigation', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const requests: Subject<ListenerSummary[]>[] = [];
    api.listeners.mockImplementation(() => {
      const request = new Subject<ListenerSummary[]>();
      requests.push(request);
      return request as Observable<ListenerSummary[]>;
    });
    const element = start('/');
    expect(requests).toHaveLength(1);
    tick(24000);
    expect(requests).toHaveLength(1);
    navigate('/listeners/two/history');
    expect(requests).toHaveLength(2);
    requests[0].next([listener('one')]);
    requests[0].complete();
    requests[1].next([listener('two')]);
    requests[1].complete();
    harness.detectChanges();
    expect(element.textContent).toContain('Listener two');
    expect(element.textContent).not.toContain('Listener one');
    expect(api.monitoring).toHaveBeenCalledWith('two');
    harness.fixture.destroy();
  }));

  it('cancels a pending history request when the listener route changes', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const first = new Subject<{ history: []; statistics: null }>();
    api.monitoring.mockImplementation((id: string) =>
      id === 'one'
        ? first
        : of({
            history: [],
            statistics: {
              successfulVerifications: 7,
              failedVerifications: 0,
              disagreements: 0,
              timeouts: 0,
              averageLatencyMs: null,
            },
          }),
    );
    const element = start('/listeners/one/history');
    navigate('/listeners/two/history');
    first.next({ history: [], statistics: null });
    first.complete();
    harness.detectChanges();
    expect(element.querySelector('.monitoring')?.textContent).toContain(
      'Listener two',
    );
    expect(element.querySelector('.monitoring')?.textContent).toContain('7');
    expect(
      element.querySelector('.section-heading')?.textContent,
    ).not.toContain('Listener one');
    harness.fixture.destroy();
  }));

  it('flags invalid active quorums and displays response groups and outcomes', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(
      of([{ ...listener('one'), enabled: true, quorumValid: false }]),
    );
    api.monitoring.mockReturnValue(
      of({
        history: [
          {
            id: 1,
            listenerId: 'one',
            timestamp: '2026-01-01T00:00:00Z',
            success: false,
            agreeingProviders: 2,
            totalProviders: 5,
            durationMs: 10,
            timedOutProviders: 1,
            disagreements: 0,
            details: {
              groups: [{ endpointIds: ['a', 'b'], count: 2 }],
              outcomes: [
                { endpointId: 'a', status: 'unresolved' },
                { endpointId: 'c', status: 'invalid' },
                { endpointId: 'd', status: 'timed-out' },
                { endpointId: 'e', status: 'unavailable' },
              ],
            },
          },
        ],
        statistics: {
          successfulVerifications: 0,
          failedVerifications: 1,
          disagreements: 0,
          timeouts: 1,
          averageLatencyMs: 10,
        },
      }),
    );
    const element = start('/');
    expect(element.querySelector('.listener-table')?.textContent).toContain(
      'Invalid quorum',
    );
    navigate('/listeners/one');
    expect(element.querySelector('.quorum-warning')?.textContent).toContain(
      'strict majority',
    );
    navigate('/listeners/one/history');
    click(element, 'View details');
    for (const text of [
      'Group 1',
      'Valid response; no quorum',
      'Invalid response',
      'Timeout',
      'Transport failure',
    ]) {
      expect(element.querySelector('.monitoring')?.textContent).toContain(text);
    }
    harness.fixture.destroy();
  }));

  it('shows gateway overload and separates the REST response from consensus', fakeAsync(() => {
      sessionStorage.setItem('quorumgate-api-token', 'test-token');
      api.listeners.mockReturnValue(of([listener('one')]));
      api.monitoring.mockReturnValue(of({
        history: [{
          id: 9, listenerId: 'one', timestamp: '2026-01-01T00:00:00Z',
          success: false, outcome: 'failed', errorCode: 502, method: 'getBoxesByTokenIdUnspent',
          agreeingProviders: 0, totalProviders: 3, durationMs: 1,
          timedOutProviders: 0, disagreements: 0,
          details: {
            restRequest: { method: 'GET', incomingPath: '/rest/[redacted]' },
            consensus: {
              strategy: 'rest-structural-quorum', agreement: 'exact',
              requiredQuorum: 2, validResponses: 0, decision: 'rejected',
              rejectionReason: 'Insufficient valid responses',
            },
            groups: [],
            outcomes: ['a', 'b', 'c'].map((endpointId) => ({
              endpointId, endpointName: endpointId, status: 'not-dispatched',
              contacted: false, failureKind: 'queue-full', error: 'Upstream concurrency queue is full',
            })),
          },
        }],
        statistics: null,
      }));
      api.diagnostics.mockReturnValue(of({ diagnostics: null, status: 'disabled' }));
      const element = start('/listeners/one/history');
      expect(element.textContent).toContain('Gateway overloaded');
      click(element, 'View details');
      for (const text of [
        'Gateway overloaded', 'Configured providers: 3', 'Providers contacted: 0',
        'Required quorum: 2', 'Valid responses: 0',
        'Not dispatched', 'Upstream concurrency queue is full', 'HTTP response status: 502',
      ]) {
        expect(element.textContent).toContain(text);
      }
      expect(element.textContent).not.toContain('JSON-RPC error: 502');
      expect(element.textContent).not.toContain('Transport failure');
      harness.fixture.destroy();
  }));
  it('hides redacted REST URLs while retaining operation details', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(of({
      history: [{
        id: 8, listenerId: 'one', timestamp: '2026-01-01T00:00:00Z',
        success: false, outcome: 'failed', method: 'getHeaderIds', agreeingProviders: 0, totalProviders: 1,
        durationMs: 10, timedOutProviders: 0, disagreements: 0,
        details: {
          restRequest: {
            method: 'GET', incomingPath: '/rest/[redacted]/blocks?offset=2&limit=1',
          },
          consensus: {
            strategy: 'rest-structural-quorum', agreement: 'exact',
            requiredQuorum: 1, validResponses: 0, decision: 'rejected',
          },
          groups: [], outcomes: [{
            endpointId: 'node', status: 'invalid',
            upstreamUrls: ['https://[redacted]/[redacted]/blocks?limit=1&offset=2'],
          }],
        },
      }],
      statistics: null,
    }));
    api.diagnostics.mockReturnValue(of({ diagnostics: null, status: 'disabled' }));
    const element = start('/listeners/one/history');
    click(element, 'View details');
    expect(element.textContent).toContain('HTTP method: GET');
    expect(element.textContent).not.toContain('[redacted]');
    expect(element.textContent).toContain('Operation: getHeaderIds');
    expect(element.textContent).toContain('Execution strategy: rest-structural-quorum');
    harness.fixture.destroy();
  }));

  it('distinguishes height support from identical response groups', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(
      of({
        history: [
          {
            id: 9,
            listenerId: 'one',
            timestamp: '2026-01-01T00:00:00Z',
            success: true,
            agreeingProviders: 4,
            totalProviders: 5,
            durationMs: 10,
            timedOutProviders: 0,
            disagreements: 0,
            details: {
              groups: [{ endpointIds: ['a', 'b'], count: 2 }],
              outcomes: [],
              consensus: {
                strategy: 'bsc-block-height',
                agreement: 'support',
                requiredQuorum: 3,
                validResponses: 5,
                decision: 'accepted',
                selectedEndpoint: 'a',
                diagnostics: { selectedHeight: '0x10', supportingEndpoints: 4 },
              },
            },
          },
        ],
        statistics: null,
      }),
    );
    const element = start('/listeners/one/history');
    expect(element.textContent).toContain(
      '4 / 5 providers support the selected height',
    );
    click(element, 'View details');
    expect(element.textContent).toContain(
      '4 support the selected height',
    );
    expect(element.textContent).toContain('Height support does not imply identical responses');
    expect(element.textContent).toContain('"selectedHeight": "0x10"');
    harness.fixture.destroy();
  }));

  it('shows provider names and reveals the agreed JSON only on request', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    const record = {
      id: 1,
      listenerId: 'one',
      timestamp: '2026-01-01T00:00:00Z',
      success: true,
      agreeingProviders: 2,
      totalProviders: 3,
      durationMs: 10,
      timedOutProviders: 0,
      disagreements: 1,
      details: {
        groups: [{ endpointIds: ['node', 'removed'], count: 2 }],
        outcomes: [
          {
            endpointId: 'node',
            endpointName: 'Original Node',
            status: 'matching',
          },
          { endpointId: 'removed', status: 'matching' },
          { endpointId: 'missing', status: 'disagreeing' },
        ],
        agreedResponse: '{"result":{"value":"0x1","number":1e3},"id":11}',
      },
    };
    api.monitoring.mockReturnValue(
      of({
        history: [
          record,
          {
            ...record,
            id: 2,
            details: {
              groups: [],
              outcomes: [{ endpointId: 'node', status: 'matching' }],
            },
          },
          { ...record, id: 3, details: null },
        ],
        statistics: null,
      }),
    );
    const element = start('/listeners/one/history');
    const rows = element.querySelectorAll<HTMLTableRowElement>('tbody tr');
    expect(rows[0].textContent).not.toContain('Original Node');
    click(rows[0], 'View details');
    const providers = element.querySelectorAll('.provider-table tbody tr');
    expect(providers[0].textContent).toContain('Original Node');
    expect(providers[1].textContent).toContain('Group 1');
    expect(providers[2].textContent).toContain('Different response group');
    const response = element.querySelectorAll<HTMLDetailsElement>('.response-diagnostics > details')[1];
    expect(response.open).toBe(false);
    response.querySelector('summary')?.click();
    expect(response.open).toBe(true);
    expect(response.querySelector('pre')?.textContent).toContain(
      '  "result": {',
    );
    expect(response.querySelector('pre')?.textContent).toContain(
      '"number": 1e3',
    );
    tick(8000);
    harness.detectChanges();
    expect(response.open).toBe(true);
    click(element, 'Back to history');
    click(
      element.querySelectorAll<HTMLTableRowElement>('tbody tr')[1],
      'View details',
    );
    expect(element.querySelector('.provider-table')?.textContent).toContain('Node');
    expect(element.querySelector('.provider-table')?.textContent).toContain('Matches selected group');
    expect(element.textContent).toContain('Response payload unavailable');
    click(element, 'Back to history');
    click(
      element.querySelectorAll<HTMLTableRowElement>('tbody tr')[2],
      'View details',
    );
    expect(element.textContent).toContain('Provider outcomes unavailable');
    harness.fixture.destroy();
  }));

  it('loads failure diagnostics only on demand and displays group differences', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(
      of({
        history: [
          {
            id: 8,
            listenerId: 'one',
            timestamp: '2026-01-01T00:00:00Z',
            success: false,
            agreeingProviders: 1,
            totalProviders: 2,
            durationMs: 10,
            timedOutProviders: 0,
            disagreements: 0,
            details: {
              groups: [
                { endpointIds: ['a'], count: 1 },
                { endpointIds: ['b'], count: 1 },
              ],
              outcomes: [
                {
                  endpointId: 'a',
                  endpointName: 'First node',
                  status: 'unresolved',
                },
                {
                  endpointId: 'b',
                  endpointName: 'Second node',
                  status: 'unresolved',
                },
              ],
            },
          },
        ],
        statistics: null,
      }),
    );
    api.diagnostics.mockReturnValue(
      of({
        diagnostics: {
          incomingRequest: '{"id":9223372036854775807}',
          outgoingResponse: '{"error":"disagreement"}',
          endpoints: [
            {
              endpointId: 'a',
              state: 'completed',
              group: 1,
              httpStatus: 200,
              latencyMs: 5,
              original: '{"result":1}',
              normalized: '{"result":1}',
            },
            {
              endpointId: 'b',
              state: 'completed',
              group: 2,
              httpStatus: 200,
              latencyMs: 6,
              original: '{"result":2}',
              normalized: '{"result":2}',
            },
          ],
        },
      }),
    );
    const element = start('/listeners/one/history');
    expect(api.diagnostics).not.toHaveBeenCalled();
    expect(element.textContent).not.toContain('result');
    click(element, 'View details');
    expect(api.diagnostics).toHaveBeenCalledWith('one', 8);
    const differences = element.querySelector('.difference-table');
    expect(differences?.textContent).toContain('$["result"]');
    expect(element.querySelector('[aria-label="Response differences"]')?.textContent).toContain('Compared provider: Second node');
    expect(differences?.textContent).toContain('1');
    expect(differences?.textContent).toContain('2');
    const providers = element.querySelectorAll('.provider-table tbody tr');
    expect(providers[0].textContent).toContain('First node');
    expect(providers[0].textContent).toContain('200');
    expect(providers[0].textContent).toContain('5 ms');
    expect(providers[1].textContent).toContain('Group 2');
    const disclosures = element.querySelectorAll<HTMLDetailsElement>('.response-diagnostics > details');
    expect(Array.from(disclosures).every((item) => !item.open)).toBe(true);
    expect(disclosures[0].textContent).toContain('Request details and payload');
    expect(disclosures[0].textContent).toContain('9223372036854775807');
    expect(disclosures[0].querySelector('.key')?.textContent).toBe('"id"');
    expect(disclosures[0].querySelector('.number')?.textContent).toBe('9223372036854775807');
    expect(disclosures[1].textContent).toContain('Response sent to client');
    expect(disclosures[1].textContent).toContain('disagreement');
    expect(disclosures[2].textContent).toContain('First node');
    const box = disclosures[disclosures.length - 1];
    expect(box?.open).toBe(false);
    expect(box?.querySelector('summary')?.textContent).toContain(
      'Complete diagnostics JSON',
    );
    expect(
      element.querySelectorAll('.response-diagnostics > details'),
    ).toHaveLength(4);
    const json = JSON.parse(box?.querySelector('pre')?.textContent ?? '');
    expect(json.endpoints).toHaveLength(2);
    expect(json.endpoints[0]).toMatchObject({
      endpointId: 'a',
      state: 'completed',
      group: 1,
      httpStatus: 200,
      latencyMs: 5,
      original: '{"result":1}',
      normalized: '{"result":1}',
    });
    box?.querySelector('summary')?.click();
    expect(box?.open).toBe(true);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    try {
      click(element, 'Copy JSON');
      expect(writeText).toHaveBeenCalledWith(
        box?.querySelector('pre')?.textContent,
      );
    } finally {
      if (descriptor) {
        Object.defineProperty(navigator, 'clipboard', descriptor);
      } else {
        Reflect.deleteProperty(navigator, 'clipboard');
      }
    }
    harness.fixture.destroy();
  }));

  it('shows compact differences, truncation and actual provider errors without inventing a baseline group', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(of({
      history: [{
        id: 11, listenerId: 'one', timestamp: '2026-01-01T00:00:00Z',
        success: false, outcome: 'rejected', method: 'eth_blockNumber',
        agreeingProviders: 1, totalProviders: 3, durationMs: 42,
        timedOutProviders: 1, disagreements: 1,
        details: {
          groups: [{ endpointIds: ['a'], count: 1 }, { endpointIds: ['b'], count: 1 }],
          consensus: { strategy: 'exact', agreement: 'exact', requiredQuorum: 3, validResponses: 2, decision: 'rejected', rejectionReason: 'Insufficient valid responses' },
          outcomes: [
            { endpointId: 'a', endpointName: 'Alpha', status: 'unresolved' },
            { endpointId: 'b', endpointName: 'Beta', status: 'disagreeing' },
            { endpointId: 'c', endpointName: 'Gamma', status: 'timed-out', error: 'Deadline exceeded' },
          ],
        },
      }],
      statistics: null,
    }));
    api.diagnostics.mockReturnValue(of({ diagnostics: {
      format: 'quorumgate-compact-v1',
      payloadsOmitted: true,
      truncated: true,
      endpoints: [
        { endpointId: 'a', state: 'completed', group: 1, latencyMs: 10, httpStatus: 200 },
        { endpointId: 'b', state: 'completed', group: 2, latencyMs: 12, httpStatus: 200 },
        { endpointId: 'c', state: 'timed-out', latencyMs: 42, error: 'Deadline exceeded' },
      ],
      differences: [{ group: 2, path: '$["result"]', baseline: '"0x1"', value: '"0x2"' }],
    } }));
    const element = start('/listeners/one/history');
    click(element, 'View details');
    expect(element.querySelector('.failure-summary')?.textContent).toContain('Insufficient valid responses');
    expect(element.querySelector('.failure-summary')?.textContent).toContain('timeouts');
    expect(element.querySelector('.difference-table')?.textContent).toContain('Baseline value');
    expect(element.querySelector('.difference-table')?.textContent).toContain('"0x2"');
    expect(element.querySelector('[aria-label="Response differences"]')?.textContent).toContain('truncated');
    const rows = element.querySelectorAll('.provider-table tbody tr');
    expect(rows).toHaveLength(3);
    expect(rows[2].textContent).toContain('Gamma');
    expect(rows[2].textContent).toContain('Timeout');
    expect(rows[2].textContent).toContain('Deadline exceeded');
    expect(rows[2].textContent).toContain('42 ms');
    harness.fixture.destroy();
  }));

  it('groups retained differences by provider and expands only available values', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(of({
      history: [{
        id: 13, listenerId: 'one', timestamp: '2026-01-01T00:00:00Z',
        success: false, outcome: 'rejected', method: 'eth_call',
        agreeingProviders: 1, totalProviders: 3, durationMs: 42, timedOutProviders: 0, disagreements: 2,
        details: {
          groups: [{ endpointIds: ['a'], count: 1 }, { endpointIds: ['b'], count: 1 }, { endpointIds: ['c'], count: 1 }],
          outcomes: [
            { endpointId: 'a', endpointName: 'Alpha', status: 'unresolved' },
            { endpointId: 'b', endpointName: 'Beta', status: 'disagreeing' },
            { endpointId: 'c', endpointName: 'Gamma', status: 'disagreeing' },
          ],
        },
      }], statistics: null,
    }));
    const longValue = 'x'.repeat(160);
    api.diagnostics.mockReturnValue(of({ diagnostics: {
      endpoints: [
        { endpointId: 'a', state: 'completed', group: 1, responseOmitted: 'Payload omitted due to size.' },
        { endpointId: 'b', state: 'completed', group: 2, original: '{"ok":true}' },
        { endpointId: 'c', state: 'completed', group: 3, responseOmitted: 'Payload omitted due to size.' },
      ],
      structuralDifferences: {
        baselineGroup: 1, truncated: true, groupTruncation: { '3': true },
        differences: [
          { group: 2, path: '$["value"]', baseline: '1', value: longValue },
          { group: 3, path: '$["height"]', baseline: '2', value: '3' },
        ],
      },
    } }));
    const element = start('/listeners/one/history');
    click(element, 'View details');
    expect(element.querySelector('[aria-label="Response differences"]')?.textContent).toContain('Baseline provider: Alpha');
    const groups = element.querySelectorAll('.comparison-group');
    expect(groups).toHaveLength(2);
    expect(groups[0].textContent).toContain('Compared provider: Beta');
    expect(groups[0].textContent).not.toContain('Comparison truncated');
    expect(groups[1].textContent).toContain('Compared provider: Gamma');
    expect(groups[1].textContent).toContain('Comparison truncated');
    const value = groups[0].querySelector('td details');
    expect(value?.open).toBe(false);
    expect(value?.querySelector('summary')?.textContent).not.toContain(longValue);
    value?.querySelector('summary')?.click();
    expect(value?.open).toBe(true);
    expect(value?.textContent).toContain(longValue);
    const payloads = [...element.querySelectorAll('.response-diagnostics > details')]
      .find((item) => item.querySelector('summary')?.textContent?.includes('Provider response payloads'));
    expect(payloads?.querySelectorAll('details')).toHaveLength(1);
    expect(payloads?.textContent).toContain('Alpha: Payload omitted');
    expect(payloads?.textContent).toContain('Gamma: Payload omitted');
    harness.fixture.destroy();
  }));

  it('summarizes provider failures and reports unavailable comparisons', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(of({
      history: [{
        id: 12, listenerId: 'one', timestamp: '2026-01-01T00:00:00Z',
        success: false, outcome: 'failed', method: 'eth_call',
        agreeingProviders: 0, totalProviders: 2, durationMs: 42,
        timedOutProviders: 0, disagreements: 0,
        details: {
          groups: [{ endpointIds: ['a'], count: 1 }, { endpointIds: ['b'], count: 1 }],
          consensus: { strategy: 'exact', agreement: 'exact', requiredQuorum: 2, validResponses: 0, decision: 'rejected', rejectionReason: 'Insufficient valid responses' },
          outcomes: [
            { endpointId: 'a', endpointName: 'Alpha', status: 'unavailable', failureKind: 'connection', error: 'Connection refused' },
            { endpointId: 'b', endpointName: 'Beta', status: 'http-error', httpStatus: 503, error: 'Service unavailable' },
          ],
        },
      }],
      statistics: null,
    }));
    api.diagnostics.mockReturnValue(of({ diagnostics: {
      endpoints: [
        { endpointId: 'a', state: 'completed', group: 1 },
        { endpointId: 'b', state: 'completed', group: 2, normalized: '{"result":2}' },
      ],
    } }));
    const element = start('/listeners/one/history');
    click(element, 'View details');
    expect(element.querySelector('.failure-summary')?.textContent).toContain('provider errors or invalid responses');
    expect(element.querySelector('[aria-label="Response differences"]')?.textContent).toContain('unavailable');
    const rows = element.querySelectorAll('.provider-table tbody tr');
    expect(rows[0].textContent).toContain('Connection failure');
    expect(rows[0].textContent).toContain('Connection refused');
    expect(rows[1].textContent).toContain('503');
    expect(rows[1].textContent).toContain('Service unavailable');
    harness.fixture.destroy();
  }));

  it('distinguishes disabled, expired, missing and failed diagnostic loads, including on success', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(
      of({
        history: [
          {
            id: 8,
            listenerId: 'one',
            timestamp: '2026-01-01T00:00:00Z',
            success: true,
            agreeingProviders: 1,
            totalProviders: 1,
            durationMs: 1,
            timedOutProviders: 0,
            disagreements: 0,
            details: null,
          },
        ],
        statistics: null,
      }),
    );
    const element = start('/listeners/one/history');
    for (const [status, message] of [
      ['disabled', 'were disabled'],
      ['expired', 'have expired'],
      ['missing', 'are missing'],
    ]) {
      api.diagnostics.mockReturnValueOnce(of({ diagnostics: null, status }));
      click(element, 'View details');
      expect(element.textContent).toContain(message);
      click(element, 'Back to history');
    }
    api.diagnostics.mockReturnValueOnce(
      throwError(() => new Error('network error')),
    );
    click(element, 'View details');
    expect(element.textContent).toContain('Failed to load diagnostics');
    harness.fixture.destroy();
  }));

  it('does not display or request archived diagnostics', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/listeners/one/history');
    expect(element.textContent).not.toContain('Archived failure diagnostics');
    expect(element.textContent).not.toContain('Show archived diagnostics');
    expect(api.archivedDiagnostics).not.toHaveBeenCalled();
    tick(8000);
    expect(api.archivedDiagnostics).not.toHaveBeenCalled();
    harness.fixture.destroy();
  }));

  it('keeps listener actions available if health monitoring fails', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.health.mockReturnValue(
      throwError(() => new Error('Health unavailable')),
    );
    const element = start('/listeners/one');
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Health unavailable',
    );
    expect(element.querySelector('.endpoint-table')?.textContent).toContain(
      'Node',
    );
    navigate('/listeners/missing');
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'listener was not found',
    );
    expect(element.querySelector('.endpoint-table')).toBeNull();
    harness.fixture.destroy();
  }));

  it('stops polling when navigating to an editor and submits a new listener', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/');
    navigate('/listeners/new');
    const calls = api.listeners.mock.calls.length;
    tick(24000);
    expect(api.listeners).toHaveBeenCalledTimes(calls);
    setInput(element, 'name', 'New listener');
    setInput(element, 'slug', 'new-listener');
    click(element, 'Create listener');
    expect(api.createListener).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'New listener',
        slug: 'new-listener',
        endpoints: [],
      }),
    );
    expect(TestBed.inject(Router).url).toBe('/');
    harness.fixture.destroy();
  }));

  it('does not navigate away when an endpoint save finishes after a route change', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const pending = new Subject<ListenerSummary[]>();
    api.updateEndpoint.mockReturnValue(pending);
    const element = start('/listeners/one/endpoints/node/edit');
    click(element, 'Save endpoint');
    navigate('/listeners/two/endpoints/node/edit');
    pending.next([]);
    pending.complete();
    flushMicrotasks();
    harness.detectChanges();
    expect(TestBed.inject(Router).url).toBe(
      '/listeners/two/endpoints/node/edit',
    );
    expect(element.textContent).toContain('Listener two');
    const button = Array.from(element.querySelectorAll('button')).find(
      (item) => item.textContent?.trim() === 'Save endpoint',
    );
    expect(button?.disabled).toBe(false);
    harness.fixture.destroy();
  }));
});
