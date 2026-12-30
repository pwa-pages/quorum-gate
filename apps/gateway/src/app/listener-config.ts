import { randomUUID } from 'node:crypto';
import { isValidQuorum } from '@quorum-gate/core';
import type { BlockchainHandlerRegistry } from '@quorum-gate/blockchain';
import type {
  RpcListener,
  UpstreamEndpoint,
  VerificationRecord,
} from '@quorum-gate/shared-types';
import type { GatewayRepository } from './repository';
import type { MonitoringStoreApi } from './monitoring-store';
import { validateEndpointUrl } from './upstream';
import {
  BadRequestError,
  errorMessage,
  isRecord,
  requiredString,
} from './errors';

export function normalizeListener(
  value: unknown,
  allowIncomplete: boolean,
  allowInvalidQuorum = false,
  allowLegacyRoles = false,
  blockchainHandlers?: BlockchainHandlerRegistry,
): RpcListener {
  if (!isRecord(value)) {
    throw new BadRequestError('Listener must be a JSON object');
  }
  if (typeof value.enabled !== 'boolean') {
    throw new BadRequestError('Listener enabled must be a boolean');
  }
  if (
    value.diagnosticResponses !== undefined &&
    typeof value.diagnosticResponses !== 'boolean'
  ) {
    throw new BadRequestError('Listener diagnosticResponses must be a boolean');
  }
  const configuredChainId =
    typeof value.blockchain === 'string'
      ? value.blockchain
      : blockchainHandlers?.normalizeListenerChainId(value);

  const listener: RpcListener = {
    id: typeof value.id === 'string' ? value.id : randomUUID(),
    slug: requiredString(value.slug, 'slug'),
    name: requiredString(value.name, 'name'),
    blockchain: configuredChainId as RpcListener['blockchain'],
    enabled: value.enabled,
    quorum: value.quorum as number,
    timeoutMs: value.timeoutMs as number,
    ...(typeof value.diagnosticResponses === 'boolean'
      ? { diagnosticResponses: value.diagnosticResponses }
      : {}),
    endpoints: Array.isArray(value.endpoints)
      ? value.endpoints.map((endpoint) => {
          const legacySubmissionProvider =
            isRecord(endpoint) &&
            value.blockchain === 'ergo' &&
            typeof value.submissionProviderId === 'string' &&
            endpoint.id === value.submissionProviderId;
          return normalizeEndpoint(
            isRecord(endpoint) &&
              value.blockchain === 'ergo' &&
              endpoint.transactionSubmissionEnabled === undefined
              ? { ...endpoint, transactionSubmissionEnabled: legacySubmissionProvider }
              : endpoint,
            allowIncomplete && value.enabled === false,
            allowLegacyRoles,
          );
        })
      : [],
  };
  if (!listener.id || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(listener.slug)) {
    throw new BadRequestError('Listener ID or slug is invalid');
  }
  if (!listener.blockchain || !blockchainHandlers?.get(listener.blockchain)) {
    throw new BadRequestError('Unsupported blockchain');
  }
  if (
    !Number.isSafeInteger(listener.quorum) ||
    listener.quorum < 1 ||
    !Number.isSafeInteger(listener.timeoutMs) ||
    listener.timeoutMs < 100 ||
    listener.timeoutMs > 120000
  ) {
    throw new BadRequestError('Quorum or request timeout is invalid');
  }
  if (
    listener.enabled &&
    listener.blockchain === 'ergo' &&
    !listener.endpoints.some(
      (endpoint) => endpoint.enabled && endpoint.transactionSubmissionEnabled,
    )
  ) {
    throw new BadRequestError(
      'Enable transaction submission on at least one enabled Ergo endpoint',
    );
  }
  const ids = new Set<string>();
  const urls = new Set<string>();
  for (const endpoint of listener.endpoints) {
    if (ids.has(endpoint.id)) {
      throw new BadRequestError('Duplicate endpoint ID');
    }
    ids.add(endpoint.id);
    if (
      !endpoint.url &&
      allowIncomplete &&
      !listener.enabled &&
      !endpoint.enabled
    ) {
      continue;
    }
    let normalizedUrl: string;
    try {
      normalizedUrl = validateEndpointUrl(endpoint.url).href;
    } catch (error) {
      throw new BadRequestError(errorMessage(error));
    }
    if (urls.has(normalizedUrl)) {
      throw new BadRequestError('Duplicate endpoint URL');
    }
    urls.add(normalizedUrl);
  }
  if (listener.enabled && !allowInvalidQuorum) {
    const enabled = listener.endpoints.filter((endpoint) => endpoint.enabled);
    if (!isValidQuorum(listener.quorum, enabled.length)) {
      throw new BadRequestError(
        'Quorum must be a strict majority of enabled endpoints and cannot exceed their number',
      );
    }
  }
  return listener;
}

