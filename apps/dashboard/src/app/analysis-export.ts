import type {
  ExecutionResult,
  PlaygroundDiscovery,
  PlaygroundTestCase,
  ProductionTestResult,
} from './playground-session';
import { compactAnalysisExport } from './analysis-export-compaction';
import {
  analyzeStructure,
  canonical,
  digestText,
  getJsonRpcError,
} from './analysis-export-response-structure';

const VALUE_LIMIT = 160;
const DIFFERENCE_LIMIT = 100;
const HTTP_ERROR_BODY_LIMIT = 2048;

function serializedValueType(value: string): string {
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null) {
      return 'null';
    }
    if (Array.isArray(parsed)) {
      return 'array';
    }
    return typeof parsed;
  } catch {
    return 'string';
  }
}

function compactDifference(difference: {
  path: string;
  values: Record<string, string>;
}): Record<string, unknown> {
  const values: Record<string, unknown> = {};
  for (const [providerId, value] of Object.entries(difference.values)) {
    if (value.length > VALUE_LIMIT) {
      values[providerId] = {
        type: 'long-value',
        jsonType: serializedValueType(value),
        length: value.length,
        preview: `${value.slice(0, VALUE_LIMIT)}…`,
        digest: digestText(value),
      };
    } else {
      values[providerId] = value;
    }
  }
  return { path: difference.path, providers: values };
}

function comparisonDocument(
  comparison: ExecutionResult['rawDifferences'],
  comparedResponses: number,
) {
  const differences = comparison.differences
    .slice(0, DIFFERENCE_LIMIT)
    .map(compactDifference);
  let status = 'identical';
  if (comparedResponses < 2) {
    status = 'insufficient-responses';
  } else if (comparison.differences.length > 0) {
    status = 'differences';
  } else if (comparison.truncated) {
    status = 'incomplete';
  }
  return {
    status,
    totalDifferences: comparison.differences.length,
    representedDifferences: differences.length,
    truncated:
      comparison.truncated || comparison.differences.length > DIFFERENCE_LIMIT,
    differences,
  };
}

function agreementGroups(result: ExecutionResult, normalized: boolean) {
  const groups = new Map<string, string[]>();
  for (const outcome of result.providerOutcomes) {
    if (outcome.status !== 'success' && outcome.status !== 'null-result') {
      continue;
    }
    const text = normalized
      ? (outcome.normalizedResponse ?? outcome.rawResponse)
      : outcome.rawResponse;
    let value: unknown;
    try {
      const parsed = JSON.parse(text) as Record<string, unknown>;
      value = Object.prototype.hasOwnProperty.call(parsed, 'result')
        ? parsed['result']
        : parsed;
    } catch {
      value = text;
    }
    const key = canonical(value);
    const members = groups.get(key) ?? [];
    members.push(outcome.providerId);
    groups.set(key, members);
  }
  return [...groups.values()].map((providerIds) => ({
    providerIds: providerIds.sort(),
  }));
}

export interface AnalysisExportContext {
  blockchain: string;
  exportTimestamp?: string;
  discovery: PlaygroundDiscovery | null;
  quorum: number | null;
  providers: Array<{ id: string; name: string }>;
  testCases: PlaygroundTestCase[];
  latest: (testCaseId: string) => ExecutionResult | undefined;
  productionSupport?: unknown;
  latestProduction?: (testCaseId: string) => ProductionTestResult | undefined;
}

function productionAnalysis(test?: ProductionTestResult) {
  if (!test) {return null;}
  return {
    status: test.status,
    request: test.request,
    executedPath: test.executedPath,
    executionTimestamp: test.executionTimestamp,
    httpStatus: test.httpStatus,
    durationMs: test.durationMs,
    responseSize: test.responseSize,
    jsonRpcError: test.jsonRpcError,
    transportError: test.transportError,
    listener: test.listener,
    analysis: test.analysis ?? null,
    ...(test.listener.blockchain === 'ergo' && test.status === 'rejected' &&
      test.httpStatus === 502 && test.rawResponse
      ? {
          responsePreview: test.rawResponse.slice(0, HTTP_ERROR_BODY_LIMIT),
          responsePreviewTruncated: test.rawResponse.length > HTTP_ERROR_BODY_LIMIT,
        }
      : {}),
    compactResult: test.jsonRpcResponse === undefined
      ? null
      : { type: test.jsonRpcResponse === null ? 'null' : typeof test.jsonRpcResponse },
  };
}

