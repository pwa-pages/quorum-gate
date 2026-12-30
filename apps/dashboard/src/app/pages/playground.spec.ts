import { fakeAsync, TestBed, tick } from '@angular/core/testing';
import { of, Subject } from 'rxjs';

import { GatewayApi } from '../gateway-api';
import type {
  ExecutionResult,
  PlaygroundTestCase,
  ProductionTestResult,
} from '../playground-session';
import { Playground } from './playground';

describe('playground discovery controls', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'structuredClone', {
      value: (value: unknown) => JSON.parse(JSON.stringify(value)),
      configurable: true,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'structuredClone');
  });

  it('executes all Ergo requests, including examples that may need editing', () => {
    const execute = jest.fn(() => of({ results: [] }));
    const production = jest.fn(() => of({ results: [] }));
    const request = {
      jsonrpc: '2.0' as const, id: 'proof', method: 'GET /proof',
      params: [], restOperationId: 'proof',
      pathParameters: { txId: '' },
    };
    const cases: PlaygroundTestCase[] = [
      {
        id: 'proof', method: 'GET /proof', name: 'Proof',
        description: '', category: 'historical', request,
        inputNote: 'Example transaction ID may need editing',
      },
      {
        id: 'info', method: 'GET /info', name: 'Info',
        description: '', category: 'dynamic',
        request: { jsonrpc: '2.0', id: 'info', method: 'GET /info', params: [] },
      },
    ];
    TestBed.configureTestingModule({
      imports: [Playground],
      providers: [{
        provide: GatewayApi,
        useValue: {
          listeners: () => of([{
            id: 'ergo', slug: 'ergo', name: 'Ergo', blockchain: 'ergo', quorum: 1,
            endpoints: [{ id: 'node', name: 'Node', enabled: true }],
          }]),
          developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
          playgroundCatalogue: () => of({ testCases: cases }),
          playgroundExecute: execute,
          playgroundTestProduction: production,
        },
      }],
    });
    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    component.selectListener('ergo');
    const [proof, info] = component.session.testCases();
    expect(proof.selected).toBe(true);
    expect(info.selected).toBe(true);
    expect(component.canRunTestCase(proof)).toBe(true);
    expect(component.canRunAll()).toBe(true);
    component.runAll();
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      testCases: [
        expect.objectContaining({ id: 'proof' }),
        expect.objectContaining({ id: 'info' }),
      ],
    }));
    fixture.detectChanges();
    const productionButton = [...fixture.nativeElement.querySelectorAll('button')]
      .find((button: HTMLButtonElement) => button.textContent?.trim() === 'Test Production all') as HTMLButtonElement;
    expect(productionButton.disabled).toBe(false);
    productionButton.click();
    expect(production).toHaveBeenCalledWith(expect.objectContaining({
      listenerId: 'ergo',
      testCases: [
        expect.objectContaining({ id: 'proof', request }),
        expect.objectContaining({ id: 'info' }),
      ],
    }));
  });

  it('uses REST labels and only selects enabled Ergo endpoints', () => {
    TestBed.configureTestingModule({
      imports: [Playground],
      providers: [{
        provide: GatewayApi,
        useValue: {
          listeners: () => of([{
            id: 'ergo', slug: 'ergo', name: 'Ergo', blockchain: 'ergo', quorum: 1,
            endpoints: [
              { id: 'enabled', name: 'Enabled', enabled: true },
              { id: 'disabled', name: 'Disabled', enabled: false },
            ],
          }]),
          developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
          playgroundCatalogue: () => of({ testCases: [] }),
        },
      }],
    });
    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    fixture.componentInstance.selectListener('ergo');
    fixture.detectChanges();
    fixture.componentInstance.selectAllProviders();
    fixture.detectChanges();
    expect(fixture.componentInstance.session.selectedProviderIds()).toEqual(['enabled']);
    expect(fixture.nativeElement.textContent).toContain('REST Playground');
    const providerInputs = fixture.nativeElement.querySelectorAll('.provider-item input');
    expect(providerInputs[1].disabled).toBe(true);
  });

  it('explains discovery and generates requests for the selected listener', async () => {
    const discover = jest.fn(() =>
      of({ discovery: { referenceHeight: 123 }, testCases: [] }),
    );
    TestBed.configureTestingModule({
      imports: [Playground],
      providers: [
        {
          provide: GatewayApi,
          useValue: {
            listeners: () =>
              of([
                {
                  id: 'one',
                  slug: 'one',
                  name: 'Listener one',
                  blockchain: 'bsc',
                  endpoints: [
                    { id: 'node', name: 'Node', enabled: true },
                    {
                      id: 'disabled-node',
                      name: 'Disabled node',
                      enabled: false,
                    },
                  ],
                },
              ]),
            developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
            playgroundCatalogue: () => of({ testCases: [] }),
            playgroundDiscover: discover,
          },
        },
      ],
    });

    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const controls = element.querySelector('.discovery-controls');
    const button = controls?.querySelector<HTMLButtonElement>(
      '.reference-control button',
    );
    expect(controls?.querySelector('.advanced-settings')).not.toBeNull();
    expect(
      controls?.querySelector('.reference-control .discovery-hint')
        ?.textContent,
    ).toContain(
      'Click Discover & Generate Requests to make all tests available',
    );
    expect(button?.disabled).toBe(true);

    const listener = element.querySelector<HTMLSelectElement>(
      '.compact-control select',
    );
    if (!listener || !button) {
      throw new Error('Missing playground discovery controls');
    }
    listener.value = 'one';
    listener.dispatchEvent(new Event('change'));
    fixture.detectChanges();
    expect(button.disabled).toBe(false);
    expect(fixture.nativeElement.textContent).toContain(
      'Disabled node (disabled)',
    );
    expect(fixture.componentInstance.session.selectedProviderIds()).toEqual([
      'node',
    ]);
    const selectAll = element.querySelector<HTMLButtonElement>(
      '.provider-actions button',
    );
    if (!selectAll) {
      throw new Error('Missing select all endpoints control');
    }
    selectAll.click();
    fixture.detectChanges();
    button.click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    expect(discover).toHaveBeenCalledWith({
      listenerId: 'one',
      providerIds: ['node', 'disabled-node'],
    });
    expect(element.querySelector('.reference-hash')?.textContent).toContain(
      'Block 123',
    );
    expect(
      element.querySelector<HTMLInputElement>(
        '.reference-control input[type="number"]',
      )?.value,
    ).toBe('123');
  });
});

