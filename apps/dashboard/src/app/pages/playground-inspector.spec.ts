import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { buildAnalysisExport } from '../analysis-export';
import { GatewayApi } from '../gateway-api';
import type {
  ExecutionResult,
  PlaygroundTestCase,
  ProductionTestResult,
} from '../playground-session';
import { RunStore, type AnalysisRun, type AnalysisRunItem } from '../run-store';
import { Playground } from './playground';
import { PlaygroundInspector } from './playground-inspector';
import { extractJsonValue, normalizationChanged } from './playground-json';
import { PlaygroundRun } from './playground-run';
import { structuralGroups } from './playground-view';

const BIG = '123456789012345678901234567890';

const request: PlaygroundTestCase['request'] = {
  jsonrpc: '2.0', id: 'box', method: 'GET /box/{id}', restOperationId: 'box',
  pathParameters: { id: 'aa' }, queryParameters: { limit: '5' },
};

function outcome(id: string, rawResponse: string) {
  return {
    providerId: id, providerName: `Node ${id}`, status: 'success', contacted: true,
    httpStatus: 200, durationMs: 12, responseSize: rawResponse.length,
    rawResponse, normalizedResponse: `200:${rawResponse}`, incomplete: false,
  };
}

function execution(): ExecutionResult {
  return {
    executionId: 'run', testCaseId: 'box', request: structuredClone(request),
    executedPath: '/box/aa?limit=5', timeoutMs: 1000, status: 'json-differences',
    selectedProviders: [{ id: 'a', name: 'Node a' }, { id: 'b', name: 'Node b' }],
    selectedProviderCount: 2, successfulResponseCount: 2, failedProviderCount: 0,
    comparedResponseCount: 2, durationMs: 20,
    providerOutcomes: [outcome('a', `{"value":${BIG}}`), outcome('b', '{"value":2}')],
    normalizationRules: [],
    rawDifferences: { differences: [{ path: '$["value"]', values: { a: BIG, b: '2' } }], truncated: true },
    normalizedDifferences: { differences: [{ path: '$["value"]', values: { a: BIG, b: '2' } }], truncated: true },
    resolvedDifferences: [],
  };
}

function production(): ProductionTestResult {
  return {
    executionId: 'prod', testCaseId: 'box', request: structuredClone(request),
    executedPath: '/rest/ergo/box/aa?limit=5',
    listener: { id: 'ergo', slug: 'ergo', name: 'Ergo', blockchain: 'ergo', quorum: 1, enabledProviderCount: 2, timeoutMs: 1000 },
    executionTimestamp: 'now', status: 'accepted', httpStatus: 200, durationMs: 1, responseSize: 15,
    rawResponse: '{"from":"client"}',
    analysis: {
      groups: [{ count: 1, endpointIds: ['a'] }],
      consensus: { decision: 'accepted', strategy: 'exact', requiredQuorum: 1, validResponses: 1, selectedEndpoint: 'a' },
      providers: [
        { endpointId: 'a', endpointName: 'Node a', status: 'valid', httpStatus: 200, latencyMs: 3 },
        { endpointId: 'b', endpointName: 'Node b', status: 'cancelled' },
      ],
    } as NonNullable<ProductionTestResult['analysis']>,
    providerResponses: [{ endpointId: 'a', body: `{"value":${BIG}}`, size: 44 }, { endpointId: 'b' }],
  };
}

const testCase: PlaygroundTestCase = {
  id: 'box', method: request.method, name: 'Box', description: '', category: 'historical', request,
};

function analysisRun(items: AnalysisRunItem[], kind: AnalysisRun['kind'] = 'direct'): AnalysisRun {
  return {
    id: 'run', kind, startedAt: '2030-01-01T10:00:00.000Z', complete: true, total: items.length,
    listener: { id: 'ergo', name: 'Ergo', slug: 'ergo', blockchain: 'ergo' },
    providers: [{ id: 'a', name: 'Node a' }, { id: 'b', name: 'Node b' }],
    quorum: 2, referenceHeight: 100, items,
  };
}