export function normalizeEndpoint(
  value: unknown,
  allowIncomplete = false,
  allowLegacyRoles = false,
): UpstreamEndpoint {
  if (!isRecord(value)) {
    throw new BadRequestError('Endpoint must be a JSON object');
  }
  if (
    typeof value.name !== 'string' ||
    typeof value.url !== 'string' ||
    typeof value.enabled !== 'boolean' ||
    ('role' in value &&
      (!allowLegacyRoles ||
        !['primary', 'validator'].includes(String(value.role))))
  ) {
    throw new BadRequestError('Endpoint fields are invalid');
  }
  const endpoint: UpstreamEndpoint = {
    id: typeof value.id === 'string' ? value.id : randomUUID(),
    name: value.name,
    url: value.url,
    enabled: value.enabled,
    ...(typeof value.transactionSubmissionEnabled === 'boolean'
      ? { transactionSubmissionEnabled: value.transactionSubmissionEnabled }
      : {}),
  };
  if (
    value.transactionSubmissionEnabled !== undefined &&
    typeof value.transactionSubmissionEnabled !== 'boolean'
  ) {
    throw new BadRequestError(
      'Endpoint transactionSubmissionEnabled must be a boolean',
    );
  }
  if (
    !endpoint.id ||
    (!endpoint.name.trim() && !(allowIncomplete && !endpoint.enabled)) ||
    (!endpoint.url.trim() && !(allowIncomplete && !endpoint.enabled))
  ) {
    throw new BadRequestError('Endpoint ID, name and URL are required');
  }
  if (
    value.clearAuthentication !== true &&
    value.authentication !== undefined
  ) {
    if (!isRecord(value.authentication)) {
      throw new BadRequestError('Endpoint authentication is invalid');
    }
    const authentication = value.authentication;
    if (
      authentication.type === 'bearer' &&
      typeof authentication.token === 'string'
    ) {
      endpoint.authentication = {
        type: 'bearer',
        token: authentication.token,
      };
    } else if (
      authentication.type === 'basic' &&
      typeof authentication.username === 'string' &&
      typeof authentication.password === 'string'
    ) {
      endpoint.authentication = {
        type: 'basic',
        username: authentication.username,
        password: authentication.password,
      };
    } else if (
      authentication.type === 'api-key' &&
      typeof authentication.token === 'string'
    ) {
      endpoint.authentication = {
        type: 'api-key',
        token: authentication.token,
      };
    } else {
      throw new BadRequestError(
        'Endpoint authentication credentials are incomplete',
      );
    }
  }
  return endpoint;
}

export class ListenerConfigurationService {
  constructor(
    private readonly repository: GatewayRepository,
    private readonly listeners: Map<string, RpcListener>,
    private readonly blockchainHandlers: BlockchainHandlerRegistry,
  ) {}

  validate(nextListeners: RpcListener[]): void {
    validateListenerSet(
      nextListeners,
      this.listeners,
      this.blockchainHandlers,
    );
  }

  save(nextListeners: RpcListener[]): void {
    this.repository.saveListeners(nextListeners);
    this.listeners.clear();
    for (const listener of nextListeners) {
      this.listeners.set(listener.id, freezeListener(listener));
    }
  }
}

