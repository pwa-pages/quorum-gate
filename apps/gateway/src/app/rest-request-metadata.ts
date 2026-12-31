import type { ErgoApiOperation } from '@quorum-gate/blockchain-ergo';
import type { UpstreamEndpoint, VerificationDetails } from '@quorum-gate/shared-types';

const REDACTED = '[redacted]';

function isSafeNumber(value: string, secrets: readonly string[]): boolean {
  return /^-?(?:0|[1-9]\d*)$/.test(value) &&
    !secrets.some((secret) => value === secret || (secret.length >= 4 && value.includes(secret)));
}

function safeSegments(path: string, operation: ErgoApiOperation, secrets: readonly string[]): string {
  const parts = path.split('/');
  const template = operation.path.split('/');
  if (parts.length !== template.length) {return REDACTED;}
  return parts.map((part, index) => {
    const expected = template[index];
    if (!expected.startsWith('{') || !expected.endsWith('}')) {
      try {return decodeURIComponent(part) === expected ? part : REDACTED;}
      catch {return REDACTED;}
    }
    const parameter = operation.pathParameters.find((item) => item.name === expected.slice(1, -1));
    try {
      return (parameter?.type === 'integer' || parameter?.type === 'number') &&
        isSafeNumber(decodeURIComponent(part), secrets) ? part : REDACTED;
    } catch {return REDACTED;}
  }).join('/');
}

function safeQuery(raw: string, operation: ErgoApiOperation, secrets: readonly string[]): string {
  if (!raw) {return '';}
  return raw.split('&').map((part) => {
    const equals = part.indexOf('=');
    const rawKey = equals < 0 ? part : part.slice(0, equals);
    const rawValue = equals < 0 ? '' : part.slice(equals + 1);
    try {
      const key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      const value = decodeURIComponent(rawValue.replace(/\+/g, ' '));
      const parameter = operation.queryParameters.find((item) => item.name === key);
      if (!parameter) {return REDACTED;}
      const safe = (parameter.type === 'integer' || parameter.type === 'number') &&
        isSafeNumber(value, secrets);
      return `${rawKey}${equals < 0 ? '' : `=${safe ? rawValue : REDACTED}`}`;
    } catch {return REDACTED;}
  }).join('&');
}

function knownSecrets(endpoints: readonly UpstreamEndpoint[]): string[] {
  return endpoints.flatMap((endpoint) => {
    const auth = endpoint.authentication;
    const values = [auth?.token, auth?.username, auth?.password];
    try {
      const url = new URL(endpoint.url);
      values.push(...url.searchParams.values());
      for (const part of url.pathname.split('/')) {
        if (part) {
          values.push(part);
          try {values.push(decodeURIComponent(part));} catch { /* Keep the encoded value. */ }
        }
      }
    } catch {
      // Invalid endpoint URLs never expose their contents in request history.
    }
    return values.filter((value): value is string => Boolean(value));
  });
}

export function createRestRequestMetadata(
  operation: ErgoApiOperation,
  incomingUrl: string,
  endpoints: readonly UpstreamEndpoint[],
): {
  request: NonNullable<VerificationDetails['restRequest']>;
  upstreamUrl: (url: URL, endpoint: UpstreamEndpoint, redirect: number) => string;
} {
  const secrets = knownSecrets(endpoints);
  const question = incomingUrl.indexOf('?');
  const rawPath = question < 0 ? incomingUrl : incomingUrl.slice(0, question);
  const rawQuery = question < 0 ? '' : incomingUrl.slice(question + 1);
  const parts = rawPath.split('/');
  const safePath = parts.length >= 4 && parts[1] === 'rest'
    ? `/rest/${REDACTED}${safeSegments(`/${parts.slice(3).join('/')}`, operation, secrets)}`
    : REDACTED;
  const incomingPath = safePath + (question < 0 ? '' : `?${safeQuery(rawQuery, operation, secrets)}`);
  return {
    request: { method: operation.method, incomingPath },
    upstreamUrl: (url, endpoint, redirect) => {
      const origin = `${url.protocol}//${REDACTED}${url.port ? `:${url.port}` : ''}`;
      if (redirect) {
        return `${origin}/${REDACTED}${url.search ? `?${REDACTED}` : ''}`;
      }
      const base = new URL(endpoint.url);
      const prefix = base.pathname.replace(/\/$/, '');
      const path = url.pathname.startsWith(prefix)
        ? safeSegments(url.pathname.slice(prefix.length), operation, secrets)
        : REDACTED;
      const baseQuery = [...base.searchParams].length;
      const allQuery = url.search.slice(1).split('&');
      const remaining = url.search ? allQuery.slice(baseQuery).join('&') : '';
      const query = [baseQuery ? REDACTED : '', safeQuery(remaining, operation, secrets)]
        .filter(Boolean).join('&');
      return `${origin}${prefix ? `/${REDACTED}` : ''}${path}${query ? `?${query}` : ''}`;
    },
  };
}