describe('playground consensus evaluation', () => {
  it('changes and exports the decision without executing RPCs', () => {
    const execute = jest.fn();
    const testCase: PlaygroundTestCase = {
      id: 'height',
      method: 'eth_blockNumber',
      name: 'Height',
      description: 'Height',
      category: 'dynamic',
      request: { jsonrpc: '2.0', id: 'height', method: 'eth_blockNumber' },
      selected: true,
    };
    TestBed.configureTestingModule({
      imports: [Playground],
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
                  quorum: 3,
                  endpoints: ['a', 'b', 'c'].map((id) => ({
                    id,
                    name: id,
                    enabled: true,
                  })),
                },
                {
                  id: 'invalid-quorum',
                  slug: 'invalid-quorum',
                  name: 'Listener with invalid quorum',
                  blockchain: 'bsc',
                  quorum: 1,
                  endpoints: ['a', 'b', 'c'].map((id) => ({
                    id,
                    name: id,
                    enabled: true,
                  })),
                },
              ]),
            developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
            playgroundCatalogue: () => of({ testCases: [] }),
            playgroundExecute: execute,
          },
        },
      ],
    });

    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    expect(fixture.nativeElement.textContent).not.toContain(
      'Show remaining differences only',
    );
    expect(fixture.nativeElement.textContent).not.toContain('Production support');
    expect(fixture.nativeElement.textContent).not.toContain('Production test');
    component.selectListener('one');
    expect(component.session.evaluationQuorum()).toBe(3);
    component.session.testCases.set([
      testCase,
      {
        ...testCase,
        id: 'chain-id',
        method: 'eth_chainId',
        name: 'Chain ID',
        request: { jsonrpc: '2.0', id: 'chain-id', method: 'eth_chainId' },
      },
    ]);
    const result: ExecutionResult = {
      executionId: 'execution',
      testCaseId: 'height',
      request: testCase.request,
      status: 'json-differences',
      selectedProviders: ['a', 'b', 'c'].map((id) => ({ id, name: id })),
      selectedProviderCount: 3,
      successfulResponseCount: 3,
      failedProviderCount: 0,
      comparedResponseCount: 3,
      durationMs: 1,
      providerOutcomes: ['a', 'b', 'c'].map((id) => ({
        providerId: id,
        providerName: id,
        status: 'success',
        contacted: true,
        responseSize: 1,
        rawResponse: `response-${id}`,
        incomplete: false,
      })),
      normalizationRules: [],
      rawDifferences: {
        differences: [{ path: '$["result"]', values: {} }],
        truncated: false,
      },
      normalizedDifferences: {
        differences: [{ path: '$["result"]', values: {} }],
        truncated: false,
      },
      resolvedDifferences: [],
      consensusEvaluations: {
        status: 'evaluated',
        strategy: 'bsc-block-height',
        agreement: 'support',
        decisions: [
          {
            quorum: 2,
            state: 'accepted',
            endpointId: 'b',
            supportingEndpoints: ['a', 'b'],
            disagreeingEndpoints: [],
            groups: [],
            validResponses: 3,
          },
          {
            quorum: 3,
            state: 'rejected',
            reason: 'Too few',
            supportingEndpoints: [],
            disagreeingEndpoints: [],
            groups: [],
            validResponses: 2,
          },
        ],
      },
    };
    component.session.executionResults.set({ 'one:height': [result] });
    component.toggleExpanded('height');
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Too few');
    let comparison: HTMLElement | null = fixture.nativeElement.querySelector(
      '.test-row .comparison-status',
    );
    let consensus: HTMLElement | null = fixture.nativeElement.querySelector(
      '.test-row .consensus-status',
    );
    expect(comparison?.dataset['status']).toBe('json-differences');
    expect(consensus?.dataset['status']).toBe('rejected');
    expect(
      fixture.nativeElement.querySelector(
        '.consensus-summary .consensus-status',
      )?.dataset.status,
    ).toBe('rejected');
    component.session.evaluationQuorum.set(2);
    fixture.detectChanges();
    expect(component.visibleTestCases()).toHaveLength(2);
    expect(fixture.nativeElement.textContent).toContain('Selected provider: b');
    expect(fixture.nativeElement.textContent).toContain('response-b');
    comparison = fixture.nativeElement.querySelector(
      '.test-row .comparison-status',
    );
    consensus = fixture.nativeElement.querySelector(
      '.test-row .consensus-status',
    );
    expect(comparison?.dataset['status']).toBe('json-differences');
    expect(consensus?.dataset['status']).toBe('accepted');
    expect(
      fixture.nativeElement.querySelector(
        '.consensus-summary .consensus-status',
      )?.dataset.status,
    ).toBe('accepted');
    expect(execute).not.toHaveBeenCalled();

    const download = jest
      .spyOn(component, 'download')
      .mockImplementation(() => undefined);
    component.exportFixture(testCase);
    const exported = JSON.parse(download.mock.calls[0][1]);
    expect(exported.execution.consensus).toMatchObject({
      state: 'accepted',
      quorum: 2,
      selectedResponse: 'response-b',
      supportingEndpoints: ['a', 'b'],
    });

    component.exportResults([testCase]);
    expect(
      JSON.parse(download.mock.calls[1][1]).testCases[0].execution.consensus
        .quorum,
    ).toBe(2);
    component.exportAnalysisFixture(testCase);
    const analysisText = download.mock.calls[2][1];
    const analysis = JSON.parse(analysisText);
    expect(analysis.formatVersion).toBe(3);
    expect(analysisText).toContain('\n');
    expect(analysisText).toContain('\n  "format":');
    expect(analysisText).not.toContain('"rawResponse"');
    expect(
      analysis.methods[testCase.method][0].responseStructureRef,
    ).toBeDefined();
    component.session.evaluationQuorum.set(1);
    expect(component.consensus(result)?.status).toBe('invalid-quorum');
    component.selectListener('invalid-quorum');
    expect(component.session.evaluationQuorum()).toBe(2);
  });
});

