import type { VerificationDiagnostics } from '@quorum-gate/shared-types';

export interface CompactDiagnosticDifference {
  group: number;
  path: string;
  baseline: string;
  value: string;
}

export interface CompactFailureDiagnostics {
  format: 'quorumgate-compact-v1';
  baselineGroup?: number;
  groupTruncation?: Record<string, boolean>;
  endpoints: VerificationDiagnostics['endpoints'];
  excludedPaths?: string[];
  differences: CompactDiagnosticDifference[];
  payloadsOmitted: true;
  truncated: boolean;
  omitted?: string;
}

export function compactFailureDiagnostics(
  input: VerificationDiagnostics,
  options: { maxBytes?: number } = {},
): CompactFailureDiagnostics {
  const maxBytes = options.maxBytes ?? 16 * 1024;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > 16 * 1024) {
    throw new RangeError('Diagnostic maximum size must be between 256 and 16384 bytes');
  }
  const summary = input.structuralDifferences;
  const result: CompactFailureDiagnostics = {
    format: 'quorumgate-compact-v1',
    ...(summary ? { baselineGroup: summary.baselineGroup } : {}),
    ...(summary?.groupTruncation ? { groupTruncation: { ...summary.groupTruncation } } : {}),
    endpoints: input.endpoints.slice(0, 128).map((endpoint) => ({
      endpointId: endpoint.endpointId, state: endpoint.state,
      ...(endpoint.group === undefined ? {} : { group: endpoint.group }),
      ...(endpoint.httpStatus === undefined ? {} : { httpStatus: endpoint.httpStatus }),
      ...(endpoint.latencyMs === undefined ? {} : { latencyMs: endpoint.latencyMs }),
      ...(endpoint.error === undefined ? {} : { error: endpoint.error }),
      ...(endpoint.normalizationOmitted === undefined ? {} : { normalizationOmitted: endpoint.normalizationOmitted }),
      ...(endpoint.original !== undefined
        ? { responseOmitted: 'Payload omitted due to the diagnostic storage limit.' }
        : { ...(endpoint.responseOmitted === undefined ? {} : { responseOmitted: endpoint.responseOmitted }) }),
    })),
    ...(input.excludedPaths ? { excludedPaths: input.excludedPaths.slice(0, 128) } : {}),
    differences: summary?.differences.map((item) => ({ ...item })) ?? [],
    payloadsOmitted: true,
    truncated: Boolean(summary?.truncated || input.endpoints.length > 128),
    ...(input.omitted ? { omitted: input.omitted } : {}),
  };
  while (Buffer.byteLength(JSON.stringify(result)) > maxBytes) {
    result.truncated = true;
    if (result.endpoints.length) {
      result.endpoints.pop();
    } else if (result.differences.length) {
      const counts = new Map<number, number>();
      for (const item of result.differences) {counts.set(item.group, (counts.get(item.group) ?? 0) + 1);}
      const group = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
      let index = result.differences.length - 1;
      while (result.differences[index].group !== group) {index--;}
      result.differences.splice(index, 1);
      (result.groupTruncation ??= {})[group] = true;
    } else if (result.excludedPaths?.length) {
      result.excludedPaths.pop();
    } else if (result.groupTruncation && Object.keys(result.groupTruncation).length) {
      delete result.groupTruncation[Object.keys(result.groupTruncation)[0]];
    } else if (result.omitted) {
      delete result.omitted;
    } else {
      throw new RangeError('Failure diagnostic metadata exceeds the storage limit');
    }
  }
  return result;
}
