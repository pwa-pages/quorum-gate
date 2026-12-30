import { parseTree } from 'jsonc-parser';
import {
  canonicalJson,
  canonicalLosslessJson,
  canonicalValidatedJson,
  findJsonTreeNodes,
  jsonStructurallyEqual,
  modifyJsonPath,
  normalizeJson,
  parseStrictJson,
  readJsonPath,
  traverseJsonTree,
  verifyQuorum,
  isValidQuorum,
} from './core';

describe('strict JSON utilities', () => {
  it('traverses nested values using stable object and array paths', () => {
    const root = parseTree('{"items":[{"hash":"0xabc"}]}');
    if (!root) {
      throw new Error('Expected a parsed JSON tree');
    }
    const paths: string[] = [];
    traverseJsonTree(root, (_node, path) => paths.push(JSON.stringify(path)));
    expect(paths).toContain('["items",0,"hash"]');
    expect(findJsonTreeNodes(root, ['items', 0, 'hash'])).toHaveLength(1);
  });

  it('reads and modifies arbitrary nested paths without losing siblings', () => {
    const text = modifyJsonPath(
      '{"result":{"logs":[{"amount":"0x1","status":1}]}}',
      ['result', 'logs', 0, 'amount'],
      '0x2',
    );
    const value = parseStrictJson(text);
    expect(readJsonPath(value, ['result', 'logs', 0, 'amount'])).toBe('0x2');
    expect(readJsonPath(value, ['result', 'logs', 0, 'status'])).toBe(1);
    expect(readJsonPath(value, ['missing'])).toBeUndefined();
  });

  it('ignores object key order and formatting but preserves array order and values', () => {
    expect(
      jsonStructurallyEqual(
        '{ "a": 1, "b": [true, null] }',
        '{"b":[true,null],"a":1}',
      ),
    ).toBe(true);
    expect(jsonStructurallyEqual('{"values":[1,2]}', '{"values":[2,1]}')).toBe(
      false,
    );
    expect(jsonStructurallyEqual('{"value":null}', '{}')).toBe(false);
    expect(jsonStructurallyEqual('{"value":"0xa"}', '{"value":"0xA"}')).toBe(
      false,
    );
  });

  it('detects changed transaction amounts, addresses, hashes, and statuses', () => {
    const receipt = {
      result: {
        transactionHash: '0xabc',
        to: '0x123',
        amount: '0x10',
        status: '0x1',
      },
    };
    for (const [path, changed] of [
      [['result', 'amount'], '0x11'],
      [['result', 'to'], '0x124'],
      [['result', 'transactionHash'], '0xabd'],
      [['result', 'status'], '0x0'],
    ] as Array<[string[], string]>) {
      const changedReceipt = structuredClone(receipt);
      let target = changedReceipt as Record<string, unknown>;
      for (const segment of path.slice(0, -1)) {
        target = target[segment] as Record<string, unknown>;
      }
      target[path[path.length - 1]] = changed;
      expect(
        jsonStructurallyEqual(
          JSON.stringify(receipt),
          JSON.stringify(changedReceipt),
        ),
      ).toBe(false);
    }
  });

  it('rejects duplicate keys, comments, trailing commas, and unsafe numbers', () => {
    for (const invalid of [
      '{"amount":1,"amount":2}',
      '{"amount":1,}',
      '{"amount":1 /* comment */}',
      '{"amount":9007199254740992}',
      '{"amount":1.5}',
      '{"amount":9007199254740991.1}',
      '{"amount":1e-9999}',
    ]) {
      expect(() => parseStrictJson(invalid)).toThrow();
    }
  });

  it('accepts only exactly representable safe integer JSON numbers', () => {
    expect(parseStrictJson('1.000e2')).toBe(100);
    expect(parseStrictJson('9007199254740991')).toBe(Number.MAX_SAFE_INTEGER);
    expect(parseStrictJson('0e9999')).toBe(0);
  });

  it('compares lossless nested JSON numbers without converting them to Number', () => {
    expect(canonicalLosslessJson('9007199254740991')).toBe(
      '9007199254740991',
    );
    expect(canonicalLosslessJson('9007199254740992')).toBe(
      '9007199254740992',
    );
    expect(canonicalLosslessJson('9223372036854775807')).toBe(
      '9223372036854775807',
    );
    expect(canonicalLosslessJson('-9223372036854775808')).toBe(
      '-9223372036854775808',
    );

    const first = canonicalLosslessJson(
      '{"nested":[{"amount":9007199254740992}],"text":"9007199254740992"}',
    );
    const same = canonicalLosslessJson(
      '{"text":"9007199254740992","nested":[{"amount":9007199254740992}]}',
    );
    const different = canonicalLosslessJson(
      '{"nested":[{"amount":9007199254740993}],"text":"9007199254740992"}',
    );
    expect(first).toBe(same);
    expect(first).not.toBe(different);
    expect(first).not.toBe(canonicalLosslessJson('"9007199254740992"'));
  });

  it('rejects malformed or duplicate-key documents during lossless comparison', () => {
    expect(() => canonicalLosslessJson('{"value":1,}')).toThrow();
    expect(() => canonicalLosslessJson('{"value":1,"value":2}')).toThrow(
      'Duplicate JSON object key',
    );
  });

  it('normalizes deterministically, idempotently, and only by explicit rules', () => {
    const first = normalizeJson('{"b":2,"a":{"value":"0xAb"}}');
    const second = normalizeJson(JSON.stringify(first));
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(canonicalJson('{"b":2,"a":1}')).toBe(canonicalJson('{"a":1,"b":2}'));
    expect(
      canonicalJson('{"result":{"time":1}}', [
        { path: ['result', 'time'], replacement: 0 },
      ]),
    ).toBe('{"result":{"time":0}}');
    expect(() => parseStrictJson('')).toThrow();
  });

  it('leaves the document unchanged when a removal rule targets a path that does not resolve', () => {
    const rules = [{ path: ['result', 'size'], replacement: undefined }];
    expect(modifyJsonPath('{"result":null}', ['result', 'size'], undefined)).toBe(
      '{"result":null}',
    );
    expect(
      modifyJsonPath(
        '{"error":{"code":-1,"message":"bad"}}',
        ['result', 'size'],
        undefined,
      ),
    ).toBe('{"error":{"code":-1,"message":"bad"}}');
    expect(() => canonicalJson('{"result":null}', rules)).not.toThrow();
    expect(() =>
      canonicalJson('{"error":{"code":-1,"message":"bad"}}', rules),
    ).not.toThrow();
    expect(canonicalJson('{"result":{"size":"0x1","hash":"0xabc"}}', rules)).toBe(
      canonicalJson('{"result":{"size":"0x2","hash":"0xabc"}}', rules),
    );
  });

  it('canonicalizes validated values identically to text normalization without mutating them', () => {
    const cases = [
      '{"result":{"size":"0x1","hash":"0xabc","transactions":[{"size":"0x2"}]}}',
      '{"result":{"hash":"0xabc"}}',
      '{"result":null}',
      '{"error":{"code":-1,"message":"bad"}}',
      '{"result":{"size":null,"__proto__":{"size":1},"2":"two","1":"one"}}',
      '{"result":[{"size":"0x1"}]}',
    ];
    for (const text of cases) {
      for (const rules of [
        [],
        [{ path: ['result', 'size'], replacement: undefined }],
        [{ path: ['result', '__proto__', 'size'], replacement: undefined }],
      ]) {
        const parsed = parseStrictJson(text);
        const before = JSON.stringify(parsed);
        expect(canonicalValidatedJson(parsed, rules)).toBe(canonicalJson(text, rules));
        expect(JSON.stringify(parsed)).toBe(before);
      }
    }
    expect(() => canonicalValidatedJson({}, [{ path: ['a'], replacement: 1 }])).toThrow();
    expect(() => canonicalValidatedJson([], [{ path: [0], replacement: undefined }])).toThrow();
  });
});

