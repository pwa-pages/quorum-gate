import type { JsonNormalizationRule } from '@quorum-gate/core';
import { canonicalJson } from '@quorum-gate/core';
import type {
  VerificationDetails,
  VerificationDiagnostics,
} from '@quorum-gate/shared-types';
import { compareJsonSummary } from './playground-comparison';

export interface ProviderOutcome {
  endpoint: import('@quorum-gate/shared-types').UpstreamEndpoint;
  body?: string;
  normalized?: string;
  latencyMs?: number;
  httpStatus?: number;
  rawBody?: string;
  error?: string;
  failureKind?: 'queue-full' | 'dns' | 'connection';
  contacted?: boolean;
  status: 'valid' | 'invalid' | 'timed-out' | 'unavailable' | 'cancelled';
  startedAtMs?: number;
  queueDurationMs?: number;
  httpDurationMs?: number;
  bodyDurationMs?: number;
  validationDurationMs?: number;
  normalizationDurationMs?: number;
  totalDurationMs?: number;
}

const DIAGNOSTIC_MAX_BYTES = 128 * 1024;
const MAX_SUMMARY_BYTES = 8 * 1024;
const MAX_SUMMARY_DIFFERENCES = 32;
const MAX_SUMMARY_FIELD_BYTES = 512;

/** Credential-bearing strings of an endpoint, including their URL-encoded forms. */
export function endpointSecrets(
  endpoint: ProviderOutcome['endpoint'],
  minimumPathLength = 1,
): string[] {
  const auth = endpoint.authentication;
  const url = new URL(endpoint.url);
  const pathParts = url.pathname
    .split('/')
    .filter((part) => part.length >= minimumPathLength && part !== 'rpc');
  const values = [
    endpoint.url,
    ...url.searchParams.values(),
    ...pathParts,
    ...pathParts.map((part) => new URLSearchParams(`v=${part}`).get('v')),
    auth?.token,
    auth?.username,
    auth?.password,
    auth?.username !== undefined && auth.password !== undefined
      ? Buffer.from(`${auth.username}:${auth.password}`).toString('base64')
      : undefined,
  ].filter((value): value is string => Boolean(value));
  const encoded = values.map((value) =>
    new URLSearchParams([['v', value]]).toString().slice(2),
  );
  return [
    ...values,
    ...encoded,
    ...encoded.map((value) => value.replace(/\+/g, '%20')),
  ];
}

