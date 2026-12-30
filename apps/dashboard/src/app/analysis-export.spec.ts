import { buildAnalysisExport } from './analysis-export';
import type { ExecutionResult, PlaygroundTestCase, ProductionTestResult } from './playground-session';

function testCase(): PlaygroundTestCase {
  return {
    id: 'eth_getBlockByNumber',
    method: 'eth_getBlockByNumber',
    name: 'Latest block',
    description: 'Test block shape',
    category: 'dynamic',
    request: {
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_getBlockByNumber',
      params: ['latest', false],
    },
  };
}

function result(overrides: Partial<ExecutionResult> = {}): ExecutionResult {
  return {
    executionId: 'execution',
    testCaseId: 'eth_getBlockByNumber',
    request: testCase().request,
    status: 'identical',
    selectedProviders: [
      { id: 'a', name: 'Provider A' },
      { id: 'b', name: 'Provider B' },
    ],
    selectedProviderCount: 2,
    successfulResponseCount: 2,
    failedProviderCount: 0,
    comparedResponseCount: 2,
    durationMs: 10,
    providerOutcomes: [
      {
        providerId: 'a',
        providerName: 'Provider A',
        status: 'success',
        contacted: true,
        responseSize: 40,
        rawResponse:
          '{"jsonrpc":"2.0","id":1,"result":{"number":"1","txs":[{"hash":"a"}]}}',
        incomplete: false,
      },
      {
        providerId: 'b',
        providerName: 'Provider B',
        status: 'success',
        contacted: true,
        responseSize: 44,
        rawResponse:
          '{"jsonrpc":"2.0","id":1,"result":{"number":"2","txs":[{"hash":"b","extra":true},{"hash":"c"}]}}',
        incomplete: false,
      },
    ],
    normalizationRules: [],
    rawDifferences: { differences: [], truncated: false },
    normalizedDifferences: { differences: [], truncated: false },
    resolvedDifferences: [],
    ...overrides,
  };
}

