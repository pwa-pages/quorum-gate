import type { ExecutionResult, ProviderExecution } from './playground-session';

const VALUE_LIMIT = 160;

export function digestText(value: string): string {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= BigInt(value.charCodeAt(index));
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return `fnv1a64-utf16:${hash.toString(16).padStart(16, '0')}`;
}

export function canonical(value: unknown): string {
  return JSON.stringify(value);
}

export function boundedValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return value.length > VALUE_LIMIT
      ? `${value.slice(0, VALUE_LIMIT)}…`
      : value;
  }
  if (Array.isArray(value)) {
    return {
      type: 'array',
      length: value.length,
      sample: value.slice(0, 3).map(boundedValue),
    };
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    const preview: Record<string, unknown> = {};
    for (const key of keys.slice(0, 12)) {
      preview[key] = boundedValue(record[key]);
    }
    return {
      type: 'object',
      fields: keys.length,
      preview,
      ...(keys.length > 12 ? { truncatedFields: keys.length - 12 } : {}),
    };
  }
  return value;
}

function jsonType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function parseRpcResponse(rawResponse: string): unknown {
  try {
    const parsed = JSON.parse(rawResponse) as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(parsed, 'result')) {
      return parsed['result'];
    }
  } catch {
    // Non-JSON strings are represented by the existing execution outcome.
  }
  return rawResponse;
}

interface StructureNode {
  types: Set<string>;
  presentProviders: Set<string>;
  arrayLengths: Record<string, number[]>;
  representativeValues: unknown[];
  nullable: boolean;
}

export function analyzeStructure(
  result: ExecutionResult,
): Record<string, unknown> {
  const nodes = new Map<string, StructureNode>();
  const successfulProviders = new Set<string>();

  const ensure = (path: string): StructureNode => {
    let node = nodes.get(path);
    if (!node) {
      node = {
        types: new Set(),
        presentProviders: new Set(),
        arrayLengths: {},
        representativeValues: [],
        nullable: false,
      };
      nodes.set(path, node);
    }
    return node;
  };

  const visit = (value: unknown, path: string, providerId: string) => {
    const node = ensure(path);
    const type = jsonType(value);
    node.types.add(type);
    node.presentProviders.add(providerId);
    if (value === null) {
      node.nullable = true;
    }

    if (node.representativeValues.length < 3) {
      const compact = boundedValue(value);
      if (
        !node.representativeValues.some(
          (item) => canonical(item) === canonical(compact),
        )
      ) {
        node.representativeValues.push(compact);
      }
    }

    if (Array.isArray(value)) {
      node.arrayLengths[providerId] = [
        ...(node.arrayLengths[providerId] ?? []),
        value.length,
      ];
      for (const item of value) {
        visit(item, `${path}[*]`, providerId);
      }
      return;
    }
    if (value !== null && typeof value === 'object') {
      const record = value as Record<string, unknown>;
      for (const [key, child] of Object.entries(record)) {
        visit(child, `${path}[${JSON.stringify(key)}]`, providerId);
      }
    }
  };

  for (const outcome of result.providerOutcomes) {
    if (outcome.status === 'success' || outcome.status === 'null-result') {
      successfulProviders.add(outcome.providerId);
      visit(parseRpcResponse(outcome.rawResponse), '$', outcome.providerId);
    }
  }

  const fields = [...nodes.entries()]
    .map(([path, node]) => {
      const missingProviders = [...successfulProviders].filter(
        (providerId) => !node.presentProviders.has(providerId),
      );
      const providers = [...node.presentProviders].sort();
      return {
        path,
        types: [...node.types].sort(),
        ...(node.nullable ? { nullable: true } : {}),
        providers,
        ...(missingProviders.length ? { missingProviders } : {}),
        ...(Object.keys(node.arrayLengths).length
          ? { arrayLengths: node.arrayLengths }
          : {}),
        ...(node.representativeValues.length
          ? { representativeValues: node.representativeValues }
          : {}),
        ...(node.types.size > 1 ? { mixedTypes: true } : {}),
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  return { successfulProviderCount: successfulProviders.size, fields };
}

export function getJsonRpcError(
  outcome: ProviderExecution,
): Record<string, unknown> | undefined {
  if (outcome.status !== 'json-rpc-error') {
    return undefined;
  }
  try {
    const parsed = JSON.parse(outcome.rawResponse) as { error?: unknown };
    if (parsed.error && typeof parsed.error === 'object') {
      const error = parsed.error as Record<string, unknown>;
      return {
        code: typeof error['code'] === 'number' ? error['code'] : null,
        message: typeof error['message'] === 'string' ? error['message'] : null,
        ...(error['data'] !== undefined
          ? { data: boundedValue(error['data']) }
          : {}),
      };
    }
  } catch {
    return undefined;
  }
  return undefined;
}
