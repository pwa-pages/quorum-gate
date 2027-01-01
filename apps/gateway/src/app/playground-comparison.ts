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

export function compareJsonSummary(
  leftText: string,
  rightText: string,
  identityKey?: (path: string) => string | undefined,
): { differences: Array<{ path: string; baseline: string; value: string }>; truncated: boolean } {
  const left = parseComparisonJson(leftText);
  const right = parseComparisonJson(rightText);
  const queue: Array<{ path: string; left?: ComparisonValue; right?: ComparisonValue }> = [
    { path: '$', left, right },
  ];
  const differences: Array<{ path: string; baseline: string; value: string; priority: number }> = [];
  let visited = 0;
  let next = 0;
  let truncated = false;
  const add = (path: string, a: string, b: string, priority: number) => {
    differences.push({ path, baseline: a, value: b, priority });
  };
  while (next < queue.length) {
    if (++visited > 10000 || differences.length >= 100) {
      truncated = true;
      break;
    }
    const current = queue[next++];
    if (!current) {break;}
    const { path, left: a, right: b } = current;
    if (!a || !b || a.kind !== b.kind) {
      add(path, formatComparisonValue(a), formatComparisonValue(b), 2);
      continue;
    }
    if (a.kind === 'object' && b.kind === 'object') {
      const key = identityKey?.(path);
      const aId = key ? a.value.get(key) : undefined;
      const bId = key ? b.value.get(key) : undefined;
      if (key && aId?.kind === 'string' && bId?.kind === 'string' && aId.value !== bId.value) {
        add(`${path}[${JSON.stringify(key)}]`, formatComparisonValue(aId), formatComparisonValue(bId), 0);
        continue;
      }
      const keys = [...new Set([...a.value.keys(), ...b.value.keys()])];
      const shared = keys.filter((item) => a.value.has(item) && b.value.has(item)).length;
      if (keys.length >= 4 && shared * 3 < keys.length) {
        add(path, `{keys: ${[...a.value.keys()].slice(0, 3).join(', ')}}`,
          `{keys: ${[...b.value.keys()].slice(0, 3).join(', ')}}`, 2);
        continue;
      }
      keys.sort((x, y) => Number(!/^(id|.*id|height|hash|number)$/i.test(x)) -
        Number(!/^(id|.*id|height|hash|number)$/i.test(y)) || x.localeCompare(y));
      const remaining = Math.max(0, 10000 - visited - (queue.length - next));
      if (keys.length > remaining) {truncated = true;}
      for (const item of keys.slice(0, remaining)) {
        queue.push({ path: `${path}[${JSON.stringify(item)}]`, left: a.value.get(item), right: b.value.get(item) });
      }
    } else if (a.kind === 'array' && b.kind === 'array') {
      if (a.value.length !== b.value.length) {
        add(`${path}.length`, String(a.value.length), String(b.value.length), 0);
      }
      const length = Math.max(a.value.length, b.value.length);
      const remaining = Math.max(0, 10000 - visited - (queue.length - next));
      if (length > remaining) {truncated = true;}
      for (let index = 0; index < Math.min(length, remaining); index++) {
        queue.push({ path: `${path}[${index}]`, left: a.value[index], right: b.value[index] });
      }
    } else if (a.value !== b.value) {
      const priority = a.kind === 'number' || /(?:id|hash|height|number)"\]$/i.test(path) ? 0 : 1;
      add(path, formatComparisonValue(a), formatComparisonValue(b), priority);
    }
  }
  differences.sort((a, b) => a.priority - b.priority ||
    (a.baseline.length + a.value.length) - (b.baseline.length + b.value.length) || a.path.localeCompare(b.path));
  return { differences: differences.map(({ path, baseline, value }) => ({ path, baseline, value })), truncated };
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
