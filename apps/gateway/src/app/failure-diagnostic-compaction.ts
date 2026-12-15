import { Buffer } from 'node:buffer';
import type { VerificationDiagnostics } from '@quorum-gate/shared-types';

const MAX_DIFFERENCES = 32;
const MAX_VISITED_NODES = 2000;
const MAX_ENDPOINTS = 128;
const MAX_FIELD_BYTES = 512;
const MAX_COMPARISON_INPUT_BYTES = 32 * 1024;
const DEFAULT_MAX_BYTES = 16 * 1024;
const TRUNCATION_MARKER = '...[truncated]';

export interface CompactDiagnosticDifference {
  group: number;
  path: string;
  baseline: string;
  value: string;
}

export interface CompactFailureDiagnostics {
  format: 'quorumgate-compact-v1';
  endpoints: Array<{
    endpointId: string;
    state: VerificationDiagnostics['endpoints'][number]['state'];
    group?: number;
    httpStatus?: number;
    latencyMs?: number;
    error?: string;
    responseOmitted?: string;
    normalizationOmitted?: string;
  }>;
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
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 256 || maxBytes > DEFAULT_MAX_BYTES) {
    throw new RangeError('Diagnostic maximum size must be between 256 and 16384 bytes');
  }
  // Diagnostics must be produced by createDiagnostics so credentials and headers are already redacted.
  const result: CompactFailureDiagnostics = {
    format: 'quorumgate-compact-v1',
    endpoints: [],
    differences: [],
    payloadsOmitted: true,
    truncated: false,
  };
  const compactField = (value: string): string => {
    const compacted = compactText(value, MAX_FIELD_BYTES);
    result.truncated ||= compacted.truncated;
    return compacted.text;
  };
  if (input.omitted) {
    result.omitted = compactField(input.omitted);
    result.truncated = true;
  }

  if (input.excludedPaths?.length) {
    result.excludedPaths = input.excludedPaths
      .slice(0, MAX_ENDPOINTS)
      .map(compactField);
    if (input.excludedPaths.length > MAX_ENDPOINTS) {
      result.truncated = true;
    }
  }

  for (const endpoint of input.endpoints.slice(0, MAX_ENDPOINTS)) {
    if (endpoint.responseOmitted?.includes('storage limit')) {
      result.truncated = true;
    }
    const compactEndpoint = {
      endpointId: compactField(endpoint.endpointId),
      state: endpoint.state,
      ...(endpoint.group !== undefined ? { group: endpoint.group } : {}),
      ...(endpoint.httpStatus !== undefined
        ? { httpStatus: endpoint.httpStatus }
        : {}),
      ...(endpoint.latencyMs !== undefined
        ? { latencyMs: endpoint.latencyMs }
        : {}),
      ...(endpoint.error !== undefined
        ? { error: compactField(endpoint.error) }
        : {}),
      ...(endpoint.responseOmitted !== undefined
        ? { responseOmitted: compactField(endpoint.responseOmitted) }
        : {}),
      ...(endpoint.normalizationOmitted !== undefined
        ? { normalizationOmitted: compactField(endpoint.normalizationOmitted) }
        : {}),
    };
    result.endpoints.push(compactEndpoint);

    if (Buffer.byteLength(JSON.stringify(result)) > maxBytes) {
      result.endpoints.pop();
      result.truncated = true;
      break;
    }
  }
  if (input.endpoints.length > MAX_ENDPOINTS) {
    result.truncated = true;
  }

  appendDifferences(input, result);
  fitToByteLimit(result, maxBytes);

  return result;
}

