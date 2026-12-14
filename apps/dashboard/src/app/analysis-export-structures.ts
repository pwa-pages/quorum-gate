type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function isNonEmptyContainer(value: unknown): boolean {
  if (value === null || typeof value !== 'object') {
    return false;
  }
  const description = record(value);
  if (description['type'] === 'object') {
    return Number(description['fields'] ?? 0) > 0;
  }
  if (description['type'] === 'array') {
    return Number(description['length'] ?? 0) > 0;
  }
  if (
    description['type'] === 'string' ||
    description['type'] === 'number' ||
    description['type'] === 'boolean' ||
    description['type'] === 'null'
  ) {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  return Object.keys(value).length > 0;
}

export function compactStructure(
  value: unknown,
  providerRefs: Map<string, string>,
): JsonRecord {
  const structure = record(value);
  const fields = Array.isArray(structure['fields'])
    ? structure['fields'].map((field) => ({ ...record(field) }))
    : [];

  for (const field of fields) {
    for (const key of ['providers', 'missingProviders']) {
      if (Array.isArray(field[key])) {
        field[key] = (field[key] as unknown[]).map(
          (providerId) =>
            providerRefs.get(String(providerId)) ?? String(providerId),
        );
      }
    }

    const arrayLengths = record(field['arrayLengths']);
    if (Object.keys(arrayLengths).length > 0) {
      field['arrayLengths'] = Object.fromEntries(
        Object.entries(arrayLengths).map(([providerId, lengths]) => [
          providerRefs.get(providerId) ?? providerId,
          lengths,
        ]),
      );
    }

    const path = String(field['path'] ?? '');
    const hasChildren = fields.some((candidate) => {
      const childPath = String(candidate['path'] ?? '');
      return childPath !== path && childPath.startsWith(path);
    });
    const values = Array.isArray(field['representativeValues'])
      ? field['representativeValues']
      : [];
    if (hasChildren) {
      delete field['representativeValues'];
    } else {
      const retained = values.filter(
        (candidate) => !isNonEmptyContainer(candidate),
      );
      if (retained.length > 0) {
        field['representativeValues'] = retained;
      } else {
        delete field['representativeValues'];
      }
    }
  }

  return {
    successfulProviderCount: structure['successfulProviderCount'],
    fields,
  };
}
