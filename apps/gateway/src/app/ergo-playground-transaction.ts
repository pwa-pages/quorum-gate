import { blake2b256 } from '@fleet-sdk/crypto';
import { serializeTransaction } from '@fleet-sdk/serializer';
import { parseTree, type Node as JsonNode } from 'jsonc-parser';
import { isRecord } from './errors';

type SignedTransaction = Extract<
  Parameters<typeof serializeTransaction>[0],
  { id: string }
>;

function losslessValue(node: JsonNode, text: string, key?: string): unknown {
  if (node.type === 'number') {
    const token = text.slice(node.offset, node.offset + node.length);
    if (key === 'value' || key === 'amount') {
      if (!/^(0|[1-9]\d*)$/.test(token)) {
        throw new Error('Transaction amounts must be non-negative integers');
      }
      return token;
    }
    if (!Number.isSafeInteger(node.value)) {
      throw new Error('Transaction contains an unsafe numeric value');
    }
    return node.value;
  }
  if (node.type === 'array') {
    return (node.children ?? []).map((child) => losslessValue(child, text));
  }
  if (node.type === 'object') {
    return Object.fromEntries((node.children ?? []).map((property) => {
      const [name, value] = property.children ?? [];
      if (name?.type !== 'string' || !value) {
        throw new Error('Malformed transaction object');
      }
      return [name.value, losslessValue(value, text, String(name.value))];
    }));
  }
  return node.value;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === 'string');
}

function isSignedTransaction(value: unknown): value is SignedTransaction {
  if (!isRecord(value) || typeof value['id'] !== 'string' ||
      !Array.isArray(value['inputs']) || !Array.isArray(value['dataInputs']) ||
      !Array.isArray(value['outputs'])) {
    return false;
  }
  return value['inputs'].every((input: unknown) =>
    isRecord(input) && typeof input['boxId'] === 'string' &&
    isRecord(input['spendingProof']) &&
    typeof input['spendingProof']['proofBytes'] === 'string' &&
    isStringRecord(input['spendingProof']['extension']),
  ) && value['dataInputs'].every((input: unknown) =>
    isRecord(input) && typeof input['boxId'] === 'string',
  ) && value['outputs'].every((output: unknown) =>
    isRecord(output) && typeof output['boxId'] === 'string' &&
    typeof output['transactionId'] === 'string' &&
    typeof output['index'] === 'number' && Number.isSafeInteger(output['index']) &&
    typeof output['ergoTree'] === 'string' &&
    typeof output['creationHeight'] === 'number' && Number.isSafeInteger(output['creationHeight']) &&
    typeof output['value'] === 'string' &&
    Array.isArray(output['assets']) && output['assets'].every((asset: unknown) =>
      isRecord(asset) && typeof asset['tokenId'] === 'string' &&
      typeof asset['amount'] === 'string',
    ) && isStringRecord(output['additionalRegisters']),
  );
}

export function serializePlaygroundTransaction(text: string): string {
  const root = parseTree(text);
  if (!root) {
    throw new Error('Invalid transaction JSON');
  }
  const transaction = losslessValue(root, text);
  if (!isSignedTransaction(transaction)) {
    throw new Error('Discovered transaction lacks required signed transaction fields');
  }
  const bytes = serializeTransaction(transaction).toBytes();
  const unsignedBytes = serializeTransaction({
    ...transaction,
    inputs: transaction.inputs.map((input) => ({
      ...input,
      spendingProof: input.spendingProof && { ...input.spendingProof, proofBytes: '' },
    })),
  }).toBytes();
  const transactionId = Buffer.from(blake2b256(unsignedBytes)).toString('hex');
  if (transactionId !== transaction.id.toLowerCase()) {
    throw new Error('Serialized transaction ID does not match the discovered transaction');
  }
  return Buffer.from(bytes).toString('hex');
}
