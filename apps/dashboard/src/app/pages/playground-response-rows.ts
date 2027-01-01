import type { ExecutionResult, ProductionTestResult } from '../playground-session';
import type { ResponseRow } from './playground-responses';
import { groupLabel, structuralGroups } from './playground-view';

export const CLIENT_RESPONSE_ID = 'client-response';

export function directResponseRows(result: ExecutionResult): ResponseRow[] {
  const groups = structuralGroups(result.providerOutcomes);
  return result.selectedProviders.map((provider) => {
    const outcome = result.providerOutcomes.find((item) => item.providerId === provider.id);
    const group = groups.findIndex((ids) => ids.includes(provider.id));
    const rpcError = outcome?.jsonRpcError;
    return {
      id: provider.id,
      name: provider.name || provider.id,
      httpStatus: outcome?.httpStatus,
      status: outcome?.status ?? 'not dispatched',
      failed: group < 0,
      durationMs: outcome?.durationMs,
      size: outcome?.rawResponse ? outcome.responseSize : undefined,
      group: group < 0 ? '' : groupLabel(group),
      body: outcome?.rawResponse ?? '',
      normalized: outcome?.normalizedResponse,
      errors: [
        ...(outcome?.transportError ? [outcome.transportError] : []),
        ...(rpcError ? [`JSON-RPC error ${rpcError.code}: ${rpcError.message}`] : []),
      ],
      limited: Boolean(outcome?.incomplete || /size limit/i.test(outcome?.transportError ?? '')),
    };
  });
}

/** The response returned to the client, followed by what each provider sent. */
export function productionResponseRows(result: ProductionTestResult): ResponseRow[] {
  const rpcError = result.jsonRpcError;
  const client: ResponseRow = {
    id: CLIENT_RESPONSE_ID,
    name: 'Client response (gateway)',
    httpStatus: result.httpStatus,
    status: result.status,
    failed: result.status !== 'accepted',
    durationMs: result.durationMs,
    size: result.rawResponse ? result.responseSize : undefined,
    group: '',
    body: result.rawResponse,
    errors: [
      ...(result.transportError ? [result.transportError] : []),
      ...(rpcError ? [`JSON-RPC error ${rpcError.code}: ${rpcError.message}`] : []),
    ],
    limited: false,
  };
  const groups = result.analysis?.groups ?? [];
  const providers = (result.analysis?.providers ?? []).map((provider) => {
    const response = result.providerResponses?.find((item) => item.endpointId === provider.endpointId);
    const group = groups.findIndex((item) => item.endpointIds.includes(provider.endpointId));
    return {
      id: provider.endpointId,
      name: provider.endpointName || provider.endpointId,
      httpStatus: provider.httpStatus,
      status: provider.status,
      failed: provider.status !== 'valid',
      durationMs: provider.latencyMs,
      size: response?.size,
      group: group < 0 ? '' : groupLabel(group),
      body: response?.body ?? '',
      errors: provider.error ? [provider.error] : [],
      limited: response?.omitted === 'size-limit',
      missing:
        response?.omitted === 'credentials'
          ? 'Withheld: the response body contained a provider credential.'
          : 'No response body: the provider failed, or the request finished before it answered.',
    };
  });
  return [client, ...providers];
}
