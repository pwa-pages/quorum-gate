import { captureProductionTestAnalysis, withProductionTestAnalysis } from './production-test-analysis';
import type { ProductionTestAnalysis } from '@quorum-gate/shared-types';

describe('production test analysis capture', () => {
  it('isolates concurrent captures, redacts errors, and discards tokens afterwards', async () => {
    const first: { listenerId: string; analysis?: ProductionTestAnalysis } = { listenerId: 'one' };
    const second: { listenerId: string; analysis?: ProductionTestAnalysis } = { listenerId: 'two' };
    let firstToken = '';
    let secondToken = '';
    let releaseFirst: () => void = () => undefined;
    const wait = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const outcome = {
      endpoint: {
        id: 'a', name: 'Node', url: 'https://node.example/secret',
        enabled: true, authentication: { type: 'bearer' as const, token: 'secret' },
      },
      status: 'invalid' as const,
      contacted: true,
      error: 'Request to https://node.example/secret failed with secret',
      rawBody: '{"secret":"provider body"}',
    };
    const firstRun = withProductionTestAnalysis(first, async (token) => {
      firstToken = token;
      await wait;
      captureProductionTestAnalysis(token, 'one', [outcome]);
    });
    await withProductionTestAnalysis(second, async (token) => {
      secondToken = token;
      captureProductionTestAnalysis(token, 'one', [outcome]);
      expect(second.analysis).toBeUndefined();
      captureProductionTestAnalysis(token, 'two', [outcome]);
      releaseFirst();
    });
    await firstRun;
    expect(firstToken).not.toBe(secondToken);
    expect(first.analysis?.providers[0]).toMatchObject({
      endpointId: 'a', status: 'invalid', error: expect.stringContaining('[redacted]'),
    });
    expect(second.analysis?.providers[0].status).toBe('invalid');
    expect(JSON.stringify(first.analysis)).not.toContain('secret');
    expect(JSON.stringify(first.analysis)).not.toContain('node.example');
    expect(JSON.stringify(first.analysis)).not.toContain('provider body');
    const previous = first.analysis;
    captureProductionTestAnalysis(firstToken, 'one', []);
    expect(first.analysis).toBe(previous);
  });
});