export function createDiagnostics(
  outcomes: ProviderOutcome[],
  groups: Array<{ endpointIds: string[] }>,
  rules: JsonNormalizationRule[],
  incomingRequest?: string,
  outgoingResponse?: string,
  consensus?: VerificationDetails['consensus'],
  summarizeDifferences = false,
  options: { maxBytes?: number; identityKey?: (path: string) => string | undefined } = {},
): VerificationDiagnostics {
  const secrets = outcomes.flatMap(({ endpoint }) => endpointSecrets(endpoint));
  const excludedPaths = [...new Set(rules.map((rule) => rule.path.join('.')))];
  const diagnostics: VerificationDiagnostics = {
    ...(consensus ? { consensus } : {}),
    ...(excludedPaths.length > 0 ? { excludedPaths } : {}),
    endpoints: outcomes.map((outcome) => {
      const group = groups.findIndex((item) =>
        item.endpointIds.includes(outcome.endpoint.id),
      );
      let error: string | undefined;

      if (outcome.error) {
        if (containsAuthorizationHeader(outcome.error)) {
          error =
            'Upstream error omitted because it may contain an authorization header';
        } else {
          error = secrets
            .reduce(
              (message, secret) => message.split(secret).join('[redacted]'),
              outcome.error.replace(/https?:\/\/\S+/gi, '[endpoint URL]'),
            )
            .slice(0, 512);
        }
      }

      let state: 'never-dispatched' | 'timed-out' | 'cancelled' | 'completed';

      if (!outcome.contacted) {
        state = 'never-dispatched';
      } else if (outcome.status === 'timed-out') {
        state = 'timed-out';
      } else if (outcome.status === 'cancelled') {
        state = 'cancelled';
      } else {
        state = 'completed';
      }

      return {
        endpointId: outcome.endpoint.id,
        state,
        ...(outcome.httpStatus !== undefined
          ? { httpStatus: outcome.httpStatus }
          : {}),
        ...(outcome.latencyMs !== undefined
          ? { latencyMs: outcome.latencyMs }
          : {}),
        ...(error ? { error } : {}),
        ...(group >= 0 ? { group: group + 1 } : {}),
      };
    }),
  };
  if (summarizeDifferences && groups.length > 1) {
    diagnostics.structuralDifferences = structuralDifferences(outcomes, groups, secrets, options);
  }
  for (const [field, text] of [
    ['incomingRequest', incomingRequest],
    ['outgoingResponse', outgoingResponse],
  ] as const) {
    if (text === undefined) {
      continue;
    }
    let safe = false;
    try {
      const parsed: unknown = JSON.parse(text);
      const serialized = JSON.stringify(parsed);
      safe =
        !containsAuthorizationHeader(parsed) &&
        !secrets.some(
          (secret) =>
            text.includes(secret) ||
            serialized.includes(JSON.stringify(secret).slice(1, -1)),
        );
    } catch {
      safe = false;
    }
    const omittedField =
      field === 'incomingRequest' ? 'requestOmitted' : 'responseOmitted';
    if (!safe) {
      diagnostics[omittedField] =
        'Payload omitted because it is not JSON or may contain endpoint credentials or authorization headers.';
    } else if (Buffer.byteLength(text) > DIAGNOSTIC_MAX_BYTES / 4) {
      diagnostics[omittedField] =
        'Payload omitted due to the diagnostic storage limit.';
    } else {
      diagnostics[field] = text;
    }
  }
  let diagnosticBytes = Buffer.byteLength(JSON.stringify(diagnostics));
  if (diagnosticBytes > DIAGNOSTIC_MAX_BYTES) {
    return {
      endpoints: [],
      omitted: 'Endpoint diagnostics exceeded the storage limit.',
    };
  }
  for (const [index, outcome] of outcomes.entries()) {
    const original = outcome.body ?? outcome.rawBody;
    if (original === undefined) {
      continue;
    }
    const item = diagnostics.endpoints[index];
    const previousBytes = Buffer.byteLength(JSON.stringify(item));
    let safe = true;
    let normalized = outcome.normalized;
    try {
      const parsed: unknown = JSON.parse(original);
      const serialized = JSON.stringify(parsed);
      if (normalized === undefined) {
        try {
          normalized = canonicalJson(original, rules);
        } catch {
          item.normalizationOmitted =
            'Response could not be normalized as strict JSON.';
        }
      }
      safe =
        !secrets.some(
          (secret) =>
            original.includes(secret) ||
            serialized.includes(JSON.stringify(secret).slice(1, -1)) ||
            normalized?.includes(JSON.stringify(secret).slice(1, -1)),
        ) &&
        !containsAuthorizationHeader(parsed) &&
        (normalized === undefined ||
          !containsAuthorizationHeader(JSON.parse(normalized)));
    } catch {
      safe = false;
    }
    if (!safe) {
      item.responseOmitted =
        'Response omitted because it is not JSON or may contain endpoint credentials or authorization headers.';
      diagnosticBytes +=
        Buffer.byteLength(JSON.stringify(item)) - previousBytes;
      continue;
    }
    item.original = original;
    if (normalized !== undefined) {
      item.normalized = normalized;
    }
    diagnosticBytes += Buffer.byteLength(JSON.stringify(item)) - previousBytes;
    if (diagnosticBytes > DIAGNOSTIC_MAX_BYTES - 1024) {
      const includedBytes = Buffer.byteLength(JSON.stringify(item));
      delete item.original;
      delete item.normalized;
      item.responseOmitted =
        'Response omitted due to the diagnostic storage limit.';
      diagnosticBytes +=
        Buffer.byteLength(JSON.stringify(item)) - includedBytes;
    }
  }
  if (diagnosticBytes > DIAGNOSTIC_MAX_BYTES) {
    return {
      endpoints: [],
      omitted: 'Endpoint diagnostics exceeded the storage limit.',
    };
  }
  return fitDiagnostics(diagnostics, options.maxBytes ?? DIAGNOSTIC_MAX_BYTES);
}

