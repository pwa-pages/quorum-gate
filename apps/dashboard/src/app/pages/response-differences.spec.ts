import { responseDifferences } from './response-differences';

describe('response group differences', () => {
  it('compares paths, missing values, arrays and types against the first group', () => {
    const result = responseDifferences({ endpoints: [
      { endpointId: 'a', state: 'completed', group: 1, normalized: '{"result":{"a":[1,2],"gone":null}}' },
      { endpointId: 'b', state: 'completed', group: 2, normalized: '{"result":{"a":[1,3,4],"added":false}}' },
      { endpointId: 'c', state: 'completed', group: 3 },
    ] });
    expect(result.differences).toEqual([
      { group: 2, path: '$["result"]["a"][1]', baseline: '2', value: '3' },
      { group: 2, path: '$["result"]["a"][2]', baseline: '(missing)', value: '4' },
      { group: 2, path: '$["result"]["added"]', baseline: '(missing)', value: 'false' },
      { group: 2, path: '$["result"]["gone"]', baseline: 'null', value: '(missing)' },
    ]);
    expect(result.unavailableGroups).toEqual([3]);
    expect(result.truncated).toBe(false);
  });
  it('limits the number of displayed differences', () => {
    const left = Array.from({ length: 150 }, () => 0);
    const right = Array.from({ length: 150 }, () => 1);
    const result = responseDifferences({ endpoints: [
      { endpointId: 'a', state: 'completed', group: 1, normalized: JSON.stringify(left) },
      { endpointId: 'b', state: 'completed', group: 2, normalized: JSON.stringify(right) },
    ] });
    expect(result.differences).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it('preserves large numeric values and reports malformed groups as unavailable', () => {
    const result = responseDifferences({ endpoints: [
      { endpointId: 'a', state: 'completed', group: 1, normalized: '{"height":9223372036854775807}' },
      { endpointId: 'b', state: 'completed', group: 2, normalized: '{"height":9223372036854775808}' },
      { endpointId: 'c', state: 'completed', group: 3, normalized: '{broken' },
    ] });
    expect(result.differences).toEqual([
      { group: 2, path: '$["height"]', baseline: '9223372036854775807', value: '9223372036854775808' },
    ]);
    expect(result.unavailableGroups).toEqual([3]);
  });

  it('does not silently substitute a different baseline when its payload is unavailable', () => {
    const result = responseDifferences({ endpoints: [
      { endpointId: 'a', state: 'completed', group: 1 },
      { endpointId: 'b', state: 'completed', group: 2, normalized: '{"value":1}' },
      { endpointId: 'c', state: 'completed', group: 3, normalized: '{"value":2}' },
    ] });
    expect(result.differences).toEqual([]);
    expect(result.unavailableGroups).toEqual([1]);
  });

  it('displays precomputed compact differences without requiring legacy payloads', () => {
    const result = responseDifferences({
      format: 'quorumgate-compact-v1',
      endpoints: [
        { endpointId: 'a', state: 'completed', group: 1 },
        { endpointId: 'b', state: 'completed', group: 2 },
      ],
      differences: [
        { group: 2, path: '$["result"]', baseline: '1', value: '2' },
      ],
      payloadsOmitted: true,
      truncated: true,
    });

    expect(result).toEqual({
      differences: [
        { group: 2, path: '$["result"]', baseline: '1', value: '2' },
      ],
      truncated: true,
      unavailableGroups: [],
    });
  });

  it('displays precomputed differences when large responses were omitted', () => {
    const result = responseDifferences({
      endpoints: [
        { endpointId: 'a', state: 'completed', group: 1 },
        { endpointId: 'b', state: 'completed', group: 2 },
      ],
      structuralDifferences: {
        baselineGroup: 1, truncated: false,
        differences: [{ group: 2, path: '$["value"]', baseline: '9223372036854775807', value: '9223372036854775808' }],
      },
    });
    expect(result).toEqual({
      differences: [{ group: 2, path: '$["value"]', baseline: '9223372036854775807', value: '9223372036854775808' }],
      truncated: false, unavailableGroups: [],
    });
  });
});