export function buildAnalysisExport(
  context: AnalysisExportContext,
): Record<string, unknown> {
  const executed: Array<{
    testCase: PlaygroundTestCase;
    result: ExecutionResult;
  }> = [];
  for (const testCase of context.testCases) {
    const result = context.latest(testCase.id);
    if (result) {
      executed.push({ testCase, result });
    }
  }

  const providerIds = new Set(context.providers.map((provider) => provider.id));
  const providerDefinitions = context.providers.map((provider) => ({
    id: provider.id,
    name: provider.name,
  }));

  const methods = new Map<string, unknown[]>();
  for (const testCase of context.testCases) {
    if (context.latest(testCase.id)) {continue;}
    const production = productionAnalysis(context.latestProduction?.(testCase.id));
    if (!production) {continue;}
    const cases = methods.get(testCase.method) ?? [];
    cases.push({
      id: testCase.id,
      name: testCase.name,
      description: testCase.description,
      rpcMethod: testCase.method,
      execution: null,
      productionTest: production,
    });
    methods.set(testCase.method, cases);
  }
  let successCount = 0;
  let failureCount = 0;
  let identicalCount = 0;
  let normalizedCount = 0;
  let remainingDifferenceCount = 0;
  let insufficientCount = 0;
  let consensusAccepted = 0;
  let consensusRejected = 0;

  for (const { testCase, result } of executed) {
    successCount += result.successfulResponseCount;
    failureCount += result.failedProviderCount;
    if (result.status === 'identical') {
      identicalCount++;
    }
    if (result.status === 'identical-after-normalization') {
      normalizedCount++;
    }
    if (result.normalizedDifferences.differences.length > 0) {
      remainingDifferenceCount++;
    }
    if (
      result.status === 'insufficient-responses' ||
      result.status === 'no-successful-responses'
    ) {
      insufficientCount++;
    }

    const consensus = result.consensusEvaluations;
    if (consensus?.status === 'evaluated') {
      const decision = consensus.decisions.find(
        (item) => item.quorum === context.quorum,
      );
      if (decision?.state === 'accepted') {
        consensusAccepted++;
      }
      if (decision?.state === 'rejected') {
        consensusRejected++;
      }
    }

    const outcomes = result.providerOutcomes.map((outcome) => {
      providerIds.add(outcome.providerId);
      const jsonRpcError = getJsonRpcError(outcome);
      return {
        providerId: outcome.providerId,
        outcome: outcome.status,
        ...(outcome.executionTimestamp
          ? { executionTimestamp: outcome.executionTimestamp }
          : {}),
        ...(typeof outcome.durationMs === 'number'
          ? { durationMs: outcome.durationMs }
          : {}),
        responseSize: outcome.responseSize,
        ...(outcome.httpStatus !== undefined
          ? { httpStatus: outcome.httpStatus }
          : {}),
        ...(jsonRpcError ? { jsonRpcError } : {}),
        ...(outcome.status === 'http-error' && outcome.rawResponse
          ? {
              httpError: {
                bodyPreview: outcome.rawResponse.slice(0, HTTP_ERROR_BODY_LIMIT),
                truncated:
                  outcome.incomplete ||
                  outcome.rawResponse.length > HTTP_ERROR_BODY_LIMIT,
              },
            }
          : {}),
        ...(outcome.transportError
          ? { transportError: outcome.transportError }
          : {}),
        ...(outcome.incomplete ? { incomplete: true } : {}),
        participatedInComparison:
          outcome.status === 'success' || outcome.status === 'null-result',
      };
    });

    const rawComparison = comparisonDocument(
      result.rawDifferences,
      result.comparedResponseCount,
    );
    const normalizedComparison = comparisonDocument(
      result.normalizedDifferences,
      result.comparedResponseCount,
    );
    const ergoGroups =
      context.blockchain === 'ergo' && consensus?.status === 'evaluated'
        ? consensus.decisions[0]?.groups.map((group) => ({
            providerIds: [...group.endpointIds].sort(),
          }))
        : undefined;
    const consensusExport =
      consensus?.status === 'evaluated'
        ? {
            strategy: consensus.strategy,
            implemented: true,
            agreement: consensus.agreement,
            decisions: consensus.decisions,
            selectedDecision:
              consensus.decisions.find(
                (item) => item.quorum === context.quorum,
              ) ?? null,
          }
        : {
            implemented: false,
            status: consensus?.status ?? 'not-implemented',
          };

    const entry = {
      id: testCase.id,
      name: testCase.name,
      description: testCase.description,
      rpcMethod: testCase.method,
      executedRequest: result.request,
      executedPath: result.executedPath,
      executionTimestamp: result.executionTimestamp ?? null,
      discovery: result.discovery ?? context.discovery,
      providerCounts: {
        selected: result.selectedProviderCount,
        successful: result.successfulResponseCount,
        failed: result.failedProviderCount,
      },
      providerOutcomes: outcomes,
      responseStructure: analyzeStructure(result),
      comparison: {
        raw: {
          ...rawComparison,
          comparedResponses: result.comparedResponseCount,
          agreementGroups: ergoGroups ?? agreementGroups(result, false),
        },
        normalized: {
          ...normalizedComparison,
          comparedResponses: result.comparedResponseCount,
          agreementGroups: ergoGroups ?? agreementGroups(result, true),
          appliedNormalizationRules: result.normalizationRules,
          resolvedDifferences: result.resolvedDifferences
            .slice(0, DIFFERENCE_LIMIT)
            .map(compactDifference),
          differencesRemaining: result.normalizedDifferences.differences.length,
        },
      },
      consensus: consensusExport,
      productionSupport:
        (context.productionSupport as
          | { methods?: Array<{ method: string; status: string; variants: number }> }
          | undefined)?.methods?.find((item) => item.method === testCase.method)
          ?.status ?? 'unknown',
      productionTest: productionAnalysis(context.latestProduction?.(testCase.id)),
    };

    const methodCases = methods.get(testCase.method) ?? [];
    methodCases.push(entry);
    methods.set(testCase.method, methodCases);
  }

  const methodsReport = [...methods.entries()].reduce<
    Record<string, unknown[]>
  >((report, [method, cases]) => {
    report[method] = cases;
    return report;
  }, {});

  const missingProviderDefinitions = [...providerIds]
    .filter((id) => !providerDefinitions.some((provider) => provider.id === id))
    .map((id) => ({ id, name: id }));

  return compactAnalysisExport({
    format: 'quorumgate-rpc-analysis',
    formatVersion: 3,
    blockchain: context.blockchain,
    exportedAt: context.exportTimestamp ?? new Date().toISOString(),
    discovery: context.discovery,
    productionSupport: context.productionSupport ?? null,
    providers: [...providerDefinitions, ...missingProviderDefinitions],
    methods: methodsReport,
    summary: {
      executedTestCases: executed.length,
      productionTestCases: context.testCases.filter(
        (testCase) => context.latestProduction?.(testCase.id) !== undefined,
      ).length,
      providerSuccessfulResponses: successCount,
      providerFailedResponses: failureCount,
      identicalResponseCounts: identicalCount,
      identicalAfterNormalizationCounts: normalizedCount,
      remainingDifferenceCounts: remainingDifferenceCount,
      insufficientResponseCounts: insufficientCount,
      consensusAcceptedCounts: consensusAccepted,
      consensusRejectedCounts: consensusRejected,
      requestsWithoutImplementedStrategies: executed.filter(
        ({ result }) => result.consensusEvaluations?.status !== 'evaluated',
      ).length,
    },
  });
}
