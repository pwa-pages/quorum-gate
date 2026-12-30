import { compactConsensus } from './analysis-export-consensus';
import { compactDifferences } from './analysis-export-differences';
import { compactStructure } from './analysis-export-structures';

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function intern<T>(
  value: T,
  pool: Record<string, T>,
  references: Map<string, string>,
  prefix: string,
): string {
  const key = JSON.stringify(value);
  const existing = references.get(key);
  if (existing) {
    return existing;
  }
  const id = `${prefix}${references.size + 1}`;
  references.set(key, id);
  pool[id] = value;
  return id;
}

export function compactAnalysisExport(reportValue: JsonRecord): JsonRecord {
  const report = { ...reportValue };
  const methods = record(report['methods']);
  const discoveryContexts: Record<string, unknown> = {};
  const discoveryRefs = new Map<string, string>();
  const responseStructures: Record<string, unknown> = {};
  const structureRefs = new Map<string, string>();
  const providerGroups: Record<string, string[]> = {};
  const providerGroupRefs = new Map<string, string>();
  const providers = Array.isArray(report['providers'])
    ? report['providers'].map((provider) => ({ ...record(provider) }))
    : [];
  const providerRefs = new Map<string, string>();

  for (const [index, provider] of providers.entries()) {
    const id = String(provider['id'] ?? '');
    const ref = `p${index + 1}`;
    providerRefs.set(id, ref);
    provider['ref'] = ref;
  }

  const getDiscoveryRef = (discovery: unknown): string | null => {
    if (discovery === null || discovery === undefined) {
      return null;
    }
    return intern(discovery, discoveryContexts, discoveryRefs, 'discovery-');
  };
  const getProviderGroupRef = (providerIdsValue: unknown): string => {
    const providerIds = Array.isArray(providerIdsValue)
      ? [
          ...new Set(
            providerIdsValue.map(
              (providerId) =>
                providerRefs.get(String(providerId)) ?? String(providerId),
            ),
          ),
        ].sort()
      : [];
    return intern(providerIds, providerGroups, providerGroupRefs, 'providers-');
  };

  const topDiscoveryRef = getDiscoveryRef(report['discovery']);
  const compactMethods: Record<string, unknown[]> = {};
  for (const [method, casesValue] of Object.entries(methods)) {
    const cases = Array.isArray(casesValue) ? casesValue : [];
    compactMethods[method] = cases.map((caseValue) => {
      const testCase = { ...record(caseValue) };
      if (testCase['execution'] === null) {return testCase;}
      const discoveryRef = getDiscoveryRef(testCase['discovery']);
      const structure = compactStructure(
        testCase['responseStructure'],
        providerRefs,
      );
      const structureRef = intern(
        structure,
        responseStructures,
        structureRefs,
        'structure-',
      );

      const comparison = record(testCase['comparison']);
      const raw = { ...record(comparison['raw']) };
      const normalized = { ...record(comparison['normalized']) };
      const rawDifferences = compactDifferences(
        raw['differences'],
        raw['truncated'] === true,
        providerRefs,
      );
      const normalizedDifferences = compactDifferences(
        normalized['differences'],
        normalized['truncated'] === true,
        providerRefs,
      );
      delete raw['totalDifferences'];
      delete raw['representedDifferences'];
      delete raw['truncated'];
      delete normalized['totalDifferences'];
      delete normalized['representedDifferences'];
      delete normalized['truncated'];
      raw['differences'] = rawDifferences;
      normalized['differences'] = normalizedDifferences;
      raw['agreementGroups'] = Array.isArray(raw['agreementGroups'])
        ? raw['agreementGroups'].map((group) => ({
            providerGroupRef: getProviderGroupRef(record(group)['providerIds']),
          }))
        : [];
      normalized['agreementGroups'] = Array.isArray(
        normalized['agreementGroups'],
      )
        ? normalized['agreementGroups'].map((group) => ({
            providerGroupRef: getProviderGroupRef(record(group)['providerIds']),
          }))
        : [];
      normalized['resolvedDifferences'] = compactDifferences(
        normalized['resolvedDifferences'],
        false,
        providerRefs,
      );

      const consensus = compactConsensus(
        testCase['consensus'],
        getProviderGroupRef,
        providerRefs,
      );
      const outcomes = Array.isArray(testCase['providerOutcomes'])
        ? testCase['providerOutcomes'].map((outcome) => {
            const providerOutcome = { ...record(outcome) };
            const providerId = String(providerOutcome['providerId'] ?? '');
            delete providerOutcome['providerId'];
            providerOutcome['providerRef'] =
              providerRefs.get(providerId) ?? providerId;
            return providerOutcome;
          })
        : [];
      delete testCase['discovery'];
      delete testCase['responseStructure'];
      return {
        ...testCase,
        providerOutcomes: outcomes,
        ...(discoveryRef ? { discoveryContextRef: discoveryRef } : {}),
        responseStructureRef: structureRef,
        comparison: { raw, normalized },
        consensus,
      };
    });
  }

  const missingProviderDefinitions = new Set<string>();
  for (const cases of Object.values(compactMethods)) {
    for (const value of cases) {
      const testCase = record(value);
      for (const outcome of Array.isArray(testCase['providerOutcomes'])
        ? testCase['providerOutcomes']
        : []) {
        const providerRef = String(record(outcome)['providerRef'] ?? '');
        if (!providers.some((provider) => provider['ref'] === providerRef)) {
          missingProviderDefinitions.add(providerRef);
        }
      }
    }
  }

  delete report['discovery'];
  return {
    ...report,
    formatVersion: 3,
    ...(topDiscoveryRef ? { defaultDiscoveryContextRef: topDiscoveryRef } : {}),
    discoveryContexts,
    responseStructures,
    providerGroups,
    providers,
    methods: compactMethods,
    ...(missingProviderDefinitions.size > 0
      ? { unresolvedProviderRefs: [...missingProviderDefinitions].sort() }
      : {}),
  };
}
