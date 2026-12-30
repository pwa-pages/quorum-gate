import {
  applyEdits,
  getNodeValue,
  modify,
  parseTree,
  printParseErrorCode,
  type Node as JsonNode,
  type ParseError,
} from 'jsonc-parser';

export type JsonPathSegment = string | number;
export type JsonPath = JsonPathSegment[];
export type JsonNormalizationRule = {
  path: JsonPath;
  replacement: unknown;
};

function assertValidJson(text: string): JsonNode {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    allowTrailingComma: false,
    disallowComments: true,
    allowEmptyContent: false,
  });
  if (!root || errors.length > 0) {
    const error = errors[0];
    throw new SyntaxError(
      error
        ? `Invalid JSON at offset ${error.offset}: ${printParseErrorCode(error.error)}`
        : 'Invalid or empty JSON document',
    );
  }

  validateNode(root, text);
  return root;
}

function validateNode(node: JsonNode, text: string): void {
  if (node.type === 'number') {
    const token = text.slice(node.offset, node.offset + node.length);
    if (!isExactSafeInteger(token)) {
      throw new RangeError(`JSON number at offset ${node.offset} is not a safe integer`);
    }
  }

  if (node.type === 'object') {
    const keys = new Set<string>();
    for (const property of node.children ?? []) {
      const keyNode = property.children?.[0];
      if (!keyNode || keyNode.type !== 'string') {
        throw new SyntaxError(`Invalid object key at offset ${property.offset}`);
      }
      const key = String(keyNode.value);
      if (keys.has(key)) {
        throw new SyntaxError(`Duplicate JSON object key "${key}"`);
      }
      keys.add(key);
      for (const child of property.children?.slice(1) ?? []) {
        validateNode(child, text);
      }
    }
    return;
  }

  for (const child of node.children ?? []) {
    validateNode(child, text);
  }
}

function isExactSafeInteger(token: string): boolean {
  const [mantissa, exponent = '0'] = token.toLowerCase().replace(/^-/, '').split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  let digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) {
    return true;
  }
  const trailingZeros = digits.match(/0+$/)?.[0].length ?? 0;
  if (trailingZeros) {
    digits = digits.slice(0, -trailingZeros);
  }
  const power = Number(exponent) - fraction.length + trailingZeros;
  if (!Number.isSafeInteger(power) || power < 0 || digits.length + power > 16) {
    return false;
  }
  const integer = digits.padEnd(digits.length + power, '0');
  return integer.length < 16 || integer <= '9007199254740991';
}

export function parseStrictJson(text: string): unknown {
  return getNodeValue(assertValidJson(text));
}

export function traverseJsonTree(
  root: JsonNode,
  visit: (node: JsonNode, path: JsonPath) => void,
  path: JsonPath = [],
): void {
  visit(root, path);
  if (root.type === 'object') {
    for (const property of root.children ?? []) {
      const key = property.children?.[0];
      const value = property.children?.[1];
      if (key && value) {
        traverseJsonTree(value, visit, [...path, String(key.value)]);
      }
    }
  } else if (root.type === 'array') {
    for (const [index, child] of (root.children ?? []).entries()) {
      traverseJsonTree(child, visit, [...path, index]);
    }
  }
}

export function findJsonTreeNodes(root: JsonNode, path: JsonPath): JsonNode[] {
  const matches: JsonNode[] = [];
  traverseJsonTree(root, (_node, nodePath) => {
    if (nodePath.length === path.length && nodePath.every((part, index) => part === path[index])) {
      matches.push(_node);
    }
  });
  return matches;
}

export function readJsonPath(value: unknown, path: JsonPath): unknown {
  let current = value;
  for (const segment of path) {
    if (Array.isArray(current) && typeof segment === 'number') {
      if (!(segment in current)) {
        return undefined;
      }
      current = current[segment];
    } else if (current !== null && typeof current === 'object' && typeof segment === 'string') {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function isModifiableLocation(parsed: unknown, path: JsonPath): boolean {
  if (path.length === 0) {
    return false;
  }
  const parent = readJsonPath(parsed, path.slice(0, -1));
  const lastSegment = path[path.length - 1];
  if (Array.isArray(parent)) {
    return typeof lastSegment === 'number';
  }
  return parent !== null && typeof parent === 'object' && typeof lastSegment === 'string';
}

export function modifyJsonPath(text: string, path: JsonPath, value: unknown): string {
  assertValidJson(text);
  // A rule's path may not resolve for every document (for example a null
  // block result or a JSON-RPC error response without a "result"). Leave the
  // document unchanged rather than failing to apply an unrelated edit.
  if (!isModifiableLocation(parseStrictJson(text), path)) {
    return text;
  }
  const updated = applyEdits(
    text,
    modify(text, path, value, {
      formattingOptions: { insertSpaces: false, eol: '\n' },
    }),
  );
  assertValidJson(updated);
  return updated;
}

export function normalizeJson(text: string, rules: JsonNormalizationRule[] = []): unknown {
  let parsed = parseStrictJson(text);
  for (const rule of rules) {
    const normalizedText = modifyJsonPath(JSON.stringify(parsed), rule.path, rule.replacement);
    parsed = parseStrictJson(normalizedText);
  }
  return sortObjectKeys(parsed);
}

function sortObjectKeys(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeys);
  }
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compareStrings(left, right))
        .map(([key, child]) => [key, sortObjectKeys(child)]),
    );
  }
  return value;
}

function compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

export function canonicalJson(text: string, rules: JsonNormalizationRule[] = []): string {
  return JSON.stringify(normalizeJson(text, rules));
}

/**
 * Canonicalize JSON while preserving numeric tokens exactly.
 * Unlike parseStrictJson, this accepts integer values outside Number's
 * safe-integer range and never converts them to JavaScript numbers.
 */
export function canonicalLosslessJson(text: string): string {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    allowTrailingComma: false,
    disallowComments: true,
    allowEmptyContent: false,
  });
  if (!root || errors.length > 0) {
    throw new SyntaxError('Malformed JSON document');
  }
  return canonicalLosslessNode(root, text);
}

function canonicalLosslessNode(node: JsonNode, text: string): string {
  if (node.type === 'object') {
    const properties = new Map<string, JsonNode>();
    for (const property of node.children ?? []) {
      const [keyNode, valueNode] = property.children ?? [];
      if (keyNode?.type !== 'string' || !valueNode) {
        throw new SyntaxError('Malformed JSON object');
      }
      const key = String(keyNode.value);
      if (properties.has(key)) {
        throw new SyntaxError(`Duplicate JSON object key "${key}"`);
      }
      properties.set(key, valueNode);
    }
    return `{${[...properties.keys()]
      .sort(compareStrings)
      .map((key) => `${JSON.stringify(key)}:${canonicalLosslessNode(properties.get(key)!, text)}`)
      .join(',')}}`;
  }
  if (node.type === 'array') {
    return `[${(node.children ?? []).map((child) => canonicalLosslessNode(child, text)).join(',')}]`;
  }
  if (node.type === 'number') {
    return text.slice(node.offset, node.offset + node.length);
  }
  if (node.type === 'string') {
    return JSON.stringify(node.value);
  }
  if (node.type === 'boolean') {
    return node.value ? 'true' : 'false';
  }
  if (node.type === 'null') {
    return 'null';
  }
  throw new SyntaxError('Unsupported JSON value');
}

/**
 * Canonicalize a value returned by parseStrictJson without reparsing it.
 * Only object-property removal rules are supported; other rules must use
 * canonicalJson so their text-edit semantics remain unchanged.
 */
export function canonicalValidatedJson(
  value: unknown,
  rules: JsonNormalizationRule[] = [],
): string {
  if (
    rules.some(
      (rule) =>
        rule.replacement !== undefined ||
        rule.path.length === 0 ||
        rule.path.some((segment) => typeof segment !== 'string'),
    )
  ) {
    throw new Error('Unsupported normalization rule for validated JSON');
  }
  const normalized = sortObjectKeys(value);
  for (const rule of rules) {
    const parent = readJsonPath(normalized, rule.path.slice(0, -1));
    const key = rule.path[rule.path.length - 1];
    if (
      parent !== null &&
      typeof parent === 'object' &&
      !Array.isArray(parent) &&
      typeof key === 'string'
    ) {
      delete (parent as Record<string, unknown>)[key];
    }
  }
  return JSON.stringify(normalized);
}

export function jsonStructurallyEqual(
  left: string,
  right: string,
  rules: JsonNormalizationRule[] = [],
): boolean {
  return canonicalJson(left, rules) === canonicalJson(right, rules);
}

export interface QuorumResponse<T> {
  endpointId: string;
  normalized: string;
  original: T;
}

export interface QuorumDecision<T> {
  accepted: boolean;
  original?: T;
  agreeingProviders: number;
  groups: Array<{ endpointIds: string[] }>;
}

export function isValidQuorum(quorum: number, enabledCount: number): boolean {
  return (
    Number.isSafeInteger(enabledCount) &&
    enabledCount > 0 &&
    Number.isSafeInteger(quorum) &&
    quorum > enabledCount / 2 &&
    quorum <= enabledCount
  );
}

export function verifyQuorum<T>(
  responses: QuorumResponse<T>[],
  quorum: number,
  enabledCount: number,
): QuorumDecision<T> {
  const endpointIds = new Set(responses.map((response) => response.endpointId));
  if (
    !isValidQuorum(quorum, enabledCount) ||
    endpointIds.size !== responses.length ||
    responses.length > enabledCount
  ) {
    return { accepted: false, agreeingProviders: 0, groups: [] };
  }
  const grouped = new Map<string, QuorumResponse<T>[]>();
  for (const response of responses) {
    const group = grouped.get(response.normalized) ?? [];
    group.push(response);
    grouped.set(response.normalized, group);
  }
  const groups = [...grouped.values()]
    .map((group) => group.sort((a, b) => compareStrings(a.endpointId, b.endpointId)))
    .sort((a, b) => b.length - a.length || compareStrings(a[0].endpointId, b[0].endpointId));
  const winning = groups.find((group) => group.length >= quorum);
  return {
    accepted: winning !== undefined,
    ...(winning ? { original: winning[0].original } : {}),
    agreeingProviders: groups[0]?.length ?? 0,
    groups: groups.map((group) => ({
      endpointIds: group.map((response) => response.endpointId),
    })),
  };
}
