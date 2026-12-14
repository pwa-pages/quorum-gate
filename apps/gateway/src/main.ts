import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

import { createApp } from './app/app';
import { configPathFromArgs, loadConfig } from './app/config';

const startupStartedAt = performance.now();
const configStartedAt = performance.now();
const config = loadConfig(configPathFromArgs(process.argv.slice(2)));
const configDurationMs = performance.now() - configStartedAt;
const builtDashboardPath = resolve(__dirname, '../dashboard/browser');
const dashboardPath =
  process.env.NODE_ENV === 'production' && existsSync(builtDashboardPath)
    ? builtDashboardPath
    : undefined;
const appStartedAt = performance.now();
const server = createApp({ dashboardPath, config });
if (process.env.NODE_ENV === 'production' && !dashboardPath) {
  server.log.warn('Dashboard assets not found; serving the gateway API only');
}
const appInitializationDurationMs = performance.now() - appStartedAt;

server
  .listen({ port: config.port, host: config.host })
  .then((address) => {
    server.log.info(
      {
        configDurationMs: Math.round(configDurationMs),
        appInitializationDurationMs: Math.round(appInitializationDurationMs),
        startupToReadyDurationMs: Math.round(
          performance.now() - startupStartedAt,
        ),
        address,
      },
      'QuorumGate HTTP server ready',
    );
  })
  .catch((error: unknown) => {
    server.log.error(error);
    server.close().catch((closeError: unknown) => server.log.error(closeError));
    process.exitCode = 1;
  });
