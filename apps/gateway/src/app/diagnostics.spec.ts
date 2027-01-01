import { canonicalLosslessJson } from '@quorum-gate/core';
import { createDiagnostics, type ProviderOutcome } from './diagnostics';
import { compactFailureDiagnostics } from './failure-diagnostic-compaction';
import { ergoDiagnosticIdentityKey } from '@quorum-gate/blockchain-ergo';

const groups = [{ endpointIds: ['a'] }, { endpointIds: ['b'] }];
const outcome = (id: string, body: string): ProviderOutcome => ({
  endpoint: { id, name: id, url: `https://${id}.example`, enabled: true },
  body, normalized: canonicalLosslessJson(body), status: 'valid', contacted: true, httpStatus: 200,
});

describe('structural failure diagnostics', () => {
  it('summarizes large normalized responses before omission and retains precision through compaction', () => {
    const body = (value: string) => `{"padding":"${'x'.repeat(150000)}","value":${value}}`;
    const diagnostics = createDiagnostics(
      [outcome('a', body('9223372036854775807')), outcome('b', body('9223372036854775808'))],
      groups, [], undefined, undefined, undefined, true,
    );
    const summary = {
      baselineGroup: 1, truncated: false,
      differences: [{ group: 2, path: '$["value"]', baseline: '9223372036854775807', value: '9223372036854775808' }],
    };
    expect(diagnostics.structuralDifferences).toEqual(summary);
    expect(diagnostics.endpoints.every((item) => item.responseOmitted?.includes('storage limit'))).toBe(true);
    expect(JSON.stringify(diagnostics)).not.toContain('x'.repeat(1000));
    const compact = compactFailureDiagnostics(diagnostics);
    expect(compact).toMatchObject({ baselineGroup: 1, differences: summary.differences });
    expect(Buffer.byteLength(JSON.stringify(compact))).toBeLessThanOrEqual(16384);
  });

  it('bounds difference count, field lengths and serialized summary size', () => {
    const left = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`key${i}`, 'a'.repeat(2000)]));
    const right = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`key${i}`, 'b'.repeat(2000)]));
    const diagnostics = createDiagnostics(
      [outcome('a', JSON.stringify(left)), outcome('b', JSON.stringify(right))],
      groups, [], undefined, undefined, undefined, true,
    );
    const summary = diagnostics.structuralDifferences;
    if (!summary) {throw new Error('Missing structural differences');}
    expect(summary.truncated).toBe(true);
    expect(summary.differences.length).toBeGreaterThan(0);
    expect(summary.differences.length).toBeLessThanOrEqual(32);
    expect(Buffer.byteLength(JSON.stringify(summary))).toBeLessThanOrEqual(8192);
    for (const difference of summary.differences) {
      expect(Buffer.byteLength(difference.path)).toBeLessThanOrEqual(512);
      expect(Buffer.byteLength(difference.baseline)).toBeLessThanOrEqual(512);
      expect(Buffer.byteLength(difference.value)).toBeLessThanOrEqual(512);
    }
  });

  it('limits the number of short differences even when they fit the byte budget', () => {
    const a = outcome('a', JSON.stringify(Array.from({ length: 60 }, () => 0)));
    const b = outcome('b', JSON.stringify(Array.from({ length: 60 }, () => 1)));
    const summary = createDiagnostics([a, b], groups, [], undefined, undefined, undefined, true).structuralDifferences;
    if (!summary) {throw new Error('Missing structural differences');}
    expect(summary.differences).toHaveLength(32);
    expect(summary.truncated).toBe(true);
  });

  it('omits unsafe groups, including credentials and authorization headers, without leaking paths or values', () => {
    for (const unsafe of [
      '{"key":"secret-token"}', '{"key":"secret\\u002dtoken"}',
      '{"Authorization":"Bearer private"}', '{"secret-token":1}',
    ]) {
      const a = outcome('a', '{"value":1}');
      a.endpoint.authentication = { type: 'bearer', token: 'secret-token' };
      const diagnostics = createDiagnostics([a, outcome('b', unsafe)], groups, [], undefined, undefined, undefined, true);
      expect(diagnostics.structuralDifferences).toEqual({
        baselineGroup: 1, differences: [], truncated: true, groupTruncation: { '2': true },
      });
      expect(JSON.stringify(diagnostics)).not.toContain('secret-token');
      expect(JSON.stringify(diagnostics)).not.toContain('Bearer private');
    }
  });

  it('does not compute a summary unless requested and compares HTTP status', () => {
    const a = outcome('a', '{"value":1}');
    const b = { ...outcome('b', '{"value":1}'), httpStatus: 404 };
    expect(createDiagnostics([a, b], groups, []).structuralDifferences).toBeUndefined();
    expect(createDiagnostics([a, b], groups, [], undefined, undefined, undefined, true).structuralDifferences)
      .toEqual({ baselineGroup: 1, truncated: false, differences: [
        { group: 2, path: '$httpStatus', baseline: '200', value: '404' },
      ] });
  });

  it('distributes a bounded budget across groups and prioritizes numeric and identifier differences', () => {
    const make = (id: string, value: number) => outcome(id, JSON.stringify({
      id, height: value, data: Array.from({ length: 100 }, (_, i) => `${id}-${i}`),
    }));
    const outcomes = [make('a', 1), make('b', 2), make('c', 3), make('d', 4)];
    const diagnostics = createDiagnostics(outcomes, outcomes.map(({ endpoint }) => ({ endpointIds: [endpoint.id] })),
      [], undefined, undefined, undefined, true, { maxBytes: 3000 });
    const summary = diagnostics.structuralDifferences;
    if (!summary) {throw new Error('Missing structural differences');}
    expect(new Set(summary.differences.map((item) => item.group))).toEqual(new Set([2, 3, 4]));
    for (const group of [2, 3, 4]) {
      expect(summary.differences.filter((item) => item.group === group)).toEqual(expect.arrayContaining([
        expect.objectContaining({ path: '$["id"]' }),
        expect.objectContaining({ path: '$["height"]' }),
      ]));
      expect(summary.groupTruncation?.[String(group)]).toBe(true);
    }
    expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThanOrEqual(3000);
  });

  it('uses the remaining serialized budget for complete responses after retaining differences', () => {
    const a = outcome('a', JSON.stringify({ value: 1, padding: 'x'.repeat(700) }));
    const b = outcome('b', JSON.stringify({ value: 2, padding: 'x'.repeat(700) }));
    const diagnostics = createDiagnostics([a, b], groups, [], undefined, undefined, undefined, true, { maxBytes: 1700 });
    expect(Buffer.byteLength(JSON.stringify(diagnostics))).toBeLessThanOrEqual(1700);
    expect(diagnostics.structuralDifferences?.differences).toEqual([
      { group: 2, path: '$["value"]', baseline: '1', value: '2' },
    ]);
    expect(diagnostics.endpoints.some((endpoint) => endpoint.original === a.body || endpoint.original === b.body)).toBe(true);
    expect(diagnostics.endpoints.some((endpoint) => endpoint.responseOmitted)).toBe(true);
  });

  it('summarizes differing Ergo transaction ids rather than unrelated nested fields', () => {
    const a = outcome('a', '{"items":[{"id":"aaa","inputs":[{"value":1}],"outputs":[{"value":2}]}]}');
    const b = outcome('b', '{"items":[{"id":"bbb","inputs":[{"value":3}],"outputs":[{"value":4}]}]}');
    const diagnostics = createDiagnostics([a, b], groups, [], undefined, undefined, undefined, true,
      { identityKey: (path) => ergoDiagnosticIdentityKey('getTxsByAddress', path) });
    expect(diagnostics.structuralDifferences?.differences).toEqual([
      { group: 2, path: '$["items"][0]["id"]', baseline: '"aaa"', value: '"bbb"' },
    ]);
  });

  it('records array length changes and avoids unrelated object details', () => {
    const a = outcome('a', '{"items":[1,2],"item":{"a":1,"b":2,"c":3}}');
    const b = outcome('b', '{"items":[1,2,3],"item":{"x":1,"y":2,"z":3}}');
    const differences = createDiagnostics([a, b], groups, [], undefined, undefined, undefined, true)
      .structuralDifferences?.differences ?? [];
    expect(differences).toEqual(expect.arrayContaining([
      expect.objectContaining({ path: '$["items"].length', baseline: '2', value: '3' }),
      expect.objectContaining({ path: '$["item"]' }),
    ]));
    expect(differences.some((item) => item.path.startsWith('$["item"]['))).toBe(false);
  });
});
