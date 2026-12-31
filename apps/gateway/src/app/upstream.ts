import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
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
    super(`Upstream returned HTTP ${statusCode}`);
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
    url.hash
  ) {
    throw new Error(
      'Endpoint URL must be HTTP(S), without credentials or a fragment',
    );
  }
  return url;
}

export async function postUpstream(
  endpoint: UpstreamEndpoint,
  body: string,
  options: {
    timeoutMs: number;
    maxResponseBytes: number;
    allowPrivate: boolean;
    signal?: AbortSignal;
    onStatus?: (statusCode: number) => void;
    acceptStatuses?: readonly number[];
    followRedirects?: boolean;
  },
): Promise<UpstreamResult> {
  return requestUpstream(endpoint, {
    method: 'POST',
    path: '',
    body,
    ...options,
  });
}

export async function requestUpstream(
  endpoint: UpstreamEndpoint,
  requestOptions: {
    method: 'GET' | 'POST' | 'HEAD';
    path: string;
    query?: URLSearchParams;
    body?: string;
    contentType?: string;
    timeoutMs: number;
    maxResponseBytes: number;
    allowPrivate: boolean;
    signal?: AbortSignal;
    onStatus?: (statusCode: number) => void;
    acceptStatuses?: readonly number[];
    followRedirects?: boolean;
    onRequestUrl?: (url: URL, redirect: number) => void;
  },
): Promise<UpstreamResult> {
  const start = performance.now();
  let url = validateEndpointUrl(endpoint.url);
  let auth = authorizationHeader(endpoint);
  url.pathname = `${url.pathname.replace(/\/$/, '')}${requestOptions.path}`;
  if (requestOptions.query) {
    for (const [key, value] of requestOptions.query) {
      url.searchParams.append(key, value);
    }
  }
  let apiKey =
    endpoint.authentication?.type === 'api-key'
      ? endpoint.authentication.token
      : undefined;
  for (let redirects = 0; ; redirects++) {
    requestOptions.signal?.throwIfAborted();
    requestOptions.onRequestUrl?.(url, redirects);
    const response = await requestOnce(url, requestOptions.body ?? '', auth, {
      method: requestOptions.method,
      timeoutMs: requestOptions.timeoutMs,
      maxResponseBytes: requestOptions.maxResponseBytes,
      allowPrivate: requestOptions.allowPrivate,
      signal: requestOptions.signal,
      onStatus: requestOptions.onStatus,
      contentType: requestOptions.contentType ?? 'application/json',
      apiKey,
    });
    if (response.statusCode >= 300 && response.statusCode < 400) {
      if (requestOptions.followRedirects === false) {
        throw new UpstreamHttpError(response.statusCode, response.body);
      }
      if (redirects >= 3 || !response.location) {
        throw new Error('Upstream redirect limit exceeded or location missing');
      }
      const next = new URL(response.location, url);
      validateEndpointUrl(next.href);
      if (next.origin !== url.origin) {
        auth = undefined;
        apiKey = undefined;
      }
      url = next;
      continue;
    }
    if (
      (response.statusCode < 200 || response.statusCode >= 300) &&
      !requestOptions.acceptStatuses?.includes(response.statusCode)
    ) {
      throw new UpstreamHttpError(response.statusCode, response.body);
    }
    return {
      body: response.body,
      latencyMs: performance.now() - start,
      statusCode: response.statusCode,
    };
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
  if (authentication.type === 'api-key' && authentication.token) {
    return undefined;
  }
  throw new Error('Endpoint authentication credentials are incomplete');
}

interface ResponseData {
  statusCode: number;
  location?: string;
  body: string;
}

async function requestOnce(
  url: URL,
  body: string,
  authorization: string | undefined,
  options: {
    method: 'GET' | 'POST' | 'HEAD';
    timeoutMs: number;
    maxResponseBytes: number;
    allowPrivate: boolean;
    signal?: AbortSignal;
    onStatus?: (statusCode: number) => void;
    contentType: string;
    apiKey?: string;
  },
): Promise<ResponseData> {
  const resolution = resolvedPublicAddresses(
    url.hostname,
    options.allowPrivate,
  );
  const addresses = options.signal
    ? await raceWithAbort(resolution, options.signal)
    : await resolution;
  options.signal?.throwIfAborted();
  const selectedAddress = addresses[0];
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      {
        method: options.method,
        headers: {
          'content-type': options.contentType,
          'content-length': Buffer.byteLength(body),
          ...(authorization ? { authorization } : {}),
          ...(options.apiKey ? { api_key: options.apiKey } : {}),
        },
        lookup: (_hostname, lookupOptions, callback) => {
          if (lookupOptions?.all) {
            callback(null, [selectedAddress]);
          } else {
            callback(null, selectedAddress.address, selectedAddress.family);
          }
        },
        signal: options.signal,
      },
      (response) => {
        const statusCode = response.statusCode ?? 0;
        options.onStatus?.(statusCode);
        if (statusCode >= 300 && statusCode < 400) {
          response.resume();
          resolve({
            statusCode,
            location: response.headers.location,
            body: '',
          });
          return;
        }

        const chunks: Buffer[] = [];
        let totalBytes = 0;
        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buffer.length;
          if (totalBytes > options.maxResponseBytes) {
            request.destroy(new Error('Upstream response exceeds size limit'));
            return;
          }
          chunks.push(buffer);
        });
        response.on('end', () =>
          resolve({
            statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
        response.on('error', reject);
      },
    );
    request.setTimeout(options.timeoutMs, () =>
      request.destroy(new Error('Upstream request timed out')),
    );
    request.on('error', reject);
    request.end(body);
  });
}