function appendDifferences(
  input: VerificationDiagnostics,
  result: CompactFailureDiagnostics,
): void {
  const groupResponses = new Map<number, string>();
  let comparedBytes = 0;
  for (const endpoint of input.endpoints.slice(0, MAX_ENDPOINTS)) {
    if (endpoint.group !== undefined && endpoint.normalized !== undefined) {
      if (endpoint.normalized.length > MAX_COMPARISON_INPUT_BYTES) {
        result.truncated = true;
        continue;
      }
      const normalizedBytes = Buffer.byteLength(endpoint.normalized);
      if (comparedBytes + normalizedBytes > MAX_COMPARISON_INPUT_BYTES) {
        result.truncated = true;
        continue;
      }
      comparedBytes += normalizedBytes;
      groupResponses.set(
        endpoint.group,
        groupResponses.get(endpoint.group) ?? endpoint.normalized,
      );
    }
  }

  const orderedGroups = [...groupResponses.keys()].sort((a, b) => a - b);
  const baselineGroup = orderedGroups[0];
  if (baselineGroup === undefined) {
    return;
  }

  const baselineText = groupResponses.get(baselineGroup);
  if (baselineText === undefined) {
    return;
  }
  let baseline: unknown;
  try {
    baseline = JSON.parse(baselineText);
  } catch {
    result.truncated = true;
    return;
  }

  let visited = 0;
  for (const group of orderedGroups.slice(1)) {
    const responseText = groupResponses.get(group);
    if (responseText === undefined) {
      continue;
    }
    let response: unknown;
    try {
      response = JSON.parse(responseText);
    } catch {
      result.truncated = true;
      continue;
    }

    const stack = [{ left: baseline, right: response, path: '$' }];
    while (stack.length > 0) {
      if (++visited > MAX_VISITED_NODES) {
        result.truncated = true;
        return;
      }
      if (result.differences.length >= MAX_DIFFERENCES) {
        result.truncated = true;
        return;
      }
      const current = stack.pop();
      if (!current) {
        break;
      }
      const { left, right, path } = current;
      if (left === right) {
        continue;
      }

      const bothArrays = Array.isArray(left) && Array.isArray(right);
      const bothObjects =
        left !== null &&
        right !== null &&
        typeof left === 'object' &&
        typeof right === 'object' &&
        !Array.isArray(left) &&
        !Array.isArray(right);
      if (bothArrays || bothObjects) {
        const leftObject = left as Record<string, unknown>;
        const rightObject = right as Record<string, unknown>;
        const keys = [
          ...new Set([...Object.keys(leftObject), ...Object.keys(rightObject)]),
        ]
          .sort()
          .reverse();
        for (const key of keys) {
          stack.push({
            left: Object.prototype.hasOwnProperty.call(leftObject, key)
              ? leftObject[key]
              : undefined,
            right: Object.prototype.hasOwnProperty.call(rightObject, key)
              ? rightObject[key]
              : undefined,
            path: bothArrays
              ? `${path}[${key}]`
              : `${path}[${JSON.stringify(key)}]`,
          });
        }
        continue;
      }

      if (path === '$') {
        result.differences.push({
          group,
          path,
          baseline: Array.isArray(left) ? '[array]' : `[${typeof left}]`,
          value: Array.isArray(right) ? '[array]' : `[${typeof right}]`,
        });
        result.truncated = true;
        continue;
      }

      const compactPath = compactText(path, MAX_FIELD_BYTES);
      const compactBaseline = compactText(
        differenceValue(left),
        MAX_FIELD_BYTES,
      );
      const compactValue = compactText(differenceValue(right), MAX_FIELD_BYTES);
      result.differences.push({
        group,
        path: compactPath.text,
        baseline: compactBaseline.text,
        value: compactValue.text,
      });
      if (
        compactPath.truncated ||
        compactBaseline.truncated ||
        compactValue.truncated
      ) {
        result.truncated = true;
      }
    }
  }
}

function differenceValue(value: unknown): string {
  return value === undefined
    ? '(missing)'
    : (JSON.stringify(value) ?? '(missing)');
}

function compactText(
  value: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  if (value.length <= maxBytes && Buffer.byteLength(value) <= maxBytes) {
    return { text: value, truncated: false };
  }

  const prefixLimit = maxBytes - Buffer.byteLength(TRUNCATION_MARKER);
  let prefix = '';
  for (const character of value.slice(0, prefixLimit)) {
    if (
      Buffer.byteLength(prefix) + Buffer.byteLength(character) >
      prefixLimit
    ) {
      break;
    }
    prefix += character;
  }
  return { text: `${prefix}${TRUNCATION_MARKER}`, truncated: true };
}

function fitToByteLimit(
  result: CompactFailureDiagnostics,
  maxBytes: number,
): void {
  while (Buffer.byteLength(JSON.stringify(result)) > maxBytes) {
    result.truncated = true;
    if (result.differences.length > 0) {
      result.differences.pop();
      continue;
    }
    if (result.endpoints.length > 0) {
      result.endpoints.pop();
      continue;
    }
    if (result.excludedPaths?.length) {
      result.excludedPaths.pop();
      continue;
    }
    if (result.omitted) {
      delete result.omitted;
      continue;
    }
    throw new RangeError(
      'Failure diagnostic metadata exceeds the 16 KiB limit',
    );
  }
}
