import {
  fakeAsync,
  flushMicrotasks,
  TestBed,
  tick,
} from '@angular/core/testing';
import { provideRouter, Router } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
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
    blockchains: jest.Mock;
    health: jest.Mock;
    monitoring: jest.Mock;
    performance: jest.Mock;
    diagnostics: jest.Mock;
    archivedDiagnostics: jest.Mock;
    updateListener: jest.Mock;
    createListener: jest.Mock;
    updateEndpoint: jest.Mock;
    addEndpoint: jest.Mock;
    testEndpoint: jest.Mock;
    importConfiguration: jest.Mock;
    exportConfiguration: jest.Mock;
    developerPlaygroundStatus?: jest.Mock;
  };
  let harness: RouterTestingHarness;

  beforeEach(() => {
    sessionStorage.clear();
    api = {
      token: '',
      listeners: jest.fn(() => of([listener('one'), listener('two')])),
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
      importConfiguration: jest.fn(() => of([])),
      exportConfiguration: jest.fn(() => of({ version: 2, listeners: [] })),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter(appRoutes),
        { provide: GatewayApi, useValue: api },
      ],
    });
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
    expect(api.performance).toHaveBeenLastCalledWith('one', 1000, undefined, undefined);
    expect(element.textContent).toContain('Performance query exceeds the result limit');

    const resolution = element.querySelector<HTMLSelectElement>('#performance-granularity');
    expect(resolution).not.toBeNull();
    if (!resolution) {
      throw new Error('Missing performance resolution selector');
    }
    resolution.value = 'hourly';
    resolution.dispatchEvent(new Event('change'));
    tick(0);
    harness.detectChanges();
    expect(api.performance).toHaveBeenLastCalledWith('one', 1000, 'hourly', undefined);

    const range = element.querySelector<HTMLSelectElement>('#performance-window');
    expect(range).not.toBeNull();
    if (!range) {
      throw new Error('Missing performance range selector');
    }
    range.value = '7';
    range.dispatchEvent(new Event('change'));
    tick(0);
    expect(api.performance).toHaveBeenLastCalledWith('one', 1000, 'hourly', expect.any(Number));
    navigate('/');
  }));

  it('uses the tab session only after connecting and restores it on startup', fakeAsync(() => {
    const element = start('/');
    expect(element.textContent).toContain('Management API connection');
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
    expect(element.textContent).toContain('RPC Playground');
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

  it('provides persistent navigation for listeners and configuration', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/');
    const navigation = element.querySelector<HTMLElement>(
      '[aria-label="Main navigation"]',
    );
    expect(navigation).not.toBeNull();
    const links = navigation?.querySelectorAll<HTMLAnchorElement>('a');
    expect(links?.[0].textContent).toContain('RPC listeners');
    expect(links?.[0].getAttribute('aria-current')).toBe('page');
    links?.[1].click();
    flushMicrotasks();
    tick(0);
    harness.detectChanges();
    expect(TestBed.inject(Router).url).toBe('/configuration');
    expect(links?.[1].getAttribute('aria-current')).toBe('page');
    navigate('/listeners/one');
    expect(links?.[0].classList.contains('section-active')).toBe(true);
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

  it('imports configuration through its routed page and surfaces failures', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    const element = start('/configuration');
    const textarea = element.querySelector<HTMLTextAreaElement>('#import-json');
    expect(textarea).not.toBeNull();
    if (textarea) {
      textarea.value = '{"version":1,"listeners":[]}';
      textarea.dispatchEvent(new Event('input'));
    }
    api.importConfiguration.mockReturnValueOnce(
      throwError(() => new Error('Invalid configuration')),
    );
    click(element, 'Import');
    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Invalid configuration',
    );
    click(element, 'Import');
    expect(api.importConfiguration).toHaveBeenLastCalledWith({
      version: 1,
      listeners: [],
    });
    expect(textarea?.value).toBe('');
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
    expect(element.querySelector('.monitoring')?.textContent).not.toContain(
      'Listener one',
    );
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
      'Group 1: 2',
      'Successful response',
      'Invalid response',
      'Timeout',
      'Transport failure',
    ]) {
      expect(element.querySelector('.monitoring')?.textContent).toContain(text);
    }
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
      '4 endpoints support the selected height',
    );
    expect(element.textContent).toContain('Group 1: 2');
    expect(element.textContent).not.toContain('Group 1 (quorum)');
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
    expect(element.textContent).toContain(
      'Group 1 (quorum): 2 (Original Node, Unknown endpoint)',
    );
    expect(element.textContent).toContain(
      'Unknown endpoint: Successful response (different from quorum)',
    );
    expect(element.querySelector('pre')).toBeNull();
    click(element, 'Show agreed JSON');
    expect(element.querySelector('pre')?.textContent).toContain(
      '  "result": {',
    );
    expect(element.querySelector('pre')?.textContent).toContain(
      '"number": 1e3',
    );
    tick(8000);
    harness.detectChanges();
    expect(element.querySelector('pre')).not.toBeNull();
    click(element, 'Hide agreed JSON');
    click(element, 'Back to history');
    click(
      element.querySelectorAll<HTMLTableRowElement>('tbody tr')[1],
      'View details',
    );
    expect(element.textContent).toContain(
      'Node: Successful response (matching quorum)',
    );
    expect(element.textContent).toContain('Agreed JSON unavailable');
    click(element, 'Back to history');
    click(
      element.querySelectorAll<HTMLTableRowElement>('tbody tr')[2],
      'View details',
    );
    expect(element.textContent).toContain('Historical details unavailable');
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
    const box = element.querySelector<HTMLDetailsElement>(
      '.response-diagnostics details',
    );
    expect(box?.open).toBe(false);
    expect(box?.querySelector('summary')?.textContent).toContain(
      'Diagnostics JSON',
    );
    expect(
      element.querySelectorAll('.response-diagnostics details'),
    ).toHaveLength(1);
    const json = JSON.parse(box?.querySelector('pre')?.textContent ?? '');
    expect(json.endpoints).toHaveLength(2);
    expect(json.endpoints[0]).toMatchObject({
      endpoint: 'First node',
      state: 'completed',
      group: 1,
      httpStatus: 200,
      latencyMs: 5,
      original: { result: 1 },
      normalized: { result: 1 },
    });
    expect(json.differencesFromGroup1).toEqual([
      { group: 2, path: '$["result"]', baseline: '1', value: '2' },
    ]);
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

  it('lists archived failure diagnostics without inventing verification details and supports compact and legacy entries', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(of({ history: [], statistics: null }));
    api.archivedDiagnostics.mockReturnValue(
      of([
        { id: 21, timestamp: '2026-06-01T10:00:00Z' },
        { id: 20, timestamp: '2026-05-30T10:00:00Z' },
      ]),
    );
    api.diagnostics
      .mockReturnValueOnce(
        of({
          diagnostics: {
            format: 'quorumgate-compact-v1',
            endpoints: [{ endpointId: 'node', state: 'completed', group: 1 }],
            differences: [],
            payloadsOmitted: true,
            truncated: false,
          },
          status: 'available',
        }),
      )
      .mockReturnValueOnce(
        of({
          diagnostics: {
            endpoints: [
              {
                endpointId: 'node',
                state: 'completed',
                group: 1,
                original: '{"result":"legacy"}',
                normalized: '{"result":"legacy"}',
              },
            ],
          },
          status: 'available',
        }),
      );

    const element = start('/listeners/one/history');
    expect(api.archivedDiagnostics).toHaveBeenCalledWith('one');
    expect(element.textContent).toContain('Archived failure diagnostics');
    expect(element.textContent).toContain('#21');
    expect(element.textContent).toContain('#20');
    click(element, 'View diagnostic');
    expect(api.diagnostics).toHaveBeenCalledWith('one', 21);
    expect(element.textContent).toContain('Verification history has expired');
    expect(element.textContent).not.toContain('providers agree');
    expect(element.textContent).not.toContain('Successful quorum');
    expect(element.textContent).toContain('quorumgate-compact-v1');
    click(element, 'Back to history');

    const secondArchivedRow = element.querySelectorAll<HTMLTableRowElement>(
      '[aria-label="Archived failure diagnostics"] tbody tr',
    )[1];
    secondArchivedRow
      .querySelector('button')
      ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    flushMicrotasks();
    tick(0);
    harness.detectChanges();
    expect(api.diagnostics).toHaveBeenCalledWith('one', 20);
    expect(element.textContent).toContain('legacy');
    harness.fixture.destroy();
  }));

  it('shows archived diagnostic list loading and API errors', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(of({ history: [], statistics: null }));
    api.archivedDiagnostics.mockReturnValue(
      throwError(() => new Error('Archive unavailable')),
    );

    const element = start('/listeners/one/history');

    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Failed to load archived diagnostics: Archive unavailable',
    );
    harness.fixture.destroy();
  }));

  it('paginates archived diagnostics with the oldest ID without disturbing history', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(
      of({
        history: [
          {
            id: 8,
            listenerId: 'one',
            timestamp: '2026-06-01T10:00:00Z',
            success: false,
            agreeingProviders: 1,
            totalProviders: 2,
            durationMs: 10,
            timedOutProviders: 0,
            disagreements: 0,
            details: null,
          },
        ],
        statistics: null,
      }),
    );
    api.archivedDiagnostics
      .mockReturnValueOnce(
        of(
          Array.from({ length: 100 }, (_, index) => ({
            id: 500 - index,
            timestamp: '2026-06-01T10:00:00Z',
          })),
        ),
      )
      .mockReturnValueOnce(
        of(
          Array.from({ length: 100 }, (_, index) => ({
            id: 400 - index,
            timestamp: '2026-05-01T10:00:00Z',
          })),
        ),
      );

    const element = start('/listeners/one/history');
    expect(api.archivedDiagnostics).toHaveBeenNthCalledWith(1, 'one');
    expect(
      element.querySelectorAll(
        '[aria-label="Archived failure diagnostics"] tbody tr',
      ),
    ).toHaveLength(100);
    expect(element.textContent).toContain('Request history');

    click(element, 'Load more archived diagnostics');

    expect(api.archivedDiagnostics).toHaveBeenNthCalledWith(2, 'one', 401);
    expect(
      element.querySelectorAll(
        '[aria-label="Archived failure diagnostics"] tbody tr',
      ),
    ).toHaveLength(200);
    expect(element.textContent).toContain('Quorum failed');
    harness.fixture.destroy();
  }));

  it('reports load-more failures separately and keeps the first archived page', fakeAsync(() => {
    sessionStorage.setItem('quorumgate-api-token', 'test-token');
    api.listeners.mockReturnValue(of([listener('one')]));
    api.monitoring.mockReturnValue(of({ history: [], statistics: null }));
    api.archivedDiagnostics
      .mockReturnValueOnce(
        of(
          Array.from({ length: 100 }, (_, index) => ({
            id: 200 - index,
            timestamp: '2026-06-01T10:00:00Z',
          })),
        ),
      )
      .mockReturnValueOnce(
        throwError(() => new Error('Next page unavailable')),
      );

    const element = start('/listeners/one/history');
    click(element, 'Load more archived diagnostics');

    expect(element.querySelector('[role="alert"]')?.textContent).toContain(
      'Failed to load more archived diagnostics: Next page unavailable',
    );
    expect(
      element.querySelectorAll(
        '[aria-label="Archived failure diagnostics"] tbody tr',
      ),
    ).toHaveLength(100);
    expect(element.textContent).toContain('No requests match this filter');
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
