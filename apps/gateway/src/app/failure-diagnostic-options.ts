export const FAILURE_DIAGNOSTIC_MAX_BYTES = 16 * 1024;
export const FAILURE_DIAGNOSTIC_RETENTION_DAYS = 7;
export const FAILURE_DIAGNOSTIC_MAX_RECORDS = 5000;
export const FAILURE_DIAGNOSTIC_PRUNE_BATCH_SIZE = 100;
export const FAILURE_DIAGNOSTIC_MIN_BYTES = 256;

export interface FailureDiagnosticOptions {
  retentionDays?: number;
  maxRecords?: number;
  maxBytes?: number;
}

export interface ResolvedFailureDiagnosticOptions {
  retentionDays: number;
  maxRecords: number;
  maxBytes: number;
}

export function resolveFailureDiagnosticOptions(
  options: FailureDiagnosticOptions = {},
): ResolvedFailureDiagnosticOptions {
  const resolved = {
    retentionDays: options.retentionDays ?? FAILURE_DIAGNOSTIC_RETENTION_DAYS,
    maxRecords: options.maxRecords ?? FAILURE_DIAGNOSTIC_MAX_RECORDS,
    maxBytes: options.maxBytes ?? FAILURE_DIAGNOSTIC_MAX_BYTES,
  };
  if (
    !Number.isSafeInteger(resolved.retentionDays) ||
    resolved.retentionDays < 1
  ) {
    throw new RangeError(
      'Failure diagnostic retentionDays must be a positive safe integer',
    );
  }
  if (!Number.isSafeInteger(resolved.maxRecords) || resolved.maxRecords < 1) {
    throw new RangeError(
      'Failure diagnostic maxRecords must be a positive safe integer',
    );
  }
  if (
    !Number.isSafeInteger(resolved.maxBytes) ||
    resolved.maxBytes < FAILURE_DIAGNOSTIC_MIN_BYTES ||
    resolved.maxBytes > FAILURE_DIAGNOSTIC_MAX_BYTES
  ) {
    throw new RangeError(
      `Failure diagnostic maxBytes must be between ${FAILURE_DIAGNOSTIC_MIN_BYTES} and ${FAILURE_DIAGNOSTIC_MAX_BYTES}`,
    );
  }
  return resolved;
}
