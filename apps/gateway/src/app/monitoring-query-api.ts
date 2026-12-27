import type { MonitoringQueries } from './monitoring-queries';

export type MonitoringQueryApi = {
  [K in keyof MonitoringQueries]: MonitoringQueries[K] extends (
    ...args: infer A
  ) => infer R
    ? (...args: A) => Promise<R>
    : never;
};
