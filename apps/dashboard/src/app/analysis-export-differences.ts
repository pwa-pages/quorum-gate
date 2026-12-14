type JsonRecord = Record<string, unknown>;

const ARRAY_INDEX = /\[\d+\]/g;
export const MAX_EXACT_DIFFERENCES_PER_GROUP = 3;

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function canonical(value: unknown): string {
  return JSON.stringify(value);
}

function valueType(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'array';
  }
  return typeof value;
}

function classifyDifference(values: JsonRecord): string[] {
  const types = new Set<string>();
  const distinctValues = new Set<string>();
  let hasMissing = false;
  for (const value of Object.values(values)) {
    if (value === '(missing)') {
      hasMissing = true;
      continue;
    }
    distinctValues.add(canonical(value));
    if (value !== null && typeof value === 'object') {
      const description = record(value);
      types.add(
        String(description['jsonType'] ?? description['type'] ?? 'object'),
      );
      continue;
    }
    if (typeof value !== 'string') {
      types.add(valueType(value));
      continue;
    }
    try {
      types.add(valueType(JSON.parse(value)));
    } catch {
      types.add('string');
    }
  }
  const kinds: string[] = [];
  if (hasMissing) {
    kinds.push('missing-field');
  }
  if (types.size > 1) {
    kinds.push('type');
  }
  if (types.size <= 1 && distinctValues.size > 1) {
    kinds.push('value');
  }
  return kinds;
}

export function compactDifferences(
  differences: unknown,
  truncated: boolean,
  providerRefs: Map<string, string>,
): JsonRecord {
  const rows = Array.isArray(differences) ? differences.map(record) : [];
  const groups = new Map<string, JsonRecord>();

  for (const difference of rows) {
    const path = String(difference['path'] ?? '$');
    const wildcardPath = path.replace(ARRAY_INDEX, '[*]');
    const values = Object.fromEntries(
      Object.entries(record(difference['providers'])).map(
        ([providerId, value]) => [
          providerRefs.get(providerId) ?? providerId,
          value,
        ],
      ),
    );
    let group = groups.get(wildcardPath);
    if (!group) {
      group = {
        path: wildcardPath,
        occurrenceCount: 0,
        kinds: new Set<string>(),
        providerIds: new Set<string>(),
        examples: [],
      };
      groups.set(wildcardPath, group);
    }
    group['occurrenceCount'] = Number(group['occurrenceCount']) + 1;
    for (const kind of classifyDifference(values)) {
      (group['kinds'] as Set<string>).add(kind);
    }
    for (const providerId of Object.keys(values)) {
      (group['providerIds'] as Set<string>).add(providerId);
    }
    if (
      (group['examples'] as unknown[]).length < MAX_EXACT_DIFFERENCES_PER_GROUP
    ) {
      (group['examples'] as unknown[]).push({
        path,
        providers: values,
      });
    }
  }

  const compactGroups = [...groups.values()].map((group) => {
    const occurrenceCount = Number(group['occurrenceCount']);
    const examples = group['examples'] as unknown[];
    return {
      path: group['path'],
      kinds: [...(group['kinds'] as Set<string>)].sort(),
      occurrenceCount,
      providerIds: [...(group['providerIds'] as Set<string>)].sort(),
      examples,
      omittedOccurrences: Math.max(0, occurrenceCount - examples.length),
    };
  });
  const representedDetails = compactGroups.reduce(
    (total, group) => total + group.examples.length,
    0,
  );
  const totalDifferences = rows.length;
  const omittedDetails = totalDifferences - representedDetails;

  return {
    totalDifferences,
    countIsLowerBound: truncated,
    groupCount: compactGroups.length,
    representedDetails,
    omittedDetails,
    truncated: truncated || omittedDetails > 0,
    groups: compactGroups,
  };
}
