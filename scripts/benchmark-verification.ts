import { performance } from 'node:perf_hooks';
import { BscRpcHandler } from '../libs/blockchain-bsc/src/lib/bsc-rpc-handler';
import { canonicalJson, canonicalValidatedJson, verifyQuorum } from '../libs/core/src/lib/core';

const handler = new BscRpcHandler();
const request = handler.validateRequest('{"jsonrpc":"2.0","id":1,"method":"eth_getBlockByNumber","params":["0x1",true]}');
const transactions = Array.from({ length: 1000 }, (_, index) => ({
  hash: `0x${index.toString(16).padStart(64, '0')}`,
  from: `0x${'a'.repeat(40)}`,
  to: `0x${'b'.repeat(40)}`,
  value: '0x1234567890',
  input: `0x${'c'.repeat(128)}`,
  transactionIndex: `0x${index.toString(16)}`,
}));
const response = (size: string, hash = '0x1234') => JSON.stringify({
  jsonrpc: '2.0', id: 1, result: { hash, size, number: '0x1', transactions },
});
const responses = [response('0x1'), response('0x2'), response('0x3')];
const disagreement = response('0x4', '0x5678');
const rules = handler.normalizationRules(request);
const reuse = process.argv.includes('--reuse');

function run(values: string[], useReuse = reuse) {
  const parsed = values.map((value, index) => {
    const validated = handler.validateResponse(value, request);
    const normalized = useReuse ? canonicalValidatedJson(validated, rules) : canonicalJson(value, rules);
    return { endpointId: String(index), original: value, normalized };
  });
  return verifyQuorum(parsed, 2, 3);
}

for (let index = 0; index < 3; index++) run(responses);
const samples: number[] = [];
for (let index = 0; index < 10; index++) {
  const start = performance.now();
  const decision = run(responses);
  samples.push(performance.now() - start);
  if (!decision.accepted || decision.original !== responses[0]) throw new Error('Unexpected agreement');
}
const mixed = run([responses[0], responses[1], disagreement]);
if (!mixed.accepted || mixed.groups.map((group) => group.endpointIds.length).join(',') !== '2,1') {
  throw new Error('Unexpected mixed decision');
}
const rejected = run([responses[0], disagreement, response('0x5', '0x9999')]);
if (rejected.accepted) throw new Error('Unexpected acceptance');
for (const values of [
  responses,
  [responses[0], responses[1], disagreement],
  [responses[0], disagreement, response('0x5', '0x9999')],
]) {
  if (JSON.stringify(run(values, false)) !== JSON.stringify(run(values, true))) {
    throw new Error('Original and optimized verification decisions differ');
  }
}
samples.sort((a, b) => a - b);
console.log(JSON.stringify({
  payloadBytes: Buffer.byteLength(responses[0]),
  providers: responses.length,
  mode: reuse ? 'reuse-validated' : 'original',
  iterations: samples.length,
  medianMs: (samples[4] + samples[5]) / 2,
  meanMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
  decisions: 'original and optimized decisions identical for agreement, mixed agreement, and rejection',
}, null, 2));
