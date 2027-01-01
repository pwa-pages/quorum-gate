export function ergoDiagnosticIdentityKey(operationId: string, path: string): string | undefined {
  if (/\["transactions"\]\[\d+\]$/.test(path)) {return 'id';}
  if (operationId === 'getTxsByAddress' && /^\$\["items"\]\[\d+\]$/.test(path)) {return 'id';}
  if (['getUnconfirmedTransactions', 'getUnconfirmedTxsByIds', 'getUnconfirmedTransactionsByErgoTree']
    .includes(operationId) && /^\$\[\d+\]$/.test(path)) {return 'id';}
  return undefined;
}
