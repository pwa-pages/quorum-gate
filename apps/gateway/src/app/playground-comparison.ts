import {
  parseTree,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser';

export interface JsonDifference {
  path: string;
  values: Record<string, string>;
}

type ComparisonValue =
  | { kind: 'object'; value: Map<string, ComparisonValue> }
  | { kind: 'array'; value: ComparisonValue[] }
  | { kind: 'number'; value: string }
  | { kind: 'string' | 'boolean' | 'null'; value: string };

export function compareJsonDocuments(
  documents: Array<{ providerId: string; text: string }>,
): { differences: JsonDifference[]; truncated: boolean } {
  const parsed: Array<{ providerId: string; value: ComparisonValue }> = [];
  for (const document of documents) {
    try {
      parsed.push({
        providerId: document.providerId,
        value: parseComparisonJson(document.text),
      });
    } catch {
      continue;
    }
  }
  if (parsed.length < 2) {
    return { differences: [], truncated: false };
  }

  const differences: JsonDifference[] = [];
  let visited = 0;
  const stack: Array<{
    path: string;
    nodes: Array<{ providerId: string; value?: ComparisonValue }>;
  }> = [{ path: '$', nodes: parsed }];
  while (stack.length > 0) {
    if (visited++ >= 10000 || differences.length >= 100) {
      return { differences, truncated: true };
    }
    const current = stack.pop();
    if (!current) {
      break;
    }

    const values = current.nodes.map((node) => node.value);
    if (values.every((value) => comparisonValuesEqual(values[0], value))) {
      continue;
    }

    if (values.every((value) => value?.kind === 'object')) {
      const keys = new Set<string>();
      for (const value of values) {
        if (value?.kind === 'object') {
          for (const key of value.value.keys()) {
            keys.add(key);
          }
        }
      }
      for (const key of [...keys].sort().reverse()) {
        stack.push({
          path: `${current.path}[${JSON.stringify(key)}]`,
          nodes: current.nodes.map((node) => ({
            providerId: node.providerId,
            value:
              node.value?.kind === 'object'
                ? node.value.value.get(key)
                : undefined,
          })),
        });
      }
      continue;
    }
    if (values.every((value) => value?.kind === 'array')) {
      const maxLength = Math.max(
        ...values.map((value) =>
          value?.kind === 'array' ? value.value.length : 0,
        ),
      );
      for (let index = maxLength - 1; index >= 0; index--) {
        stack.push({
          path: `${current.path}[${index}]`,
          nodes: current.nodes.map((node) => ({
            providerId: node.providerId,
            value:
              node.value?.kind === 'array'
                ? node.value.value[index]
                : undefined,
          })),
        });
      }
      continue;
    }
    differences.push({
      path: current.path,
      values: Object.fromEntries(
        current.nodes.map((node) => [
          node.providerId,
          formatComparisonValue(node.value),
        ]),
      ),
    });
  }
  return { differences, truncated: false };
}

function comparisonValuesEqual(
  left: ComparisonValue | undefined,
  right: ComparisonValue | undefined,
): boolean {
  if (!left || !right) {
    return left === right;
  }
  if (left.kind !== right.kind) {
    return false;
  }
  if (left.kind === 'object' && right.kind === 'object') {
    return (
      left.value.size === right.value.size &&
      [...left.value.keys()].every(
        (key) =>
          right.value.has(key) &&
          comparisonValuesEqual(left.value.get(key), right.value.get(key)),
      )
    );
  }
  if (left.kind === 'array' && right.kind === 'array') {
    return (
      left.value.length === right.value.length &&
      left.value.every((value, index) =>
        comparisonValuesEqual(value, right.value[index]),
      )
    );
  }
  return left.value === right.value;
}

function formatComparisonValue(value?: ComparisonValue): string {
  if (!value) {
    return '(missing)';
  }
  if (value.kind === 'object') {
    return '{…}';
  }
  if (value.kind === 'array') {
    return '[…]';
  }
  return value.kind === 'string' ? JSON.stringify(value.value) : value.value;
}

function parseComparisonJson(text: string): ComparisonValue {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    allowTrailingComma: false,
    disallowComments: true,
    allowEmptyContent: false,
  });
  if (!root || errors.length > 0) {
    throw new SyntaxError('Malformed JSON response');
  }
  return comparisonNodeValue(root, text);
}

function comparisonNodeValue(node: JsonNode, text: string): ComparisonValue {
  if (node.type === 'object') {
    const entries = new Map<string, ComparisonValue>();
    for (const property of node.children ?? []) {
      const [keyNode, valueNode] = property.children ?? [];
      if (keyNode?.type === 'string' && valueNode) {
        entries.set(
          String(keyNode.value),
          comparisonNodeValue(valueNode, text),
        );
      }
    }
    return { kind: 'object', value: entries };
  }
  if (node.type === 'array') {
    return {
      kind: 'array',
      value: (node.children ?? []).map((child) =>
        comparisonNodeValue(child, text),
      ),
    };
  }
  if (node.type === 'number') {
    return {
      kind: 'number',
      value: text.slice(node.offset, node.offset + node.length),
    };
  }
  if (node.type === 'string') {
    return { kind: 'string', value: String(node.value) };
  }
  if (node.type === 'boolean') {
    return { kind: 'boolean', value: String(node.value) };
  }
  return { kind: 'null', value: 'null' };
}
