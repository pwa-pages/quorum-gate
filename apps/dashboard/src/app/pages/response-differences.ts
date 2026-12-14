import type { VerificationDiagnostics } from '@quorum-gate/shared-types';

export interface ResponseDifference {
  group: number;
  path: string;
  baseline: string;
  value: string;
}

export interface CompactDiagnosticDocument {
  format: 'quorumgate-compact-v1';
  endpoints: VerificationDiagnostics['endpoints'];
  differences: ResponseDifference[];
  payloadsOmitted: true;
  truncated: boolean;
}

export function responseDifferences(
  diagnostics: VerificationDiagnostics | CompactDiagnosticDocument,
): {
  differences: ResponseDifference[];
  truncated: boolean;
  unavailableGroups: number[];
} {
  if ('format' in diagnostics && diagnostics.format === 'quorumgate-compact-v1') {
    return {
      differences: diagnostics.differences,
      truncated: diagnostics.truncated,
      unavailableGroups: [],
    };
  }

  const groups = new Map<number, string>();
  const allGroups = new Set<number>();
  for (const endpoint of diagnostics.endpoints) {
    if (endpoint.group === undefined) {
      continue;
    }
    allGroups.add(endpoint.group);
    if (endpoint.normalized !== undefined && !groups.has(endpoint.group)) {
      groups.set(endpoint.group, endpoint.normalized);
    }
  }
  const ordered = [...allGroups].sort((a, b) => a - b);
  const unavailableGroups = ordered.filter((group) => !groups.has(group));
  const differences: ResponseDifference[] = [];
  let truncated = false;
  let visited = 0;
  const baseline = ordered[0];
  const baselineText = baseline === undefined ? undefined : groups.get(baseline);
  if (baselineText === undefined) {
    return { differences, truncated, unavailableGroups };
  }
  for (const group of ordered.slice(1)) {
    const text = groups.get(group);
    if (text === undefined) {
      continue;
    }
    const stack: Array<{ left: unknown; right: unknown; path: string }> = [
      { left: JSON.parse(baselineText), right: JSON.parse(text), path: '$' },
    ];
    while (stack.length) {
      if (++visited > 10000 || differences.length >= 100) {
        truncated = true;
        break;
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
      const bothObjects = left !== null && right !== null &&
        typeof left === 'object' && typeof right === 'object' &&
        !Array.isArray(left) && !Array.isArray(right);
      if (bothArrays || bothObjects) {
        const a = left as Record<string, unknown>;
        const b = right as Record<string, unknown>;
        const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort().reverse();
        for (const key of keys) {
          stack.push({
            left: Object.prototype.hasOwnProperty.call(a, key) ? a[key] : undefined,
            right: Object.prototype.hasOwnProperty.call(b, key) ? b[key] : undefined,
            path: bothArrays ? `${path}[${key}]` : `${path}[${JSON.stringify(key)}]`,
          });
        }
      } else {
        differences.push({
          group,
          path,
          baseline: left === undefined ? '(missing)' : JSON.stringify(left),
          value: right === undefined ? '(missing)' : JSON.stringify(right),
        });
      }
    }
    if (truncated) {
      break;
    }
  }
  return { differences, truncated, unavailableGroups };
}