function structuralDifferences(
  outcomes: ProviderOutcome[],
  groups: Array<{ endpointIds: string[] }>,
  secrets: string[],
  options: { maxBytes?: number; identityKey?: (path: string) => string | undefined },
): NonNullable<VerificationDiagnostics['structuralDifferences']> {
  const summary: NonNullable<VerificationDiagnostics['structuralDifferences']> = {
    baselineGroup: 1, differences: [], truncated: false,
  };
  const document = (endpointIds: string[]) => {
    for (const endpointId of endpointIds) {
      const outcome = outcomes.find((item) => item.endpoint.id === endpointId && item.status === 'valid');
      if (!outcome?.body || outcome.normalized === undefined) {continue;}
      const { body, normalized: normalizedText } = outcome;
      try {
        const original: unknown = JSON.parse(body);
        const normalized: unknown = JSON.parse(normalizedText);
        const serialized = JSON.stringify(original);
        const serializedNormalized = JSON.stringify(normalized);
        if (containsAuthorizationHeader(original) || containsAuthorizationHeader(normalized) ||
            secrets.some((secret) => body.includes(secret) ||
              serialized.includes(JSON.stringify(secret).slice(1, -1)) ||
              normalizedText.includes(JSON.stringify(secret).slice(1, -1)) ||
              serializedNormalized.includes(JSON.stringify(secret).slice(1, -1)))) {
          continue;
        }
        return outcome;
      } catch {
        continue;
      }
    }
    return undefined;
  };
  const baseline = document(groups[0].endpointIds);
  if (!baseline?.normalized) {
    summary.truncated = true;
    summary.groupTruncation = Object.fromEntries(groups.slice(1).map((_, index) => [String(index + 2), true]));
    return summary;
  }
  const truncatedGroups: Record<string, boolean> = {};
  const mark = (group: number) => { summary.truncated = true; truncatedGroups[group] = true; };
  const budget = Math.min(MAX_SUMMARY_BYTES, Math.floor((options.maxBytes ?? DIAGNOSTIC_MAX_BYTES) / 2));
  const fieldBudget = Math.max(24, Math.min(MAX_SUMMARY_FIELD_BYTES,
    Math.floor((budget / (groups.length - 1) - 80) / 3)));
  const compact = (value: string, group: number): string => {
    if (Buffer.byteLength(value) <= fieldBudget) {return value;}
    mark(group);
    let prefix = '';
    for (const character of value) {
      if (Buffer.byteLength(prefix) + Buffer.byteLength(character) > fieldBudget - 14) {break;}
      prefix += character;
    }
    return `${prefix}...[truncated]`;
  };
  const candidates: Array<Array<{ group: number; path: string; baseline: string; value: string }>> = [];
  for (let index = 1; index < groups.length; index++) {
    const group = index + 1;
    const list: Array<{ group: number; path: string; baseline: string; value: string }> = [];
    candidates.push(list);
    const other = document(groups[index].endpointIds);
    if (!other?.normalized) {
      mark(group);
      continue;
    }
    if (baseline.httpStatus !== other.httpStatus) {
      list.push({ group, path: '$httpStatus', baseline: String(baseline.httpStatus ?? '(missing)'), value: String(other.httpStatus ?? '(missing)') });
    }
    const compared = compareJsonSummary(baseline.normalized, other.normalized, options.identityKey);
    if (compared.truncated) {mark(group);}
    for (const difference of compared.differences) {
      list.push({ group, path: difference.path, baseline: difference.baseline, value: difference.value });
    }
  }
  const groupBudget = Math.floor(Math.max(0, budget - Buffer.byteLength(JSON.stringify(summary))) / candidates.length);
  const groupBytes = new Map<number, number>();
  for (let round = 0; candidates.some((list) => round < list.length); round++) {
    for (const list of candidates) {
      const item = list[round];
      if (!item) {continue;}
      const difference = {
        group: item.group, path: compact(item.path, item.group),
        baseline: compact(item.baseline, item.group), value: compact(item.value, item.group),
      };
      const differenceBytes = Buffer.byteLength(JSON.stringify(difference)) + 1;
      if (summary.differences.length >= MAX_SUMMARY_DIFFERENCES ||
          (groupBytes.get(item.group) ?? 0) + differenceBytes > groupBudget ||
          Buffer.byteLength(JSON.stringify(summary)) + differenceBytes > budget) {
        mark(item.group);
        continue;
      }
      summary.differences.push(difference);
      groupBytes.set(item.group, (groupBytes.get(item.group) ?? 0) + differenceBytes);
    }
  }
  if (Object.keys(truncatedGroups).length) {summary.groupTruncation = truncatedGroups;}
  return summary;
}

