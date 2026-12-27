import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { GatewayApi } from '../gateway-api';
import { PlaygroundSession } from '../playground-session';
import { Benchmark } from './benchmark';

describe('performance benchmark page', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'structuredClone', {
      value: (value: unknown) => JSON.parse(JSON.stringify(value)),
      configurable: true,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'structuredClone');
  });

  it('uses the playground catalogue and production execution for each warm-up and measured request', async () => {
    const execute = jest.fn((value: { executionId: string }) =>
      of({
        executionId: value.executionId,
        results: [
          {
            status: 'accepted',
            listener: {
              blockchain: 'bsc',
              quorum: 1,
              enabledProviderCount: 1,
              timeoutMs: 1000,
            },
            upstreamTimings: [
              { status: 'valid', contacted: true, durationMs: 2 },
            ],
          },
        ],
      }),
    );
    TestBed.configureTestingModule({
      imports: [Benchmark],
      providers: [
        {
          provide: GatewayApi,
          useValue: {
            listeners: () =>
              of([
                {
                  id: 'one',
                  slug: 'one',
                  name: 'Listener',
                  blockchain: 'bsc',
                  quorum: 1,
                  endpoints: [{ id: 'a', name: 'A', enabled: true }],
                },
              ]),
            developerPlaygroundStatus: () =>
              of({ developerMode: true, referenceHeightOffset: 300 }),
            playgroundCatalogue: () =>
              of({
                testCases: [
                  {
                    id: 'chain',
                    method: 'eth_chainId',
                    name: 'Chain',
                    request: {
                      jsonrpc: '2.0',
                      id: 1,
                      method: 'eth_chainId',
                      params: [],
                    },
                  },
                ],
              }),
            playgroundTestProduction: execute,
            playgroundCancelProductionTest: () => of({ cancelled: true }),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(Benchmark);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    component.changeListener('one');
    component.selectedCaseId = 'chain';
    component.measuredRequests = 2;
    component.warmupRequests = 1;
    component.concurrency = 1;
    component.start();
    await new Promise((resolve) => setTimeout(resolve, 20));
    fixture.detectChanges();
    expect(execute).toHaveBeenCalledTimes(3);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        listenerId: 'one',
        includeUpstreamTimings: true,
        testCases: [
          {
            id: 'benchmark',
            request: {
              jsonrpc: '2.0',
              id: 1,
              method: 'eth_chainId',
              params: [],
            },
          },
        ],
      }),
    );
    expect(component.result()?.summary).toMatchObject({
      completed: 2,
      successes: 2,
      failures: 0,
    });
    expect(
      component.result()?.statistics.success.individualUpstream?.count,
    ).toBe(2);
    expect(fixture.nativeElement.textContent).toContain(
      'Maximum upstream per request',
    );
    fixture.destroy();
  });

  it('does not start when the developer feature is unavailable', () => {
    const execute = jest.fn();
    TestBed.configureTestingModule({
      imports: [Benchmark],
      providers: [
        {
          provide: GatewayApi,
          useValue: {
            listeners: () => of([]),
            developerPlaygroundStatus: () =>
              of({ developerMode: false, referenceHeightOffset: 300 }),
            playgroundTestProduction: execute,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(Benchmark);
    fixture.detectChanges();
    fixture.componentInstance.start();
    expect(execute).not.toHaveBeenCalled();
    expect(fixture.nativeElement.textContent).toContain(
      'Developer Playground is unavailable',
    );
    expect(TestBed.inject(PlaygroundSession).running()).toBe(false);
    fixture.destroy();
  });
});
