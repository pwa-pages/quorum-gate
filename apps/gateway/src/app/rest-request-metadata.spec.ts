import { ERGO_API_OPERATIONS } from '@quorum-gate/blockchain-ergo';
import type { UpstreamEndpoint } from '@quorum-gate/shared-types';

import { createRestRequestMetadata } from './rest-request-metadata';

const endpoint: UpstreamEndpoint = {
  id: 'a', name: 'Node', enabled: true,
  url: 'https://private-token.example.test/base%2Fsecret?api_key=query-secret',
  authentication: { type: 'bearer', token: '101' },
};

function operation(path: string) {
  const found = ERGO_API_OPERATIONS.find((item) => item.path === path && item.method === 'GET');
  if (!found) {throw new Error('Missing test operation');}
  return found;
}

describe('REST request history redaction', () => {
  it('preserves incoming encoding and parameter order separately from the outgoing URL', () => {
    const metadata = createRestRequestMetadata(
      operation('/blocks/chainSlice'),
      '/rest/private-slug/%62locks/chainSlice?toHeight=%31%30%32&fromHeight=100',
      [endpoint],
    );
    expect(metadata.request).toEqual({
      method: 'GET', incomingPath: '/rest/[redacted]/%62locks/chainSlice?toHeight=%31%30%32&fromHeight=100',
    });
    const url = new URL(endpoint.url);
    url.pathname += '/blocks/chainSlice';
    url.searchParams.append('fromHeight', '100');
    url.searchParams.append('toHeight', '102');
    expect(metadata.upstreamUrl(url, endpoint, 0)).toBe(
      'https://[redacted]/[redacted]/blocks/chainSlice?[redacted]&fromHeight=100&toHeight=102',
    );
  });

  it('redacts arbitrary path parameters, known numeric credentials and redirect targets', () => {
    const metadata = createRestRequestMetadata(
      operation('/blocks/at/{blockHeight}'),
      '/rest/secret/blocks/at/%31%30%31',
      [endpoint],
    );
    expect(metadata.request.incomingPath).toBe('/rest/[redacted]/blocks/at/[redacted]');
    expect(metadata.upstreamUrl(new URL('https://key.example/secret-path?token=abc'), endpoint, 1))
      .toBe('https://[redacted]/[redacted]?[redacted]');
    const strings = createRestRequestMetadata(
      operation('/blocks/{headerId}'), '/rest/secret/blocks/arbitrary-api-key', [endpoint],
    );
    expect(strings.request.incomingPath).toBe('/rest/[redacted]/blocks/[redacted]');
    expect(JSON.stringify({ metadata: metadata.request, strings: strings.request }))
      .not.toMatch(/private-slug|private-token|query-secret|arbitrary-api-key|%31%30%31/);
  });
});
