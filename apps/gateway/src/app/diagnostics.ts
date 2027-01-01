import type { JsonNormalizationRule } from '@quorum-gate/core';
import { canonicalJson } from '@quorum-gate/core';
import type {
  VerificationDetails,
  VerificationDiagnostics,
} from '@quorum-gate/shared-types';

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
