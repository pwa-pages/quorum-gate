import { performance } from 'node:perf_hooks';

import type { FastifyBaseLogger } from 'fastify';

import { JsonRpcError } from '@quorum-gate/blockchain';
import type { RpcListener, VerificationDiagnostics } from '@quorum-gate/shared-types';

import { createDiagnostics } from './diagnostics';
import { isRecord, jsonRpcError } from './errors';
import type { MonitoringStoreApi } from './monitoring-store';
import { RpcRequestVerifier, type RpcVerificationRequest } from './rpc-request-verifier';
import { captureProductionTestAnalysis } from './production-test-analysis';

export interface RpcEntryRequest {
  productionAnalysisToken?: string | string[];
  snapshot: RpcListener;
  endpoints: RpcListener['endpoints'];
  entry: unknown;
  body: string;
  isBatch: boolean;
  parseError?: boolean;
  deadline: number;
}

function isNotification(entry: unknown): boolean {
  return (
    isRecord(entry) &&
    entry.jsonrpc === '2.0' &&
    typeof entry.method === 'string' &&
    (entry.params === undefined || Array.isArray(entry.params) || isRecord(entry.params)) &&
    !Object.prototype.hasOwnProperty.call(entry, 'id')
  );
}

export class RpcEntryProcessor {
  constructor(
    private readonly logger: FastifyBaseLogger,
    private readonly verifier: RpcRequestVerifier,
    private readonly monitoringStore: MonitoringStoreApi,
    private readonly diagnosticMaxBytes: number,
  ) {}

  async process({
    productionAnalysisToken,
    snapshot,
    endpoints,
    entry,
    body,
    isBatch,
    parseError = false,
    deadline,
  }: RpcEntryRequest): Promise<string | undefined> {
    const entryStarted = performance.now();
    const notification = isNotification(entry);
    const request: RpcVerificationRequest = {
      snapshot,
      endpoints,
      entry,
      body,
      isBatch,
      parseError,
      notification,
      deadline,
    };
    const verification = await this.verifier.verify(request);
    const providerOutcomes = verification.providerOutcomes;
    let gatewayResponse = verification.response;
    let errorCode = verification.errorCode;

    if (verification.kind === 'error') {
      if (verification.error instanceof JsonRpcError) {
        errorCode = verification.error.code;
        gatewayResponse = jsonRpcError(
          verification.error.id,
          verification.error.code,
          verification.error.message,
          verification.error.data,
        );
      } else {
        errorCode = -32603;
        this.logger.error({ err: verification.error }, 'RPC request failed');
        const id =
          isRecord(entry) &&
          (typeof entry.id === 'string' ||
            (typeof entry.id === 'number' && Number.isSafeInteger(entry.id)) ||
            entry.id === null)
            ? entry.id
            : null;
        gatewayResponse = jsonRpcError(id, -32603, 'Internal error');
      }
    }

    let diagnostics: VerificationDiagnostics | undefined;
    if (snapshot.diagnosticResponses !== false) {
      try {
        diagnostics = createDiagnostics(
          providerOutcomes,
          verification.details?.groups ?? [],
          verification.normalizationRules,
          body,
          notification ? undefined : gatewayResponse,
          verification.details?.consensus,
          verification.outcome === 'rejected' && verification.consensusStrategy === 'strict-equality',
          { maxBytes: this.diagnosticMaxBytes },
        );
      } catch (error) {
        this.logger.warn({ err: error }, 'Request diagnostics could not be recorded');
      }
    }

    try {
      captureProductionTestAnalysis(productionAnalysisToken, snapshot.id, providerOutcomes, verification.details);
    } catch (error) {
      this.logger.warn({ err: error }, 'Production test analysis could not be captured');
    }
    try {
      this.monitoringStore.record({
        listenerId: snapshot.id,
        blockchain: snapshot.blockchain,
        method: verification.method,
        consensusStrategy: verification.consensusStrategy,
        executionMode: 'quorum-verified',
        quorum: snapshot.quorum,
        totalProviders: endpoints.length,
        agreeingProviders: verification.agreeingProviders,
        disagreements: verification.disagreements,
        disagreeingEndpointIds: verification.disagreeingEndpointIds,
        outcome: verification.outcome,
        errorCode,
        durationMs: performance.now() - entryStarted,
        providers: providerOutcomes,
        ...(verification.details ? { details: verification.details } : {}),
        ...(diagnostics ? { diagnostics } : {}),
        diagnosticsEnabled: snapshot.diagnosticResponses !== false,
      });
    } catch (error) {
      this.logger.warn({ err: error }, 'Monitoring event could not be recorded');
    }

    return notification ? undefined : gatewayResponse;
  }
}