describe('RPC analysis export', () => {
  it('exports production-only analysis and the client error without inventing comparison results', () => {
    const test = testCase();
    const production: ProductionTestResult = {
      executionId: 'production', testCaseId: test.id, request: test.request,
      listener: { id: 'l', slug: 'l', name: 'Listener', blockchain: 'ergo', quorum: 2, enabledProviderCount: 2, timeoutMs: 1000 },
      executionTimestamp: '2026-01-01T00:00:00Z', status: 'rejected',
      httpStatus: 502, durationMs: 20, responseSize: 41,
      rawResponse: '{"error":"Quorum verification failed"}',
      analysis: {
        groups: [{ endpointIds: ['a'], count: 1 }, { endpointIds: ['b'], count: 1 }],
        providers: [
          { endpointId: 'a', endpointName: 'A', status: 'valid', httpStatus: 200 },
          { endpointId: 'b', endpointName: 'B', status: 'valid', httpStatus: 200 },
        ],
      },
    };
    const report = buildAnalysisExport({
      blockchain: 'ergo', discovery: null, quorum: 2, providers: [],
      testCases: [test], latest: () => undefined, latestProduction: () => production,
    });
    const entry = (report['methods'] as Record<string, Array<Record<string, unknown>>>)[test.method][0];
    expect(entry).toMatchObject({
      id: test.id, execution: null,
      productionTest: {
        status: 'rejected', request: test.request, analysis: production.analysis,
        responsePreview: production.rawResponse, responsePreviewTruncated: false,
      },
    });
    expect(entry['comparison']).toBeUndefined();
    expect(report['summary']).toMatchObject({ executedTestCases: 0, productionTestCases: 1 });
    const regular = buildAnalysisExport({
      blockchain: 'ergo', discovery: null, quorum: 2, providers: [],
      testCases: [test], latest: () => result(), latestProduction: () => production,
    });
    const regularEntry = (regular['methods'] as Record<string, Array<Record<string, unknown>>>)[test.method][0];
    expect(regularEntry['productionTest']).toMatchObject({ analysis: production.analysis });
  });

  it('includes bounded HTTP error details without including successful response bodies', () => {
    const ergoError =
      '{"error":400,"reason":"bad.request","detail":"Wrong modifierId format"}';
    const longError = 'x'.repeat(2049);
    const outcomes: ExecutionResult['providerOutcomes'] = [
      {
        providerId: 'a', providerName: 'A', status: 'http-error',
        contacted: true, httpStatus: 400, responseSize: ergoError.length,
        rawResponse: ergoError, transportError: 'Upstream returned HTTP 400',
        incomplete: false,
      },
      {
        providerId: 'b', providerName: 'B', status: 'http-error',
        contacted: true, httpStatus: 502, responseSize: longError.length,
        rawResponse: longError, incomplete: false,
      },
      {
        providerId: 'c', providerName: 'C', status: 'http-error',
        contacted: true, httpStatus: 503, responseSize: 7,
        rawResponse: 'partial', incomplete: true,
      },
      {
        providerId: 'd', providerName: 'D', status: 'http-error',
        contacted: true, httpStatus: 500, responseSize: 0,
        rawResponse: '', incomplete: false,
      },
      {
        providerId: 'e', providerName: 'E', status: 'success',
        contacted: true, httpStatus: 200, responseSize: 19,
        rawResponse: '{"private":"value"}', incomplete: false,
      },
    ];
    const report = buildAnalysisExport({
      blockchain: 'ergo', discovery: null, quorum: 3, providers: [],
      testCases: [testCase()],
      latest: () => result({
        status: 'insufficient-responses',
        selectedProviderCount: 5, successfulResponseCount: 1,
        failedProviderCount: 4, comparedResponseCount: 1,
        providerOutcomes: outcomes,
      }),
    });
    const entry = (
      report['methods'] as Record<string, Array<Record<string, unknown>>>
    )[testCase().method][0];
    const exported = entry['providerOutcomes'] as Array<Record<string, unknown>>;
    expect(exported[0]).toMatchObject({
      providerRef: 'p1', outcome: 'http-error', httpStatus: 400,
      httpError: { bodyPreview: ergoError, truncated: false },
      participatedInComparison: false,
    });
    expect(exported[1]['httpError']).toEqual({
      bodyPreview: 'x'.repeat(2048), truncated: true,
    });
    expect(exported[2]['httpError']).toEqual({
      bodyPreview: 'partial', truncated: true,
    });
    expect(exported[3]).not.toHaveProperty('httpError');
    expect(exported[4]).not.toHaveProperty('httpError');
    expect(exported[4]).not.toHaveProperty('rawResponse');
  });

  it('exports Ergo agreement groups from lossless quorum votes and marks absent comparisons', () => {
    const example = result();
    const outcomes = example.providerOutcomes.map((outcome, index) => ({
      ...outcome,
      rawResponse: index === 0
        ? '{"value":9223372036854775807}'
        : '{"value":9223372036854775806}',
    }));
    const different = result({
      status: 'json-differences',
      providerOutcomes: outcomes,
      consensusEvaluations: {
        status: 'evaluated',
        strategy: 'rest-structural-quorum',
        agreement: 'exact',
        decisions: [{
          quorum: 2,
          state: 'rejected',
          supportingEndpoints: ['a'],
          disagreeingEndpoints: ['b'],
          validResponses: 2,
          groups: [{ endpointIds: ['a'] }, { endpointIds: ['b'] }],
        }],
      },
    });
    const report = buildAnalysisExport({
      blockchain: 'ergo', discovery: null, quorum: 2, providers: [],
      testCases: [testCase()], latest: () => different,
    });
    const entry = (report['methods'] as Record<string, Array<Record<string, unknown>>>)[testCase().method][0];
    const comparison = entry['comparison'] as {
      raw: { agreementGroups: Array<{ providerGroupRef: string }> };
    };
    const providerGroups = report['providerGroups'] as Record<string, string[]>;
    expect(comparison.raw.agreementGroups.map((group) => providerGroups[group.providerGroupRef]))
      .toEqual([['p1'], ['p2']]);

    const empty = buildAnalysisExport({
      blockchain: 'ergo', discovery: null, quorum: 2, providers: [],
      testCases: [testCase()],
      latest: () => result({
        status: 'no-successful-responses', comparedResponseCount: 0,
        successfulResponseCount: 0, failedProviderCount: 2, providerOutcomes: [],
      }),
    });
    const emptyEntry = (empty['methods'] as Record<string, Array<Record<string, unknown>>>)[testCase().method][0];
    expect(emptyEntry['comparison']).toMatchObject({
      raw: { status: 'insufficient-responses' },
      normalized: { status: 'insufficient-responses' },
    });
  });

  it('describes heterogeneous arrays and omits raw response bodies', () => {
    const report = buildAnalysisExport({
      blockchain: 'bsc',
      discovery: null,
      quorum: 2,
      providers: [
        { id: 'a', name: 'Provider A' },
        { id: 'b', name: 'Provider B' },
      ],
      testCases: [testCase()],
      latest: () => result(),
    });
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('"rawResponse"');
    expect(serialized).not.toContain('"normalizedResponse"');
    expect(serialized).toContain('[*]');
    expect(serialized).toContain('extra');
    const entry = (
      report['methods'] as Record<string, Array<Record<string, unknown>>>
    )[testCase().method][0];
    expect(report['formatVersion']).toBe(3);
    expect(entry['responseStructureRef']).toBeDefined();
    expect(entry).not.toHaveProperty('responseStructure');
    const structure = (
      report['responseStructures'] as Record<
        string,
        { fields: Array<Record<string, unknown>> }
      >
    )[String(entry['responseStructureRef'])];
    expect(
      structure.fields.find((field) => field['path'] === '$'),
    ).not.toHaveProperty('representativeValues');
    const numberField = structure.fields.find(
      (field) => field['path'] === '$["number"]',
    );
    expect(numberField?.['representativeValues']).toHaveLength(2);
  });

  it('includes null responses and JSON-RPC errors without bodies', () => {
    const mixed = result({
      successfulResponseCount: 1,
      failedProviderCount: 1,
      comparedResponseCount: 1,
      providerOutcomes: [
        {
          providerId: 'a',
          providerName: 'Provider A',
          status: 'null-result',
          contacted: true,
          responseSize: 38,
          rawResponse: '{"jsonrpc":"2.0","id":1,"result":null}',
          incomplete: false,
        },
        {
          providerId: 'b',
          providerName: 'Provider B',
          status: 'json-rpc-error',
          contacted: true,
          httpStatus: 200,
          responseSize: 55,
          rawResponse:
            '{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"Method not found","data":{"method":"x"}}}',
          incomplete: false,
        },
      ],
    });
    const report = buildAnalysisExport({
      blockchain: 'bsc',
      discovery: null,
      quorum: 2,
      providers: [],
      testCases: [testCase()],
      latest: () => mixed,
    });
    const serialized = JSON.stringify(report);
    expect(serialized).toContain('"outcome":"null-result"');
    expect(serialized).toContain('"jsonRpcError"');
    expect(serialized).not.toContain('"rawResponse"');
  });

  it('retains empty container examples and digests bounded long values', () => {
    const longA = `0x${'a'.repeat(300)}`;
    const longB = `0x${'b'.repeat(300)}`;
    const longResult = result({
      providerOutcomes: [
        {
          providerId: 'a',
          providerName: 'Provider A',
          status: 'success',
          contacted: true,
          responseSize: 1,
          rawResponse: JSON.stringify({
            result: { emptyObject: {}, emptyArray: [], payload: longA },
          }),
          incomplete: false,
        },
        {
          providerId: 'b',
          providerName: 'Provider B',
          status: 'success',
          contacted: true,
          responseSize: 1,
          rawResponse: JSON.stringify({
            result: { emptyObject: {}, emptyArray: [], payload: longB },
          }),
          incomplete: false,
        },
      ],
      rawDifferences: {
        truncated: false,
        differences: [
          {
            path: '$["payload"]',
            values: { a: JSON.stringify(longA), b: JSON.stringify(longB) },
          },
        ],
      },
    });
    const report = buildAnalysisExport({
      blockchain: 'bsc',
      discovery: null,
      quorum: 2,
      providers: [],
      testCases: [testCase()],
      latest: () => longResult,
    });
    const entry = (
      report['methods'] as Record<string, Array<Record<string, unknown>>>
    )[testCase().method][0];
    const structure = (
      report['responseStructures'] as Record<
        string,
        { fields: Array<Record<string, unknown>> }
      >
    )[String(entry['responseStructureRef'])];
    for (const fieldName of ['emptyObject', 'emptyArray']) {
      expect(
        structure.fields.find((field) =>
          String(field['path']).includes(fieldName),
        )?.['representativeValues'],
      ).toBeDefined();
    }
    const comparison = entry['comparison'] as {
      raw: {
        differences: {
          groups: Array<{
            examples: Array<{ providers: Record<string, { digest?: string }> }>;
          }>;
        };
      };
    };
    expect(
      comparison.raw.differences.groups[0].examples[0].providers['p1'].digest,
    ).toMatch(/^fnv1a64-utf16:/);
  });

  it('groups indexed differences while preserving kinds, providers and examples', () => {
    const mixed = result({
      status: 'json-differences',
      rawDifferences: {
        truncated: true,
        differences: [
          {
            path: '$["transactions"][1]["gas"]',
            values: { a: '"0x1"', b: '"0x2"' },
          },
          {
            path: '$["transactions"][2]["gas"]',
            values: { a: '"0x1"', b: '"0x2"' },
          },
          {
            path: '$["transactions"][3]["gas"]',
            values: { a: '"0x1"', b: '(missing)' },
          },
          {
            path: '$["transactions"][4]["gas"]',
            values: { a: '"0x1"', b: '2' },
          },
        ],
      },
      normalizedDifferences: {
        truncated: false,
        differences: [
          {
            path: '$["transactions"][2]["gas"]',
            values: { a: '"0x1"', b: '"0x2"' },
          },
        ],
      },
      resolvedDifferences: [
        {
          path: '$["transactions"][1]["gas"]',
          values: { a: '"0x1"', b: '"0x2"' },
        },
        {
          path: '$["transactions"][3]["gas"]',
          values: { a: '"0x1"', b: '(missing)' },
        },
        { path: '$["transactions"][4]["gas"]', values: { a: '"0x1"', b: '2' } },
      ],
    });
    const report = buildAnalysisExport({
      blockchain: 'bsc',
      discovery: null,
      quorum: 2,
      providers: [],
      testCases: [testCase()],
      latest: () => mixed,
    });
    const methodCases = (report['methods'] as Record<string, unknown[]>)[
      testCase().method
    ] as Array<Record<string, unknown>>;
    const comparison = methodCases[0]['comparison'] as Record<
      string,
      Record<string, unknown>
    >;
    const raw = comparison['raw']['differences'] as {
      totalDifferences: number;
      countIsLowerBound: boolean;
      truncated: boolean;
      groups: Array<Record<string, unknown>>;
    };
    expect(raw.totalDifferences).toBe(4);
    expect(raw.countIsLowerBound).toBe(true);
    expect(raw.truncated).toBe(true);
    expect(raw.groups).toHaveLength(1);
    expect(raw.groups[0]).toMatchObject({
      path: '$["transactions"][*]["gas"]',
      occurrenceCount: 4,
      kinds: ['missing-field', 'type', 'value'],
      omittedOccurrences: 1,
    });
    expect(raw.groups[0]['examples']).toHaveLength(3);
    const normalized = comparison['normalized']['differences'] as {
      groups: Array<Record<string, unknown>>;
    };
    expect(normalized.groups[0]['path']).toBe('$["transactions"][*]["gas"]');
    expect(comparison['normalized']['resolvedDifferences']).toMatchObject({
      totalDifferences: 3,
      groupCount: 1,
    });
  });

  it('shares discovery contexts and response structures but keeps distinct contexts associated', () => {
    const first = testCase();
    const second = { ...testCase(), id: 'second', name: 'Second test' };
    const firstDiscovery = { referenceHeight: 10, blockHash: '0x10' };
    const secondDiscovery = { referenceHeight: 20, blockHash: '0x20' };
    const firstResult = result({
      testCaseId: first.id,
      discovery: firstDiscovery,
    });
    const secondResult = result({
      testCaseId: second.id,
      discovery: secondDiscovery,
    });
    const report = buildAnalysisExport({
      blockchain: 'bsc',
      discovery: firstDiscovery,
      quorum: 2,
      providers: [],
      testCases: [first, second],
      latest: (id) => (id === first.id ? firstResult : secondResult),
    });
    const methods = report['methods'] as Record<
      string,
      Array<Record<string, unknown>>
    >;
    const entries = methods[first.method];
    expect(Object.keys(report['discoveryContexts'] as object)).toHaveLength(2);
    expect(entries[0]['discoveryContextRef']).not.toBe(
      entries[1]['discoveryContextRef'],
    );
    expect(entries[0]['responseStructureRef']).toBe(
      entries[1]['responseStructureRef'],
    );
    expect(Object.keys(report['responseStructures'] as object)).toHaveLength(1);
  });

  it('deduplicates consensus provider groups without changing quorum decisions', () => {
    const consensusResult = result({
      consensusEvaluations: {
        status: 'evaluated',
        strategy: 'strict-equality',
        agreement: 'exact',
        decisions: [2, 3].map((quorum) => ({
          quorum,
          state: 'accepted' as const,
          endpointId: 'a',
          supportingEndpoints: ['a', 'b'],
          disagreeingEndpoints: [],
          validResponses: 2,
          groups: [{ endpointIds: ['a', 'b'] }],
        })),
      },
    });
    const report = buildAnalysisExport({
      blockchain: 'bsc',
      discovery: null,
      quorum: 2,
      providers: [],
      testCases: [testCase()],
      latest: () => consensusResult,
    });
    const entry = (
      report['methods'] as Record<string, Array<Record<string, unknown>>>
    )[testCase().method][0];
    const consensus = entry['consensus'] as {
      decisions: Array<Record<string, unknown>>;
      selectedQuorum: number;
    };
    const firstDecision = consensus.decisions[0];
    const secondDecision = consensus.decisions[1];
    expect(consensus.selectedQuorum).toBe(2);
    expect(firstDecision['state']).toBe('accepted');
    expect(firstDecision['supportingProviderGroupRef']).toBe(
      secondDecision['supportingProviderGroupRef'],
    );
    expect(
      (report['providerGroups'] as Record<string, string[]>)[
        String(firstDecision['supportingProviderGroupRef'])
      ],
    ).toEqual(['p1', 'p2']);
    expect(report['providers']).toEqual([
      { id: 'a', name: 'a', ref: 'p1' },
      { id: 'b', name: 'b', ref: 'p2' },
    ]);
    expect(firstDecision).not.toHaveProperty('supportingEndpoints');
    expect(firstDecision).not.toHaveProperty('endpointIds');
  });
});
