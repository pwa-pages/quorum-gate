import type { LookupAddress } from 'node:dns';
import { createServer, type Server, type RequestListener } from 'node:http';
import { createServer as createTcpServer } from 'node:net';
import { Pool } from 'undici';
import type { UpstreamEndpoint } from '@quorum-gate/shared-types';
import {
  postUpstream,
  UpstreamHttpError,
  validateEndpointUrl,
} from './upstream';

jest.mock('node:dns/promises', () => ({ lookup: jest.fn() }));

const dnsLookup = jest.requireMock<{
  lookup: jest.Mock<
    Promise<LookupAddress[]>,
    [string, { all: true; verbatim: true }]
  >;
}>('node:dns/promises').lookup;
const options = { timeoutMs: 1000, maxResponseBytes: 1024, allowPrivate: true };
const endpoint = (url: string): UpstreamEndpoint => ({
  id: 'test',
  name: 'Test',
  url,
  enabled: true,
});
const addresses = (...values: LookupAddress[]) =>
  dnsLookup.mockResolvedValue(values);

async function listen(
  handler: RequestListener,
): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('No test server address');
  }
  return { server, url: `http://127.0.0.1:${address.port}` };
}

async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

beforeEach(() => {
  dnsLookup.mockReset();
  dnsLookup.mockRejectedValue(new Error('Unexpected DNS lookup'));
});

afterEach(() => jest.restoreAllMocks());

describe('upstream network policy', () => {
  it.each([
    'file:///etc/passwd',
    'http://user:password@example.com/rpc',
    'http://@example.com/',
    'https://example.com/rpc#fragment',
    'https://example.com/rpc#',
  ])('rejects invalid endpoint URL %s', (url) => {
    expect(() => validateEndpointUrl(url)).toThrow();
  });

  it.each([
    '0.1.2.3',
    '10.0.0.1',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.1.1',
    '172.16.0.1',
    '192.0.99.1',
    '192.88.99.1',
    '192.168.1.1',
    '198.18.0.1',
    '198.51.100.1',
    '203.0.113.1',
    '224.0.0.1',
    '240.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fe80::1',
    'ff00::1',
    '2001::1',
    '2001:db8::1',
    '2002::1',
    '3fff:1234::1',
    '::ffff:127.0.0.1',
    '::ffff:192.0.2.1',
  ])('blocks prohibited address %s', async (address) => {
    addresses({ address, family: address.includes(':') ? 6 : 4 });
    await expect(
      postUpstream(endpoint('http://policy.test/'), '{}', {
        ...options,
        allowPrivate: false,
      }),
    ).rejects.toThrow('private or reserved');
  });

  it.each(['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111', '::ffff:8.8.8.8'])(
    'accepts public address %s before attempting a connection',
    async (address) => {
      addresses({ address, family: address.includes(':') ? 6 : 4 });
      jest.spyOn(Pool.prototype, 'request').mockImplementation(() => {
        throw new Error('connection attempted');
      });
      await expect(
        postUpstream(endpoint('http://policy.test/'), '{}', {
          ...options,
          allowPrivate: false,
        }),
      ).rejects.toThrow('connection attempted');
    },
  );

  it('rejects a mixed DNS answer even when the first address is public', async () => {
    addresses(
      { address: '8.8.8.8', family: 4 },
      { address: '127.0.0.1', family: 4 },
    );
    await expect(
      postUpstream(endpoint('http://policy.test/'), '{}', {
        ...options,
        allowPrivate: false,
      }),
    ).rejects.toThrow('private or reserved');
  });

  it.each(['http://127.0.0.1/', 'http://[::1]/', 'http://[::ffff:7f00:1]/'])(
    'blocks prohibited IP literals without resolving them: %s',
    async (url) => {
      await expect(
        postUpstream(endpoint(url), '{}', { ...options, allowPrivate: false }),
      ).rejects.toThrow('private or reserved');
      expect(dnsLookup).not.toHaveBeenCalled();
    },
  );

  it('rejects invalid and empty DNS answers even when private addresses are allowed', async () => {
    addresses({ address: 'invalid', family: 4 });
    await expect(
      postUpstream(endpoint('http://policy.test/'), '{}', options),
    ).rejects.toThrow('private or reserved');
    addresses();
    await expect(
      postUpstream(endpoint('http://policy.test/'), '{}', options),
    ).rejects.toThrow('did not resolve');
  });

  it('pins DNS results and preserves the Host header without a second lookup', async () => {
    const hosts: Array<string | undefined> = [];
    const { server, url } = await listen((request, response) => {
      hosts.push(request.headers.host);
      response.end('ok');
    });
    const port = new URL(url).port;
    addresses({ address: '127.0.0.1', family: 4 });
    try {
      const result = await postUpstream(
        endpoint(`http://rebind.test:${port}/`),
        '{}',
        options,
      );
      expect(result.body).toBe('ok');
      expect(hosts).toEqual([`rebind.test:${port}`]);
      expect(dnsLookup).toHaveBeenCalledTimes(1);
    } finally {
      await close(server);
    }
  });
});