export function validateListenerSet(
  listeners: RpcListener[],
  existing: Map<string, RpcListener>,
  blockchainHandlers: BlockchainHandlerRegistry,
): void {
  const ids = new Set<string>();
  const slugs = new Set<string>();
  for (const listener of listeners) {
    const prior = existing.get(listener.id);
    const normalized = normalizeListener(
      listener,
      true,
      prior !== undefined && JSON.stringify(prior) === JSON.stringify(listener),
      false,
      blockchainHandlers,
    );
    if (ids.has(normalized.id)) {
      throw new BadRequestError('Duplicate listener ID');
    }
    if (slugs.has(normalized.slug)) {
      throw new BadRequestError('Duplicate listener slug');
    }
    ids.add(normalized.id);
    slugs.add(normalized.slug);
  }
}

export function listenerForApi(
  listener: RpcListener,
  monitoringStore: MonitoringStoreApi,
): Record<string, unknown> {
  const counts = monitoringStore.historyCounts(listener.id);
  const healthyEndpointIds = new Set(
    monitoringStore
      .providerHealth(listener.id)
      .filter((health) => health.status === 'valid')
      .map((health) => health.endpointId),
  );
  return {
    ...stripCredentials(listener),
    quorumValid: isValidQuorum(
      listener.quorum,
      listener.endpoints.filter((endpoint) => endpoint.enabled).length,
    ),
    providerAvailability: listener.endpoints.filter(
      (endpoint) => endpoint.enabled && healthyEndpointIds.has(endpoint.id),
    ).length,
    ...counts,
  };
}

export function stripCredentials<T extends RpcListener>(
  listener: T,
): RpcListener {
  return {
    ...listener,
    endpoints: listener.endpoints.map(({ authentication, ...endpoint }) => ({
      ...endpoint,
      ...(authentication
        ? {
            authenticationConfigured: true,
            authenticationType: authentication.type,
          }
        : {}),
    })),
  };
}

export function withPreservedCredentials(
  value: unknown,
  existing: RpcListener,
): unknown {
  if (!isRecord(value) || !Array.isArray(value.endpoints)) {
    return value;
  }
  return {
    ...value,
    endpoints: value.endpoints.map((endpoint) =>
      isRecord(endpoint)
        ? withPreservedEndpointCredentials(endpoint, existing.endpoints)
        : endpoint,
    ),
  };
}

export function withPreservedEndpointCredentials(
  value: unknown,
  existing: UpstreamEndpoint[],
): unknown {
  if (!isRecord(value) || value.authentication || value.clearAuthentication) {
    return value;
  }
  const prior = existing.find((endpoint) => endpoint.id === value.id);
  return prior?.authentication
    ? { ...value, authentication: prior.authentication }
    : value;
}

export function freezeListener(listener: RpcListener): RpcListener {
  const snapshot = structuredClone(listener);
  for (const endpoint of snapshot.endpoints) {
    if (endpoint.authentication) {
      Object.freeze(endpoint.authentication);
    }
    Object.freeze(endpoint);
  }
  Object.freeze(snapshot.endpoints);
  return Object.freeze(snapshot);
}

export function historyStatistics(history: VerificationRecord[]) {
  const successfulVerifications = history.filter(
    (record) => record.success,
  ).length;
  const rejectedRequests = history.filter(
    (record) => record.outcome === 'rejected',
  ).length;
  const failedVerifications =
    history.length - successfulVerifications - rejectedRequests;
  const latencies = history.map((record) => record.durationMs);
  return {
    successfulVerifications,
    failedVerifications,
    rejectedRequests,
    disagreements: history.reduce(
      (sum, record) => sum + record.disagreements,
      0,
    ),
    timeouts: history.reduce(
      (sum, record) => sum + record.timedOutProviders,
      0,
    ),
    averageLatencyMs: latencies.length
      ? latencies.reduce((sum, latency) => sum + latency, 0) / latencies.length
      : null,
  };
}
