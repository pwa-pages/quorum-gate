import type {
  ExecutionResult,
  PlaygroundTestCase,
  ProviderExecution,
} from '../playground-session';

export type InspectorTab = 'request' | 'responses' | 'differences' | 'consensus';

const STATUS_LABELS: Record<string, [label: string, short: string]> = {
  'not-executed': ['Not executed', '—'],
  running: ['Running', 'Running'],
  identical: ['Identical', 'Identical'],
  'identical-after-normalization': ['Identical after normalization', 'Normalized match'],
  'json-differences': ['JSON differences', 'Differs'],
  'insufficient-responses': ['Insufficient responses', 'Insufficient'],
  'no-successful-responses': ['No successful responses', 'No responses'],
  'unsupported-rpc-method': ['Unsupported RPC method', 'Unsupported'],
  'invalid-request': ['Invalid request', 'Invalid'],
  'execution-error': ['Execution error', 'Error'],
  cancelled: ['Cancelled', 'Cancelled'],
};

export function comparisonLabel(status: string, short = false): string {
  return STATUS_LABELS[status]?.[short ? 1 : 0] ?? status;
}

export function evaluateQuorum(result: ExecutionResult, quorum: number | null) {
  const evaluations = result.consensusEvaluations;
  if (!evaluations || evaluations.status !== 'evaluated') {
    return evaluations;
  }

  const decision = evaluations.decisions.find((item) => item.quorum === quorum);
  if (!decision) {
    return {
      status: 'invalid-quorum' as const,
      reason: `Quorum must be a strict majority of the ${result.selectedProviderCount} selected providers and no greater than that count.`,
    };
  }

  const selected = result.providerOutcomes.find(
    (provider) => provider.providerId === decision.endpointId,
  );

  return {
    status: 'evaluated' as const,
    strategy: evaluations.strategy,
    agreement: evaluations.agreement,
    ...decision,
    ...(selected ? { selectedResponse: selected.rawResponse } : {}),
  };
}

export function providerName(result: ExecutionResult, providerId: string): string {
  return (
    result.selectedProviders.find((provider) => provider.id === providerId)?.name ||
    providerId
  );
}

/** Groups comparable responses by exact equality of their comparison documents. */
export function structuralGroups(outcomes: ProviderExecution[]): string[][] {
  const groups = new Map<string, string[]>();
  for (const outcome of outcomes) {
    if (outcome.status !== 'success' && outcome.status !== 'null-result') {
      continue;
    }
    const key = outcome.normalizedResponse ?? outcome.rawResponse;
    groups.set(key, [...(groups.get(key) ?? []), outcome.providerId]);
  }
  return [...groups.values()]
    .map((ids) => ids.sort())
    .sort((a, b) => b.length - a.length || a[0].localeCompare(b[0]));
}

export function groupLabel(index: number): string {
  return index < 26 ? String.fromCharCode(65 + index) : String(index + 1);
}

export function formatDuration(duration?: number): string {
  return typeof duration === 'number' ? `${duration.toFixed(1)} ms` : '—';
}

export function formatSize(bytes?: number): string {
  if (typeof bytes !== 'number') {
    return '—';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KiB`
    : `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

export function copyText(text: string): void {
  void navigator.clipboard?.writeText(text);
}

export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  URL.revokeObjectURL(url);
}

export function buildCurl(
  listener: { blockchain: string; slug: string } | undefined,
  testCase: PlaygroundTestCase,
  request: PlaygroundTestCase['request'],
  requestText = JSON.stringify(request),
): { command: string } | { error: string } {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  if (listener?.blockchain !== 'ergo') {
    const url = listener ? `/rpc/${listener.slug}` : '/rpc/selected-listener';
    return { command: `curl --request POST --header 'content-type: application/json' --data ${quote(requestText)} '${url}'` };
  }
  const match = /^(GET|HEAD|POST) (\/\S+)$/.exec(testCase.method);
  if (!match || request.restOperationId !== testCase.originalRequest?.restOperationId) {
    return { error: 'Unable to construct curl for this REST operation' };
  }
  let missingParameter = false;
  const path = match[2].replace(/\{([^}]+)\}/g, (_placeholder, name: string) => {
    const value = request.pathParameters?.[name];
    if (typeof value !== 'string' || value.length === 0) {
      missingParameter = true;
      return '';
    }
    return encodeURIComponent(value);
  });
  if (missingParameter) {
    return { error: 'Provide all REST path parameters before copying curl' };
  }
  const query = new URLSearchParams(request.queryParameters ?? {}).toString();
  const url = `${location.origin}/rest/${encodeURIComponent(listener.slug)}${path}${query ? `?${query}` : ''}`;
  const method = match[1] === 'HEAD' ? '--head' : `--request ${match[1]}`;
  const body = typeof request.body === 'string'
    ? ` --header 'content-type: application/json' --data-raw ${quote(request.body)}`
    : '';
  return { command: `curl ${method}${body} ${quote(url)}` };
}