function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason ?? new Error('Upstream request aborted'),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      cleanup();
      reject(signal.reason ?? new Error('Upstream request aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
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
  });
}

async function resolvedPublicAddresses(
  hostname: string,
  allowPrivate: boolean,
): Promise<Array<{ address: string; family: number }>> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [{ address: host, family: isIP(host) }]
    : await lookup(host, { all: true, verbatim: true });
  if (addresses.length === 0) {
    throw new Error('Endpoint host did not resolve');
  }
  if (
    !allowPrivate &&
    addresses.some(({ address }) => isPrivateAddress(address))
  ) {
    throw new Error(
      'Endpoint resolves to a private or reserved network address',
    );
  }
  return addresses;
}

function isPrivateAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const octets = address.split('.').map(Number);
    const [a, b] = octets;
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 0 || b === 168)) ||
      (a === 192 && b === 88 && octets[2] === 99) ||
      (a === 198 && (b === 18 || b === 19)) ||
      (a === 198 && b === 51 && octets[2] === 100) ||
      (a === 203 && b === 0 && octets[2] === 113) ||
      a >= 224
    );
  }
  const normalized = address.toLowerCase();
  const words = expandIpv6(normalized);
  if (
    words &&
    words.slice(0, 5).every((word) => word === 0) &&
    words[5] === 0xffff
  ) {
    const mappedAddress = `${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
    return isPrivateAddress(mappedAddress);
  }
  return (
    !words ||
    (words[0] & 0xe000) !== 0x2000 ||
    (words[0] === 0x2001 && words[1] < 0x0200) ||
    words[0] === 0x2002 ||
    words[0] === 0x3fff ||
    normalized.startsWith('2001:db8:')
  );
}

function expandIpv6(address: string): number[] | undefined {
  if (isIP(address) !== 6) {
    return undefined;
  }
  const ipv4Separator = address.lastIndexOf(':');
  let source = address;
  if (source.includes('.')) {
    const ipv4 = source
      .slice(ipv4Separator + 1)
      .split('.')
      .map(Number);
    if (ipv4.length !== 4) {
      return undefined;
    }
    source = `${source.slice(0, ipv4Separator)}:${
      ((ipv4[0] << 8) | ipv4[1]).toString(16) +
      ':' +
      ((ipv4[2] << 8) | ipv4[3]).toString(16)
    }`;
  }
  const halves = source.split('::');
  if (halves.length > 2) {
    return undefined;
  }
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    return undefined;
  }
  const parts = [...left, ...Array(missing).fill('0'), ...right];
  if (parts.length !== 8) {
    return undefined;
  }
  return parts.map((part) => Number.parseInt(part, 16));
}
