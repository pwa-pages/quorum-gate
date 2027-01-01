import { parseTree, type Node as JsonNode, type ParseError } from 'jsonc-parser';

export const JSON_CHILD_LIMIT = 200;

export interface JsonLine {
  path: string;
  depth: number;
  label: string;
  kind: 'object' | 'array' | 'string' | 'number' | 'literal' | 'more';
  text: string;
  open?: boolean;
}

/** Strictly parses JSON without converting number tokens, or returns undefined. */
export function parseJson(text: string): JsonNode | undefined {
  const errors: ParseError[] = [];
  try {
    const root = parseTree(text, errors, { disallowComments: true });
    return errors.length === 0 ? root : undefined;
  } catch {
    return undefined;
  }
}

function source(node: JsonNode, text: string): string {
  return text.slice(node.offset, node.offset + node.length);
}

function children(node: JsonNode, path: string): Array<{ label: string; path: string; node: JsonNode }> {
  if (node.type === 'array') {
    return (node.children ?? []).map((child, index) => ({
      label: String(index), path: `${path}[${index}]`, node: child,
    }));
  }
  return (node.children ?? []).flatMap((property) => {
    const [key, value] = property.children ?? [];
    return key && value
      ? [{ label: String(key.value), path: `${path}[${JSON.stringify(key.value)}]`, node: value }]
      : [];
  });
}

export function jsonLines(
  root: JsonNode,
  text: string,
  toggled: ReadonlyMap<string, boolean>,
  limits: ReadonlyMap<string, number>,
  focusPath = '',
): JsonLine[] {
  const lines: JsonLine[] = [];
  const visit = (node: JsonNode, path: string, label: string, depth: number) => {
    if (node.type !== 'object' && node.type !== 'array') {
      let kind: JsonLine['kind'] = 'literal';
      if (node.type === 'string' || node.type === 'number') {
        kind = node.type;
      }
      lines.push({ path, depth, label, kind, text: source(node, text) });
      return;
    }
    const items = children(node, path);
    const onFocus = focusPath.startsWith(`${path}[`);
    const open = toggled.get(path) ?? (depth < 2 || onFocus);
    const brackets = node.type === 'array' ? ['[', ']'] : ['{', '}'];
    lines.push({
      path, depth, label, kind: node.type, open,
      text: `${brackets[0]} ${items.length} ${brackets[1]}`,
    });
    if (!open) {
      return;
    }
    const focused = onFocus
      ? items.findIndex((item) => focusPath === item.path || focusPath.startsWith(`${item.path}[`))
      : -1;
    const limit = Math.max(limits.get(path) ?? JSON_CHILD_LIMIT, focused + 1);
    for (const item of items.slice(0, limit)) {
      visit(item.node, item.path, item.label, depth + 1);
    }
    if (items.length > limit) {
      lines.push({
        path, depth: depth + 1, label: '', kind: 'more',
        text: `Show more (${items.length - limit} of ${items.length} not yet displayed)`,
      });
    }
  };
  visit(root, '$', '', 0);
  return lines;
}

function canonical(node: JsonNode, text: string): string {
  if (node.type === 'object') {
    return `{${children(node, '')
      .sort((a, b) => (a.label < b.label ? -1 : Number(a.label > b.label)))
      .map((item) => `${JSON.stringify(item.label)}:${canonical(item.node, text)}`)
      .join(',')}}`;
  }
  if (node.type === 'array') {
    return `[${(node.children ?? []).map((child) => canonical(child, text)).join(',')}]`;
  }
  return node.type === 'string' ? JSON.stringify(node.value) : source(node, text);
}

/** True only when normalization changed content, not merely key order or whitespace. */
export function normalizationChanged(raw: string, normalized: string | undefined): boolean {
  if (normalized === undefined) {
    return false;
  }
  // REST comparison documents are prefixed with the HTTP status.
  const document = normalized.replace(/^\d{3}:/, '');
  const left = parseJson(raw);
  const right = parseJson(document);
  if (!left || !right) {
    return raw !== document;
  }
  return canonical(left, raw) !== canonical(right, document);
}

/** Returns the original source text of a comparison path such as $["result"][0]. */
export function extractJsonValue(text: string, path: string): string | undefined {
  let node = parseJson(text);
  for (const [segment] of path.matchAll(/\["(?:\\.|[^"\\])*"\]|\[\d+\]/g)) {
    if (!node) {
      return undefined;
    }
    const key = JSON.parse(segment.slice(1, -1)) as string | number;
    node = typeof key === 'number'
      ? node.children?.[key]
      : children(node, '').find((item) => item.label === key)?.node;
  }
  return node ? source(node, text) : undefined;
}
