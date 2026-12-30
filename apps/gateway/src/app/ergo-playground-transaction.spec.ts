import { deserializeTransaction, serializeTransaction } from '@fleet-sdk/serializer';
import { serializePlaygroundTransaction } from './ergo-playground-transaction';

describe('Ergo Playground transaction serialization', () => {
  it('preserves signed inputs, registers and large integer amounts', () => {
    const transaction = {
      id: '00'.repeat(32),
      inputs: [{
        boxId: '11'.repeat(32),
        spendingProof: { proofBytes: 'abcd', extension: { 0: '0402' } },
      }],
      dataInputs: [{ boxId: '22'.repeat(32) }],
      outputs: [{
        boxId: '33'.repeat(32),
        transactionId: '00'.repeat(32),
        index: 0,
        ergoTree: '080100',
        creationHeight: 700,
        value: '9223372036854775807',
        assets: [{ tokenId: '44'.repeat(32), amount: '9007199254740993' }],
        additionalRegisters: { R4: '0402' },
      }],
    };
    const expectedBytes = serializeTransaction(transaction).toBytes();
    transaction.id = deserializeTransaction<typeof transaction>(expectedBytes).id;
    const text = JSON.stringify(transaction)
      .replace('"9223372036854775807"', '9223372036854775807')
      .replace('"9007199254740993"', '9007199254740993');
    const hex = serializePlaygroundTransaction(text);
    expect(hex).toBe(Buffer.from(expectedBytes).toString('hex'));
    const decoded = deserializeTransaction(Buffer.from(hex, 'hex'));
    expect(decoded.id).toBe(transaction.id);
    expect(decoded.outputs[0].value.toString()).toBe('9223372036854775807');
    expect(decoded.outputs[0].assets[0].amount.toString()).toBe('9007199254740993');
    expect(decoded.inputs[0]).toMatchObject({
      spendingProof: { proofBytes: 'abcd', extension: { 0: '0402' } },
    });
    expect(() => serializePlaygroundTransaction(text.replace(transaction.id, 'ff'.repeat(32))))
      .toThrow('Serialized transaction ID does not match');
  });

  it('rejects incomplete or precision-losing transactions', () => {
    expect(() => serializePlaygroundTransaction('{"inputs":[]}'))
      .toThrow('lacks required signed transaction fields');
    expect(() => serializePlaygroundTransaction('{"other":9007199254740993}'))
      .toThrow('unsafe numeric value');
  });
});