describe('quorum decision', () => {
  const responses = [
    { endpointId: 'c', normalized: 'same', original: 'original c' },
    { endpointId: 'a', normalized: 'same', original: 'original a' },
    { endpointId: 'b', normalized: 'same', original: 'original b' },
    { endpointId: 'd', normalized: 'other', original: 'original d' },
    { endpointId: 'e', normalized: 'other', original: 'original e' },
  ];

  it('groups all votes and selects the stable first original for a majority', () => {
    for (const votes of [responses, [...responses].reverse()]) {
      expect(verifyQuorum(votes, 3, 5)).toEqual({
        accepted: true,
        original: 'original a',
        agreeingProviders: 3,
        groups: [{ endpointIds: ['a', 'b', 'c'] }, { endpointIds: ['d', 'e'] }],
      });
    }
    expect(verifyQuorum(responses, 4, 5).accepted).toBe(false);
    expect(verifyQuorum(responses.slice(0, 3), 4, 5).accepted).toBe(false);
    expect(verifyQuorum(responses.slice(0, 3), 3, 3).accepted).toBe(true);
  });

  it('rejects duplicate votes and invalid thresholds against all enabled endpoints', () => {
    expect(verifyQuorum([responses[0], responses[0]], 2, 3).accepted).toBe(
      false,
    );
    for (const [quorum, count] of [
      [2, 5],
      [0, 0],
      [6, 5],
      [1.5, 2],
    ]) {
      expect(isValidQuorum(quorum, count)).toBe(false);
    }
    for (const quorum of [3, 4, 5]) {expect(isValidQuorum(quorum, 5)).toBe(true);}
  });

  it('accepts three identical, one differing and one missing response with quorum 3 of 5', () => {
    const votes = [
      { endpointId: '5', normalized: 'N', original: 'o5' },
      { endpointId: '11', normalized: 'N', original: 'o11' },
      { endpointId: '12', normalized: 'N', original: 'o12' },
      { endpointId: '2', normalized: 'M', original: 'o2' },
    ];
    const decision = verifyQuorum(votes, 3, 5);
    expect(decision.accepted).toBe(true);
    expect(decision.agreeingProviders).toBe(3);
    expect(decision.groups).toEqual([
      { endpointIds: ['11', '12', '5'] },
      { endpointIds: ['2'] },
    ]);
    expect(verifyQuorum(votes, 5, 5).accepted).toBe(false);
  });
});