describe('upstream HTTP transport', () => {
  it.each([
    [undefined, undefined],
    [{ type: 'bearer' as const, token: 'secret' }, 'Bearer secret'],
    [
      { type: 'basic' as const, username: 'name', password: 'pass' },
      'Basic bmFtZTpwYXNz',
    ],
  ])(
    'sends POST requests with the configured authentication',
    async (authentication, expected) => {
      const { server, url } = await listen((request, response) => {
        let payload = '';
        request.on('data', (chunk) => {
          payload += chunk;
        });
        request.on('end', () =>
          response.end(
            JSON.stringify({
              method: request.method,
              auth: request.headers.authorization,
              payload,
            }),
          ),
        );
      });
      const onStatus = jest.fn();
      try {
        const result = await postUpstream(
          { ...endpoint(url), authentication },
          '{"a":1}',
          {
            ...options,
            onStatus,
          },
        );
        expect(JSON.parse(result.body)).toEqual({
          method: 'POST',
          ...(expected ? { auth: expected } : {}),
          payload: '{"a":1}',
        });
        expect(result.statusCode).toBe(200);
        expect(result.latencyMs).toBeGreaterThanOrEqual(0);
        expect(onStatus).toHaveBeenCalledWith(200);
      } finally {
        await close(server);
      }
    },
  );

  it('does not contact cross-origin redirect destinations', async () => {
    let received: string | undefined;
    const target = await listen((request, response) => {
      received = request.headers.authorization;
      response.end('ok');
    });
    const source = await listen((_request, response) => {
      response.writeHead(302, { location: target.url }).end();
    });
    try {
      await expect(
        postUpstream(
          {
            ...endpoint(source.url),
            authentication: { type: 'bearer', token: 'secret' },
          },
          '{}',
          options,
        ),
      ).rejects.toBeInstanceOf(UpstreamHttpError);
      expect(received).toBeUndefined();
    } finally {
      await close(source.server);
      await close(target.server);
    }
  });

  it('rejects same-origin redirects and closes the request connection', async () => {
    const sockets = new Set<number>();
    const authorizations: Array<string | undefined> = [];
    const { server, url } = await listen((request, response) => {
      sockets.add(request.socket.remotePort ?? 0);
      authorizations.push(request.headers.authorization);
      if (request.url === '/') {
        response.writeHead(302, { location: '/next' }).end('redirect');
      } else {
        response.end('ok');
      }
    });
    const socketClosed = new Promise<void>((resolve) => {
      server.once('connection', (socket) => socket.once('close', resolve));
    });
    try {
      const result = await postUpstream(
        {
          ...endpoint(url),
          authentication: { type: 'bearer', token: 'secret' },
        },
        '{}',
        options,
      ).catch((error: unknown) => error);
      expect(result).toBeInstanceOf(UpstreamHttpError);
      expect(sockets.size).toBe(1);
      expect(authorizations).toHaveLength(1);
      await socketClosed;
    } finally {
      await close(server);
    }
  });

  it('rejects an HTTP 302 response and preserves its status', async () => {
    let count = 0;
    const { server, url } = await listen((_request, response) => {
      count++;
      response.writeHead(302, { location: '/' }).end();
    });
    try {
      await expect(
        postUpstream(endpoint(url), '{}', options),
      ).rejects.toMatchObject({
        statusCode: 302,
      });
      expect(count).toBe(1);
    } finally {
      await close(server);
    }
  });

  it.each([301, 302, 303, 307, 308])(
    'rejects HTTP %i without contacting same-origin or cross-origin destinations',
    async (statusCode) => {
      let sourceRequests = 0;
      let sameOriginDestinationRequests = 0;
      let crossOriginDestinationRequests = 0;
      const destination = await listen((_request, response) => {
        crossOriginDestinationRequests++;
        response.end('unexpected destination request');
      });
      const source = await listen((request, response) => {
        sourceRequests++;
        if (request.url === '/same-destination') {
          sameOriginDestinationRequests++;
          response.end('unexpected same-origin destination request');
          return;
        }
        response.writeHead(statusCode, {
          location:
            request.url === '/same'
              ? '/same-destination'
              : `${destination.url}/cross-destination`,
        });
        response.end('redirect response');
      });
      const onStatus = jest.fn();
      try {
        for (const path of ['/same', '/cross']) {
          await expect(
            postUpstream(
              {
                ...endpoint(`${source.url}${path}`),
                authentication: {
                  type: 'bearer',
                  token: 'redirect-test-token',
                },
              },
              '{}',
              { ...options, onStatus },
            ),
          ).rejects.toMatchObject({
            statusCode,
            body: 'redirect response',
            message: expect.stringContaining(
              'Configure the final RPC endpoint URL',
            ),
          });
        }
        expect(sourceRequests).toBe(2);
        expect(sameOriginDestinationRequests).toBe(0);
        expect(crossOriginDestinationRequests).toBe(0);
        expect(onStatus.mock.calls).toEqual([[statusCode], [statusCode]]);
      } finally {
        await close(source.server);
        await close(destination.server);
      }
    },
  );

  it.each([200, 302, 500])(
    'bounds streamed bodies for HTTP %i',
    async (status) => {
      const { server, url } = await listen((_request, response) => {
        response.writeHead(status, status === 302 ? { location: '/' } : {});
        response.write('0123456789');
        response.end('0123456789');
      });
      try {
        await expect(
          postUpstream(endpoint(url), '{}', {
            ...options,
            maxResponseBytes: 12,
          }),
        ).rejects.toThrow('exceeds size limit');
      } finally {
        await close(server);
      }
    },
  );

  it('reports HTTP error status and body', async () => {
    const { server, url } = await listen((_request, response) => {
      response.writeHead(503).end('unavailable');
    });
    const onStatus = jest.fn();
    try {
      const failure = await postUpstream(endpoint(url), '{}', {
        ...options,
        onStatus,
      }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(UpstreamHttpError);
      expect(failure).toMatchObject({ statusCode: 503, body: 'unavailable' });
      expect(onStatus).toHaveBeenCalledWith(503);
    } finally {
      await close(server);
    }
  });

  it('times out DNS resolution and honors caller cancellation', async () => {
    dnsLookup.mockImplementation(() => new Promise(() => undefined));
    await expect(
      postUpstream(endpoint('http://slow.test/'), '{}', {
        ...options,
        timeoutMs: 30,
      }),
    ).rejects.toThrow('timed out');
    const controller = new AbortController();
    const pending = postUpstream(endpoint('http://slow.test/'), '{}', {
      ...options,
      signal: controller.signal,
    });
    controller.abort(new Error('caller cancelled'));
    await expect(pending).rejects.toThrow('caller cancelled');
  });

  it('surfaces DNS failures and does not resolve an already-cancelled request', async () => {
    dnsLookup.mockRejectedValue(new Error('DNS unavailable'));
    await expect(
      postUpstream(endpoint('http://failure.test/'), '{}', options),
    ).rejects.toThrow('DNS unavailable');
    dnsLookup.mockClear();
    const controller = new AbortController();
    controller.abort(new Error('caller cancelled'));
    await expect(
      postUpstream(endpoint('http://failure.test/'), '{}', {
        ...options,
        signal: controller.signal,
      }),
    ).rejects.toThrow('caller cancelled');
    expect(dnsLookup).not.toHaveBeenCalled();
  });

  it('handles a DNS failure when cancellation occurs during lookup initiation', async () => {
    const controller = new AbortController();
    dnsLookup.mockImplementation(() => {
      controller.abort(new Error('caller cancelled'));
      return Promise.reject(new Error('DNS unavailable'));
    });
    await expect(
      postUpstream(endpoint('http://failure.test/'), '{}', {
        ...options,
        signal: controller.signal,
      }),
    ).rejects.toThrow('caller cancelled');
  });

  it('pins TLS connections while preserving the original hostname and certificate checks', async () => {
    const tls = jest.requireActual<typeof import('node:tls')>('node:tls');
    const connect = jest.spyOn(tls, 'connect');
    const sockets = new Set<import('node:net').Socket>();
    const server = createTcpServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No test server address');
    }
    addresses({ address: '127.0.0.1', family: 4 });
    try {
      await expect(
        postUpstream(endpoint(`https://tls.test:${address.port}`), '{}', {
          ...options,
          timeoutMs: 200,
        }),
      ).rejects.toThrow('timed out');
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connect.mock.calls[0][0]).toMatchObject({
        host: 'tls.test',
        servername: 'tls.test',
        lookup: expect.any(Function),
      });
      expect(connect.mock.calls[0][0]).not.toHaveProperty(
        'rejectUnauthorized',
        false,
      );
      expect(dnsLookup).toHaveBeenCalledTimes(1);
    } finally {
      sockets.forEach((socket) => socket.destroy());
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it.each(['headers', 'stream'])(
    'applies the absolute deadline to slow %s',
    async (mode) => {
      const { server, url } = await listen((_request, response) => {
        if (mode === 'stream') {
          response.writeHead(200);
          response.write('x');
          const timer = setInterval(() => response.write('x'), 10);
          response.on('close', () => clearInterval(timer));
        }
      });
      try {
        await expect(
          postUpstream(endpoint(url), '{}', { ...options, timeoutMs: 80 }),
        ).rejects.toThrow('timed out');
      } finally {
        await close(server);
      }
    },
  );

  it('cancels a response while it is streaming', async () => {
    const controller = new AbortController();
    const { server, url } = await listen((_request, response) => {
      response.write('started');
      setTimeout(() => controller.abort(new Error('caller cancelled')), 20);
    });
    try {
      await expect(
        postUpstream(endpoint(url), '{}', {
          ...options,
          signal: controller.signal,
        }),
      ).rejects.toThrow('caller cancelled');
    } finally {
      await close(server);
    }
  });
});