function fitDiagnostics(diagnostics: VerificationDiagnostics, maxBytes: number): VerificationDiagnostics {
  const size = () => Buffer.byteLength(JSON.stringify(diagnostics));
  const omitted = 'Payload omitted due to the diagnostic storage limit.';
  if (size() <= maxBytes) {return diagnostics;}
  for (const endpoint of diagnostics.endpoints) {
    if (size() <= maxBytes) {break;}
    if (endpoint.normalized !== undefined) {
      delete endpoint.normalized;
      endpoint.normalizationOmitted = omitted;
    }
  }
  for (const field of ['incomingRequest', 'outgoingResponse'] as const) {
    if (size() <= maxBytes) {break;}
    if (diagnostics[field] !== undefined) {
      delete diagnostics[field];
      diagnostics[field === 'incomingRequest' ? 'requestOmitted' : 'responseOmitted'] = omitted;
    }
  }
  for (const endpoint of diagnostics.endpoints) {
    if (size() <= maxBytes) {break;}
    if (endpoint.original !== undefined) {
      delete endpoint.original;
      endpoint.responseOmitted = omitted;
    }
  }
  if (size() > maxBytes) {
    diagnostics.omitted = 'Some diagnostic metadata was omitted due to the storage limit.';
    delete diagnostics.consensus;
    delete diagnostics.excludedPaths;
    for (const endpoint of diagnostics.endpoints) {
      if (size() <= maxBytes) {break;}
      delete endpoint.error;
      delete endpoint.latencyMs;
      delete endpoint.normalizationOmitted;
    }
    while (size() > maxBytes && diagnostics.endpoints.length) {
      diagnostics.endpoints.pop();
    }
  }
  const summary = diagnostics.structuralDifferences;
  while (size() > maxBytes && summary?.differences.length) {
    const counts = new Map<number, number>();
    for (const item of summary.differences) {counts.set(item.group, (counts.get(item.group) ?? 0) + 1);}
    const group = [...counts].sort((a, b) => b[1] - a[1] || b[0] - a[0])[0][0];
    let index = summary.differences.length - 1;
    while (summary.differences[index].group !== group) {index--;}
    summary.differences.splice(index, 1);
    summary.truncated = true;
    (summary.groupTruncation ??= {})[group] = true;
  }
  if (size() > maxBytes) {
    return { endpoints: [], omitted: 'Endpoint diagnostics exceeded the storage limit.' };
  }
  return diagnostics;
}

export function containsAuthorizationHeader(value: unknown): boolean {
  const pending: unknown[] = [value];
  while (pending.length) {
    const current = pending.pop();
    if (
      typeof current === 'string' &&
      /\b(?:proxy-)?authorization\s*:/i.test(current)
    ) {
      return true;
    }
    if (current !== null && typeof current === 'object') {
      for (const [key, child] of Object.entries(current)) {
        if (/^(?:proxy-)?authorization$/i.test(key)) {
          return true;
        }
        pending.push(child);
      }
    }
  }
  return false;
}