describe('playground execution progress', () => {
  beforeEach(() => {
    Object.defineProperty(globalThis, 'structuredClone', {
      value: (value: unknown) => JSON.parse(JSON.stringify(value)),
      configurable: true,
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'structuredClone');
  });

  it('shows completed items during the run without duplicating final results', fakeAsync(() => {
    const execution = new Subject<unknown>();
    const progress = new Subject<{
      results: ExecutionResult[];
      nextOffset: number;
    }>();
    const getProgress = jest.fn(() => progress);
    TestBed.configureTestingModule({
      imports: [Playground],
      providers: [
        {
          provide: GatewayApi,
          useValue: {
            listeners: () => of([]),
            developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
            playgroundExecute: () => execution,
            playgroundProgress: getProgress,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const cases: PlaygroundTestCase[] = ['a', 'b'].map((id) => ({
      id,
      method: 'eth_chainId',
      name: id,
      description: id,
      category: 'dynamic',
      request: { jsonrpc: '2.0', id, method: 'eth_chainId' },
      selected: true,
    }));
    component.session.selectedListenerId.set('listener');
    component.session.selectedProviderIds.set(['provider']);
    component.session.testCases.set(cases);
    const result = (id: string, status: string): ExecutionResult => ({
      executionId: 'run',
      testCaseId: id,
      request: cases[id === 'a' ? 0 : 1].request,
      status,
      selectedProviders: [],
      selectedProviderCount: 1,
      successfulResponseCount: 1,
      failedProviderCount: 0,
      comparedResponseCount: 1,
      durationMs: 1,
      providerOutcomes: [],
      normalizationRules: [],
      rawDifferences: { differences: [], truncated: false },
      normalizedDifferences: { differences: [], truncated: false },
      resolvedDifferences: [],
    });
    component.runAll();
    expect(component.status('a')).toBe('running');
    tick(500);
    expect(getProgress).toHaveBeenCalledTimes(1);
    const first = result('a', 'identical');
    progress.next({ results: [first], nextOffset: 1 });
    progress.complete();
    fixture.detectChanges();
    expect(component.status('a')).toBe('identical');
    expect(component.status('b')).toBe('running');
    expect(fixture.nativeElement.textContent).toContain('1 of 2 completed');
    const second = result('b', 'execution-error');
    execution.next({ results: [first, second] });
    execution.complete();
    expect(component.status('b')).toBe('execution-error');
    expect(component.session.executionResults()['listener:a']).toHaveLength(1);
    expect(component.session.executionResults()['listener:b']).toHaveLength(1);
    expect(component.session.running()).toBe(false);
    tick(1000);
    expect(getProgress).toHaveBeenCalledTimes(1);
  }));

  it('shows production results as they finish and appends only unseen final results', fakeAsync(() => {
    const execution = new Subject<unknown>();
    const progress = new Subject<{
      results: ProductionTestResult[];
      nextOffset: number;
    }>();
    const getProgress = jest.fn(() => progress);
    TestBed.configureTestingModule({
      imports: [Playground],
      providers: [{
        provide: GatewayApi,
        useValue: {
          listeners: () => of([]),
          developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
          playgroundTestProduction: () => execution,
          playgroundProductionProgress: getProgress,
        },
      }],
    });
    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const cases: PlaygroundTestCase[] = ['a', 'b'].map((id) => ({
      id,
      method: 'eth_chainId',
      name: id,
      description: id,
      category: 'dynamic',
      request: { jsonrpc: '2.0', id, method: 'eth_chainId' },
      selected: true,
    }));
    component.session.selectedListenerId.set('listener');
    component.session.testCases.set(cases);
    const result = (index: number): ProductionTestResult => ({
      executionId: 'run',
      testCaseId: cases[index].id,
      request: cases[index].request,
      listener: {
        id: 'listener', slug: 'listener', name: 'Listener', blockchain: 'bsc',
        quorum: 1, enabledProviderCount: 1, timeoutMs: 1000,
      },
      executionTimestamp: '2026-01-01T00:00:00.000Z',
      status: index === 0 ? 'accepted' : 'rejected',
      durationMs: 1,
      responseSize: 1,
      rawResponse: '{}',
    });
    component.runProductionAll();
    expect(component.productionStatus('a')).toBe('running');
    tick(500);
    const first = result(0);
    progress.next({ results: [first], nextOffset: 1 });
    expect(component.statusMessage).toContain('1 of 2 completed');
    progress.error(new Error('progress failed'));
    fixture.detectChanges();
    expect(component.productionStatus('a')).toBe('accepted');
    expect(component.productionStatus('b')).toBe('running');
    expect(fixture.nativeElement.textContent).toContain('Live progress unavailable');
    const second = result(1);
    execution.next({ results: [first, second] });
    execution.complete();
    expect(component.productionStatus('b')).toBe('rejected');
    expect(component.session.productionTestResults()['listener:a']).toEqual([first]);
    expect(component.session.productionTestResults()['listener:b']).toEqual([second]);
    expect(component.session.productionTestRunning()).toBe(false);
    expect(component.session.productionTestExecutionId()).toBeNull();
    tick(1000);
    expect(getProgress).toHaveBeenCalledTimes(1);
  }));

  it('reports progress errors and clears production running state on execution error', fakeAsync(() => {
    const execution = new Subject<unknown>();
    const progress = new Subject<{
      results: ProductionTestResult[];
      nextOffset: number;
    }>();
    TestBed.configureTestingModule({
      imports: [Playground],
      providers: [{
        provide: GatewayApi,
        useValue: {
          listeners: () => of([]),
          developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
          playgroundTestProduction: () => execution,
          playgroundProductionProgress: () => progress,
        },
      }],
    });
    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    const testCase: PlaygroundTestCase = {
      id: 'a', method: 'eth_chainId', name: 'a', description: 'a',
      category: 'dynamic',
      request: { jsonrpc: '2.0', id: 'a', method: 'eth_chainId' },
      selected: true,
    };
    component.session.selectedListenerId.set('listener');
    component.session.testCases.set([testCase]);
    component.runProductionAll();
    tick(500);
    progress.error(new Error('progress failed'));
    expect(component.statusMessage).toContain('Live progress unavailable');
    execution.error(new Error('execution failed'));
    expect(component.session.productionTestRunning()).toBe(false);
    expect(component.session.runningProductionTestCaseIds()).toEqual([]);
    expect(component.session.productionTestExecutionId()).toBeNull();
    expect(component.statusMessage).toContain('execution failed');
  }));
});