describe('playground run analysis', () => {
  const clone = globalThis.structuredClone;

  beforeEach(() => {
    Object.defineProperty(globalThis, 'structuredClone', {
      value: (value: unknown) => JSON.parse(JSON.stringify(value)),
      configurable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'structuredClone', { value: clone, configurable: true });
  });

  function inspect(item: AnalysisRunItem, kind: AnalysisRun['kind'] = 'direct') {
    const fixture = TestBed.createComponent(PlaygroundInspector);
    fixture.componentRef.setInput('run', analysisRun([item], kind));
    fixture.componentRef.setInput('item', item);
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    const show = (tab: 'request' | 'responses' | 'differences' | 'consensus') => {
      fixture.componentInstance.tab.set(tab);
      fixture.detectChanges();
    };
    return { fixture, component: fixture.componentInstance, element, show };
  }

  it('renders one tab at a time beneath a single execution summary', () => {
    const { element, show } = inspect({ testCase, result: execution() });
    expect(element.querySelectorAll('[role="tab"]')).toHaveLength(4);
    expect(element.querySelectorAll('.comparison-summary')).toHaveLength(1);
    expect(element.querySelector('.comparison-summary')?.textContent).toContain('≥ 1');
    expect(element.querySelector('app-playground-differences')).toBeNull();
    show('request');
    expect(element.querySelector('app-playground-responses')).toBeNull();
    expect(element.querySelector('textarea')).toBeNull();
    expect(element.querySelector('.executed-request')?.textContent).toContain('/box/aa?limit=5');
  });

  it('shows provider responses without losing precision', () => {
    const { fixture, element } = inspect({ testCase, result: execution() });
    expect(element.querySelector('.response-body')?.textContent).toContain(BIG);
    expect(element.querySelector('.response-body .segmented')).toBeNull();
    element.querySelectorAll<HTMLButtonElement>('.provider-select')[1].click();
    fixture.detectChanges();
    expect(element.querySelector('.response-body')?.textContent).not.toContain(BIG);
  });

  it('explains bounded count selection and its diagnostics', () => {
    const result = execution();
    result.selectedProviders.push({ id: 'c', name: 'Node c' });
    result.selectedProviderCount = 3;
    result.consensusEvaluations = {
      status: 'evaluated', strategy: 'ergo-transaction-count-selection', agreement: 'support',
      decisions: [{
        quorum: 2, state: 'accepted', endpointId: 'b', validResponses: 3,
        groups: [{ endpointIds: ['a', 'b', 'c'] }], supportingEndpoints: ['a', 'b'], disagreeingEndpoints: [],
        diagnostics: {
          reportedTotals: { a: '2863', b: '2872', c: '99999' }, referenceTotal: '2872',
          countTolerance: '100', maximumAcceptableTotal: '2972', selectedTotal: '2872',
          excludedEndpoints: ['c'],
        },
      }],
    };
    const { element, show } = inspect({ testCase, result });
    show('consensus');
    expect(element.textContent).toContain('bounded count selection');
    expect(element.textContent).toContain('not independently verified');
    expect(element.textContent).toContain('2972');
    expect(element.textContent).toContain('Node a: 2863');
    expect(element.textContent).toContain('Excluded providers: Node c');
  });

  it('navigates from a truncated difference list to the provider response', () => {
    const { fixture, component, element, show } = inspect({ testCase, result: execution() });
    show('differences');
    expect(element.querySelector('app-playground-differences')?.textContent).toContain('lower bounds');
    expect(element.querySelector('.difference-table')?.textContent).toContain(BIG);
    [...element.querySelectorAll<HTMLButtonElement>('.difference-value button')]
      .find((button) => button.textContent?.trim() === 'Node b')?.click();
    fixture.detectChanges();
    expect(component.tab()).toBe('responses');
    expect(element.querySelector('.json-line.focus')?.textContent).toContain('value');
  });

  it('reports bodies that exceeded the size limit', () => {
    const limited = execution();
    limited.providerOutcomes[0] = {
      ...limited.providerOutcomes[0], status: 'transport-error', rawResponse: '',
      normalizedResponse: undefined, transportError: 'Upstream response exceeds size limit',
    };
    const { element } = inspect({ testCase, result: limited });
    expect(element.querySelector('.response-body')?.textContent).toContain('body was not retained');
  });

  it('shows the client and every provider response of a production test', () => {
    const { fixture, element, show } = inspect({ testCase, production: production() }, 'production');
    expect(element.querySelectorAll('[role="tab"]')).toHaveLength(3);
    expect(element.querySelector('.response-body')?.textContent).toContain('client');
    const providers = element.querySelectorAll<HTMLButtonElement>('.provider-select');
    expect(providers).toHaveLength(3);
    providers[1].click();
    fixture.detectChanges();
    expect(element.querySelector('.response-body')?.textContent).toContain(BIG);
    providers[2].click();
    fixture.detectChanges();
    expect(element.querySelector('.response-body')?.textContent).toContain('No response body');
    show('consensus');
    expect(element.querySelector('.selected-provider')?.textContent).toContain('Node a');
  });

  it('re-evaluates the quorum locally without changing the recorded run', () => {
    const result = execution();
    result.consensusEvaluations = {
      status: 'evaluated', strategy: 'height', agreement: 'support',
      decisions: [1, 2].map((quorum) => ({
        quorum, state: quorum === 1 ? 'accepted' as const : 'rejected' as const,
        ...(quorum === 1 ? { endpointId: 'b' } : { reason: 'Too few' }),
        supportingEndpoints: ['b'], disagreeingEndpoints: [], groups: [], validResponses: 2,
      })),
    };
    const { fixture, component, element, show } = inspect({ testCase, result });
    show('consensus');
    expect(element.querySelector('.consensus-summary')?.textContent).toContain('Too few');
    component.quorum.set(1);
    fixture.detectChanges();
    expect(element.querySelector('.selected-provider')?.textContent).toContain('Node b');
    expect(component.run().quorum).toBe(2);
    element.querySelector<HTMLButtonElement>('.selected-provider button')?.click();
    fixture.detectChanges();
    expect(component.tab()).toBe('responses');
  });

  it('identifies the run it analyses and switches between its requests', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ runId: 'run' }), queryParamMap: convertToParamMap({ request: 'other' }) } },
        },
      ],
    });
    await TestBed.inject(RunStore).save(analysisRun([
      { testCase, result: execution() },
      { testCase: { ...testCase, id: 'other', name: 'Other box' }, result: execution() },
    ]));
    const fixture = TestBed.createComponent(PlaygroundRun);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const element: HTMLElement = fixture.nativeElement;
    expect(element.querySelector('h2')?.textContent).toContain('Direct comparison run · Ergo');
    expect(element.querySelector('.run-facts')?.textContent).toContain('2 of 2');
    expect(element.querySelector('.run-facts')?.textContent).toContain('Run run');
    expect(element.querySelector('.run-requests button.active')?.textContent).toContain('Other box');
  });

  it('records a run when requests finish and opens analysis in the playground', async () => {
    const execute = jest.fn(() => of({ results: [execution()] }));
    TestBed.configureTestingModule({
      imports: [Playground],
      providers: [provideRouter([]), {
        provide: GatewayApi,
        useValue: {
          listeners: () => of([{
            id: 'ergo', slug: 'ergo', name: 'Ergo', blockchain: 'ergo', quorum: 2,
            endpoints: ['a', 'b'].map((id) => ({ id, name: `Node ${id}`, enabled: true })),
          }]),
          developerPlaygroundStatus: () => of({ referenceHeightOffset: 300 }),
          playgroundCatalogue: () => of({ testCases: [testCase] }),
          playgroundExecute: execute,
          playgroundExecutionProgress: () => of({ results: [] }),
        },
      }],
    });
    const fixture = TestBed.createComponent(Playground);
    fixture.detectChanges();
    const component = fixture.componentInstance;
    component.selectListener('ergo');
    component.run([component.session.testCases()[0]]);
    const [run] = await TestBed.inject(RunStore).list();
    expect(run).toMatchObject({ kind: 'direct', complete: true, total: 1 });
    expect(run.items[0].result?.testCaseId).toBe('box');

    fixture.detectChanges();
    fixture.nativeElement.querySelector('.analyze-latest').click();
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[aria-label="Run analysis"] h2')?.textContent)
      .toContain('Direct comparison run · Ergo');
    expect(fixture.nativeElement.querySelector('.test-table')).not.toBeNull();
  });

  it('exports the executed path alongside the executed request', () => {
    const report = buildAnalysisExport({
      blockchain: 'ergo', discovery: null, quorum: 2, providers: [],
      testCases: [{ id: 'box', method: request.method, name: 'Box', description: '', category: 'historical', request }],
      latest: execution,
    });
    expect(JSON.stringify(report)).toContain('"executedPath":"/box/aa?limit=5"');
  });

  it('compares and extracts JSON without converting numbers', () => {
    expect(normalizationChanged(`{"b":1,"a":${BIG}}`, `200:{"a":${BIG},"b":1}`)).toBe(false);
    expect(normalizationChanged(`{"a":${BIG}}`, '{"a":123456789012345678901234567891}')).toBe(true);
    expect(extractJsonValue(`{"a":[{"b c":${BIG}}]}`, '$["a"][0]["b c"]')).toBe(BIG);
    expect(structuralGroups(execution().providerOutcomes)).toEqual([['a'], ['b']]);
  });
});
