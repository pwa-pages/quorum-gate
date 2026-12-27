import { AsyncLocalStorage } from 'node:async_hooks';
import type { ProviderOutcome } from './diagnostics';

export interface PlaygroundRpcContext {
  signal: AbortSignal;
  captureOutcomes?: (
    outcomes: ProviderOutcome[],
    consensusStrategy: string,
  ) => void;
}

// Only server-created injection contexts can suppress production monitoring.
export const playgroundRpcContext =
  new AsyncLocalStorage<PlaygroundRpcContext>();
