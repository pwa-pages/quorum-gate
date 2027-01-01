import { performance } from 'node:perf_hooks';

import {
  isValidQuorum,
  parseStrictJson,
  StrictEqualityConsensusStrategy,
  type JsonNormalizationRule,
} from '@quorum-gate/core';
import { JsonRpcError, type BlockchainHandlerRegistry } from '@quorum-gate/blockchain';
import type { RpcListener, VerificationDetails } from '@quorum-gate/shared-types';

import { isRecord, jsonRpcError } from './errors';
import type { ProviderOutcome } from './diagnostics';
import type { RpcVerificationService } from './rpc-verification';
import type { MonitoringEvent } from './monitoring-store';

export interface RpcVerificationRequest {
  snapshot: RpcListener;
  endpoints: RpcListener['endpoints'];
  entry: unknown;
  body: string;
  isBatch: boolean;
  parseError: boolean;
  notification: boolean;
  deadline: number;
}

interface VerificationState {
  response?: string;
  providerOutcomes: ProviderOutcome[];
  agreeingProviders: number;
  disagreements: number;
  disagreeingEndpointIds: readonly string[];
  outcome: MonitoringEvent['outcome'];
  errorCode: number | null;
  method: string | null;
  consensusStrategy: string;
  details?: VerificationDetails;
  normalizationRules: JsonNormalizationRule[];
}

type RpcVerificationResult =
  | ({ kind: 'verified' } & VerificationState & { response: string })
  | ({ kind: 'error'; error: unknown } & VerificationState);

export class RpcRequestVerifier {
  constructor(
    private readonly blockchainHandlers: BlockchainHandlerRegistry,
    private readonly verification: RpcVerificationService,
  ) {}

  async verify(request: RpcVerificationRequest): Promise<RpcVerificationResult> {
    const state: VerificationState = {
      providerOutcomes: [],
      agreeingProviders: 0,
      disagreements: 0,
      disagreeingEndpointIds: [],
      outcome: 'failed',
      errorCode: null,
      method: null,
      consensusStrategy: '',
      normalizationRules: [],
    };

    try {
      if (request.parseError) {
        throw new JsonRpcError(-32700, 'Parse error');
      }

      let validatedEntry = request.entry;
      if (request.isBatch) {
        try {
          validatedEntry = parseStrictJson(request.body);
        } catch {
          throw new JsonRpcError(-32600, 'Invalid Request');
        }
      }

      const handler = this.blockchainHandlers.get(request.snapshot.blockchain);
      if (!handler) {
        throw new JsonRpcError(-32005, 'Blockchain handler unavailable');
      }

      const validationBody =
        request.notification && isRecord(request.entry)
          ? JSON.stringify({ ...request.entry, id: null })
          : request.body;
      const validationValue =
        request.notification && isRecord(validatedEntry)
          ? { ...validatedEntry, id: null }
          : validatedEntry;
      const rpcRequest = handler.validateParsedRequest
        ? handler.validateParsedRequest(validationValue)
        : handler.validateRequest(validationBody);
      state.method = rpcRequest.method;

      if (!isValidQuorum(request.snapshot.quorum, request.endpoints.length)) {
        state.outcome = 'rejected';
        state.errorCode = -32001;
        state.response = jsonRpcError(rpcRequest.id, -32001, 'Invalid quorum configuration', {
          required: request.snapshot.quorum,
          enabled: request.endpoints.length,
        });
        return { kind: 'verified', ...state, response: state.response };
      }

      const strategy =
        handler.consensusStrategy?.(rpcRequest) ?? new StrictEqualityConsensusStrategy();
      state.consensusStrategy = strategy.id;
      state.normalizationRules = handler.normalizationRules(rpcRequest);
      const providerOutcomes = await this.verification.collectProviderOutcomes({
        endpoints: request.endpoints,
        quorum: request.snapshot.quorum,
        timeoutMs: Math.max(0, request.deadline - performance.now()),
        request: rpcRequest,
        requestBody: validationBody,
        handler,
        strategy,
      });
      state.providerOutcomes = providerOutcomes;

      const valid = providerOutcomes.filter(
        (
          provider,
        ): provider is ProviderOutcome & {
          body: string;
          normalized: string;
        } => provider.body !== undefined && provider.normalized !== undefined,
      );
      const decision = strategy.evaluate({
        responses: valid.map((provider) => ({
          endpointId: provider.endpoint.id,
          original: provider.body,
          normalized: provider.normalized,
        })),
        requiredQuorum: request.snapshot.quorum,
        totalEndpoints: request.endpoints.length,
        remainingEndpoints: 0,
        finished: true,
      });
      if (decision.state === 'pending') {
        throw new Error('Consensus strategy returned pending after collection finished');
      }

      const accepted = decision.state === 'accepted';
      state.agreeingProviders = decision.supportingEndpoints.length;
      state.disagreements = decision.disagreeingEndpoints.length;
      state.disagreeingEndpointIds = decision.disagreeingEndpoints;
      const selected =
        decision.state === 'accepted'
          ? valid.find((provider) => provider.endpoint.id === decision.endpointId)
          : undefined;
      if (decision.state === 'accepted' && !selected) {
        throw new Error('Consensus strategy selected an unavailable response');
      }

      state.response = selected
        ? selected.body
        : jsonRpcError(rpcRequest.id, -32001, 'Quorum verification failed', {
            required: request.snapshot.quorum,
            agreeing: state.agreeingProviders,
            groups: decision.groups.map((group) => group.endpointIds.length),
          });
      state.outcome = selected ? 'success' : 'rejected';
      state.errorCode = selected ? null : -32001;
      state.details = {
        groups: decision.groups.map((group) => ({
          endpointIds: [...group.endpointIds],
          count: group.endpointIds.length,
        })),
        consensus: {
          strategy: strategy.id,
          agreement: strategy.agreement,
          requiredQuorum: request.snapshot.quorum,
          validResponses: decision.validResponses,
          decision: accepted ? 'accepted' : 'rejected',
          ...(selected ? { selectedEndpoint: selected.endpoint.id } : {}),
          ...(!accepted && decision.state === 'rejected'
            ? { rejectionReason: decision.validResponses < request.snapshot.quorum ? 'Insufficient valid responses' : decision.reason }
            : {}),
          ...(decision.diagnostics ? { diagnostics: decision.diagnostics } : {}),
        },
        outcomes: providerOutcomes.map((provider) => {
          let status: VerificationDetails['outcomes'][number]['status'];
          if (provider.status === 'valid') {
            status = accepted ? 'matching' : 'unresolved';
            if (decision.disagreeingEndpoints.includes(provider.endpoint.id)) {
              status = 'disagreeing';
            }
          } else if (provider.status === 'invalid') {
            status = 'invalid';
          } else {
            status = provider.status;
          }
          return {
            endpointId: provider.endpoint.id,
            endpointName: provider.endpoint.name,
            status,
          };
        }),
      };

      return { kind: 'verified', ...state, response: state.response };
    } catch (error) {
      return { kind: 'error', ...state, error };
    }
  }
}
