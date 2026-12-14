import { createServer } from 'node:http';
import { postUpstream, validateEndpointUrl } from './upstream';

describe('upstream network policy', () => {
  it('rejects private and loopback targets unless explicitly allowed', async () => {
    for (const url of [
      'http://127.0.0.1:8545',
      'http://[::1]:8545',
      'http://[::ffff:7f00:1]:8545',
    ]) {
      await expect(
        postUpstream(
          {
            id: 'local',
            name: 'Local',
            url,
            enabled: true,
          },
          '{}',
          { timeoutMs: 100, maxResponseBytes: 1024, allowPrivate: false },
        ),
      ).rejects.toThrow('private or reserved');
    }
  });

  it('rejects non-HTTP schemes, embedded credentials and URL fragments', () => {
    for (const value of [
      'file:///etc/passwd',
      'http://user:password@example.com/rpc',
      'https://example.com/rpc#fragment',
    ]) {
      expect(() => validateEndpointUrl(value)).toThrow();
    }
  });

  it('pins DNS lookups using the Node all-addresses callback signature', async () => {
    const server = createServer((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end('{"jsonrpc":"2.0","id":1,"result":"ok"}');
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('No test server address');
    }
    try {
      const result = await postUpstream(
        {
          id: 'hostname',
          name: 'Hostname',
          url: `http://localhost:${address.port}/rpc`,
          enabled: true,
        },
        '{}',
        { timeoutMs: 1000, maxResponseBytes: 1024, allowPrivate: true },
      );
      expect(result.body).toContain('"result":"ok"');
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
