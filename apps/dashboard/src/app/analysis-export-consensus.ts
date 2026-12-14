type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

export function compactConsensus(
  consensusValue: unknown,
  getProviderGroupRef: (ids: unknown) => string,
  providerRefs: Map<string, string>,
): JsonRecord {
  const consensus = record(consensusValue);
  if (!Array.isArray(consensus['decisions'])) {
    return consensus;
  }
  const decisions = consensus['decisions'].map((value) => {
    const decision = record(value);
    const groups = Array.isArray(decision['groups'])
      ? decision['groups'].map((group) => ({
          providerGroupRef: getProviderGroupRef(record(group)['endpointIds']),
        }))
      : [];
    const {
      endpointId,
      supportingEndpoints,
      disagreeingEndpoints,
      ...details
    } = decision;
    return {
      ...details,
      ...(typeof endpointId === 'string'
        ? {
            selectedProviderRef: providerRefs.get(endpointId) ?? endpointId,
          }
        : {}),
      ...(Array.isArray(supportingEndpoints)
        ? {
            supportingProviderGroupRef:
              getProviderGroupRef(supportingEndpoints),
          }
        : {}),
      ...(Array.isArray(disagreeingEndpoints)
        ? {
            disagreeingProviderGroupRef:
              getProviderGroupRef(disagreeingEndpoints),
          }
        : {}),
      groups,
    };
  });
  const selectedDecision = record(consensus['selectedDecision']);
  const consensusDetails = { ...consensus };
  delete consensusDetails['decisions'];
  delete consensusDetails['selectedDecision'];
  let selectedDecisionSummary: JsonRecord = {};
  if (consensus['selectedDecision'] === null) {
    selectedDecisionSummary = { selectedDecision: null };
  } else if (consensus['selectedDecision'] !== undefined) {
    selectedDecisionSummary = { selectedQuorum: selectedDecision['quorum'] };
  }
  return {
    ...consensusDetails,
    decisions,
    ...selectedDecisionSummary,
  };
}
