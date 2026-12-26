import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import * as ipaddr from 'ipaddr.js';
import { Pool } from 'undici';
import type { UpstreamEndpoint } from '@quorum-gate/shared-types';

export interface UpstreamResult {
  body: string;
  latencyMs: number;
  statusCode: number;
}

export class UpstreamHttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly body: string,
  ) {
    super(
      statusCode >= 300 && statusCode < 400
        ? `Upstream returned HTTP ${statusCode}; redirects are not supported. Configure the final RPC endpoint URL.`
        : `Upstream returned HTTP ${statusCode}`,
    );
  }
}

export function validateEndpointUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Endpoint URL must be an absolute HTTP or HTTPS URL');
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.href.includes('#') ||
    hasAuthorityCredentials(value)
  ) {
    throw new Error(
      'Endpoint URL must be HTTP(S), without credentials or a fragment',
    );
  }
  return url;
}

function hasAuthorityCredentials(value: string): boolean {
  return /^(?:[a-z][a-z\d+.-]*:)?[/\\]{2,}[^/?#\\]*@/i.test(
    value.trim().replace(/[\t\r\n]/g, ''),
  );
}

interface UpstreamOptions {
  timeoutMs: number;
  maxResponseBytes: number;
  allowPrivate: boolean;
  signal?: AbortSignal;
  onStatus?: (statusCode: number) => void;
}

export async function postUpstream(
  endpoint: UpstreamEndpoint,
  body: string,
  options: UpstreamOptions,
): Promise<UpstreamResult> {
  const start = performance.now();
  const deadline = new AbortController();
  const timer = setTimeout(
    () => deadline.abort(new Error('Upstream request timed out')),
    options.timeoutMs,
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, deadline.signal])
    : deadline.signal;
  const checkDeadline = () => {
    signal.throwIfAborted();
    if (performance.now() - start >= options.timeoutMs) {
      throw new Error('Upstream request timed out');
    }
  };
  let pool: Pool | undefined;
  try {
    checkDeadline();
    const url = validateEndpointUrl(endpoint.url);
    const addresses = await raceWithAbort(
      resolvedPublicAddresses(url.hostname, options.allowPrivate),
      signal,
    );
    checkDeadline();
    const selected = addresses[0];
    pool = new Pool(url.origin, {
      connections: 1,
      allowH2: false,
      connect: {
        autoSelectFamily: false,
        timeout: 0,
        lookup: (_hostname, lookupOptions, callback) => {
          if (lookupOptions.all) {
            callback(null, [selected]);
          } else {
            callback(null, selected.address, selected.family);
          }
        },
      },
    });
    const auth = authorizationHeader(endpoint);
    const response = await pool.request({
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      idempotent: false,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body).toString(),
        ...(auth ? { authorization: auth } : {}),
      },
      body,
      signal,
      headersTimeout: 0,
      bodyTimeout: 0,
    });
    try {
      options.onStatus?.(response.statusCode);
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for await (const chunk of response.body) {
        checkDeadline();
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buffer.length;
        if (totalBytes > options.maxResponseBytes) {
          throw new Error('Upstream response exceeds size limit');
        }
        chunks.push(buffer);
      }
      checkDeadline();
      const responseBody = Buffer.concat(chunks).toString('utf8');
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new UpstreamHttpError(response.statusCode, responseBody);
      }
      return {
        body: responseBody,
        latencyMs: performance.now() - start,
        statusCode: response.statusCode,
      };
    } finally {
      response.body.destroy();
    }
  } catch (error) {
    if (signal.aborted) {
      throw signal.reason;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    await pool?.destroy();
  }
}

function authorizationHeader(endpoint: UpstreamEndpoint): string | undefined {
  const authentication = endpoint.authentication;
  if (!authentication) {
    return undefined;
  }
  if (authentication.type === 'bearer' && authentication.token) {
    return `Bearer ${authentication.token}`;
  }
  if (
    authentication.type === 'basic' &&
    authentication.username !== undefined &&
    authentication.password !== undefined
  ) {
    return `Basic ${Buffer.from(`${authentication.username}:${authentication.password}`).toString('base64')}`;
  }
  throw new Error('Endpoint authentication credentials are incomplete');
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason);
    };
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) {
      onAbort();
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

async function resolvedPublicAddresses(
  hostname: string,
  allowPrivate: boolean,
): Promise<Array<{ address: string; family: number }>> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  const addresses = family
    ? [{ address: host, family }]
    : await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) {
    throw new Error('Endpoint host did not resolve');
  }
  if (
    addresses.some(
      ({ address, family: resolvedFamily }) =>
        isIP(address) === 0 ||
        isIP(address) !== resolvedFamily ||
        (!allowPrivate && isProhibitedAddress(address)),
    )
  ) {
    throw new Error(
      'Endpoint resolves to a private or reserved network address',
    );
  }
  return addresses;
}

const ipv4Blocked = [
  ipaddr.IPv4.parseCIDR('192.0.0.0/16'),
  ipaddr.IPv4.parseCIDR('192.88.99.0/24'),
];
const ipv6Global = ipaddr.IPv6.parseCIDR('2000::/3');
const ipv6Blocked = [
  ipaddr.IPv6.parseCIDR('2001::/23'),
  ipaddr.IPv6.parseCIDR('2001:db8::/32'),
  ipaddr.IPv6.parseCIDR('2002::/16'),
  ipaddr.IPv6.parseCIDR('3fff::/16'),
];

function isProhibitedAddress(address: string): boolean {
  const parsed = ipaddr.process(address);
  if (parsed instanceof ipaddr.IPv4) {
    return (
      parsed.range() !== 'unicast' ||
      ipv4Blocked.some((subnet) => parsed.match(subnet))
    );
  }
  return (
    parsed.range() !== 'unicast' ||
    !parsed.match(ipv6Global) ||
    ipv6Blocked.some((subnet) => parsed.match(subnet))
  );
}
