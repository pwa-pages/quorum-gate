import type { VerificationDiagnostics } from '@quorum-gate/shared-types';
import { parseTree, type Node, type ParseError } from 'jsonc-parser';

export interface ResponseDifference {
  group: number;
  path: string;
  baseline: string;
  value: string;
}

export interface CompactDiagnosticDocument {
  format: 'quorumgate-compact-v1';
  baselineGroup?: number;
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

  if ('structuralDifferences' in diagnostics && diagnostics.structuralDifferences) {
    return {
      differences: diagnostics.structuralDifferences.differences,
      truncated: diagnostics.structuralDifferences.truncated,
      unavailableGroups: [],
    };
  }

  const groups = new Map<number, { text: string; root: Node }>();
  const allGroups = new Set<number>();
  for (const endpoint of diagnostics.endpoints) {
    if (endpoint.group === undefined) {
      continue;
    }
    allGroups.add(endpoint.group);
    if (endpoint.normalized !== undefined && !groups.has(endpoint.group)) {
      const errors: ParseError[] = [];
      const root = parseTree(endpoint.normalized, errors, {
        disallowComments: true,
        allowTrailingComma: false,
      });
      if (root && !errors.length) {
        groups.set(endpoint.group, { text: endpoint.normalized, root });
      }
    }
  }
  const ordered = [...allGroups].sort((a, b) => a - b);
  const unavailableGroups = ordered.filter((group) => !groups.has(group));
  const differences: ResponseDifference[] = [];
  let truncated = false;
  let visited = 0;
  const baseline = ordered[0];
  const baselineDocument = baseline === undefined ? undefined : groups.get(baseline);
  if (baselineDocument === undefined) {
    return { differences, truncated, unavailableGroups };
  }
  for (const group of ordered.slice(1)) {
    const document = groups.get(group);
    if (document === undefined) {
      continue;
    }
    const stack: Array<{ left: Node | undefined; right: Node | undefined; path: string }> = [
      { left: baselineDocument.root, right: document.root, path: '$' },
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
      const bothArrays = left?.type === 'array' && right?.type === 'array';
      const bothObjects = left?.type === 'object' && right?.type === 'object';
      if (bothArrays || bothObjects) {
        const children = (node: Node): Map<string, Node> => {
          if (node.type === 'array') {
            return new Map((node.children ?? []).map((child, index) => [String(index), child]));
          }
          const properties = new Map<string, Node>();
          for (const property of node.children ?? []) {
            const [key, value] = property.children ?? [];
            if (key && value) {
              properties.set(String(key.value), value);
            }
          }
          return properties;
        };
        const a = children(left);
        const b = children(right);
        const keys = [...new Set([...a.keys(), ...b.keys()])].sort().reverse();
        for (const key of keys) {
          stack.push({
            left: a.get(key),
            right: b.get(key),
            path: bothArrays ? `${path}[${key}]` : `${path}[${JSON.stringify(key)}]`,
          });
        }
      } else {
        const value = (node: Node | undefined, text: string): string => {
          if (!node) {
            return '(missing)';
          }
          return node.type === 'string'
            ? JSON.stringify(node.value)
            : text.slice(node.offset, node.offset + node.length);
        };
        const baselineValue = value(left, baselineDocument.text);
        const groupValue = value(right, document.text);
        if (left?.type !== right?.type || baselineValue !== groupValue) {
          differences.push({ group, path, baseline: baselineValue, value: groupValue });
        }
      }
    }
    if (truncated) {
      break;
    }
  }
  return { differences, truncated, unavailableGroups };
}
