#!/usr/bin/env node

const http = require('node:http');
const https = require('node:https');
const { readFileSync } = require('node:fs');
const { extname, join, resolve } = require('node:path');

const fastifyStatic = require('@fastify/static');
const fastify = require('fastify');

const DEFAULT_CONFIG = {
  gatewayUrl: 'http://localhost:8080',
  host: '127.0.0.1',
  port: 4200,
};

function configPathFromArgs(args) {
  const index = args.indexOf('--config');
  if (index < 0) {
    return undefined;
  }
  const path = args[index + 1];
  if (!path || path.startsWith('--')) {
    throw new Error('--config requires a file path');
  }
  if (args.indexOf('--config', index + 1) >= 0) {
    throw new Error('--config may only be specified once');
  }
  return resolve(path);
}

function loadDashboardConfig(configPath) {
  const file = configPath
    ? resolve(configPath)
    : resolve(process.cwd(), 'quorumgate-dashboard.json');
  let input = {};
  try {
    input = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (
      configPath ||
      (error instanceof Error && !('code' in error && error.code === 'ENOENT'))
    ) {
      throw new Error(
        `Unable to load dashboard configuration "${file}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('Dashboard configuration must be a JSON object');
  }
  const allowedKeys = new Set(['gatewayUrl', 'host', 'port']);
  if (Object.keys(input).some((key) => !allowedKeys.has(key))) {
    throw new Error('Dashboard configuration contains an unknown setting');
  }

  const config = { ...DEFAULT_CONFIG, ...input };
  if (typeof config.gatewayUrl !== 'string' || !config.gatewayUrl) {
    throw new Error('gatewayUrl must be a non-empty string');
  }
  if (typeof config.host !== 'string' || !config.host) {
    throw new Error('host must be a non-empty string');
  }
  if (
    !Number.isInteger(config.port) ||
    config.port < 1 ||
    config.port > 65535
  ) {
    throw new Error('port must be an integer between 1 and 65535');
  }
  return config;
}

function createDashboardServer({ gatewayUrl, browserPath, logger = true }) {
  const upstream = new URL(gatewayUrl);

  if (
    !['http:', 'https:'].includes(upstream.protocol) ||
    upstream.username ||
    upstream.password ||
    upstream.pathname !== '/' ||
    upstream.search ||
    upstream.hash
  ) {
    throw new Error('gatewayUrl must be an HTTP(S) origin without credentials');
  }

  const app = fastify({ logger });
  const transport = upstream.protocol === 'https:' ? https : http;

  app.addHook('onRequest', (request, reply, done) => {
    const requestUrl = new URL(request.url, 'http://localhost');
    const pathname = requestUrl.pathname;

    if (pathname !== '/api' && !pathname.startsWith('/api/')) {
      done();
      return;
    }

    reply.hijack();
    const proxy = transport.request(
      new URL(`${requestUrl.pathname}${requestUrl.search}`, upstream),
      {
        method: request.method,
        headers: { ...request.headers, host: upstream.host },
      },
      (response) => {
        reply.raw.writeHead(response.statusCode, response.headers);
        response.on('error', (error) => {
          request.log.error(error, 'Dashboard gateway response failed');
          reply.raw.destroy(error);
        });
        response.pipe(reply.raw);
      },
    );

    proxy.on('error', (error) => {
      if (reply.raw.destroyed) {
        request.log.debug(error, 'Dashboard client disconnected');
        return;
      }
      request.log.error(error, 'Dashboard gateway proxy failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(502, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ error: 'Bad Gateway' }));
      } else {
        reply.raw.destroy(error);
      }
    });
    request.raw.on('aborted', () => proxy.destroy());
    if (pathname === '/api/developer/playground/test-production') {
      reply.raw.on('close', () => {
        if (!reply.raw.writableEnded) {
          proxy.destroy();
        }
      });
    }
    request.raw.pipe(proxy);
  });

  app.register(fastifyStatic, { root: browserPath });
  app.setNotFoundHandler((request, reply) => {
    const pathname = new URL(request.url, 'http://localhost').pathname;

    if (
      (request.method === 'GET' || request.method === 'HEAD') &&
      request.headers.accept?.includes('text/html') &&
      pathname !== '/rpc' &&
      !pathname.startsWith('/rpc/') &&
      !extname(pathname)
    ) {
      return reply.sendFile('index.html');
    }

    return reply.code(404).send({ error: 'Not Found' });
  });

  return app;
}

if (require.main === module) {
  const config = loadDashboardConfig(configPathFromArgs(process.argv.slice(2)));
  const app = createDashboardServer({
    gatewayUrl: config.gatewayUrl,
    browserPath: join(__dirname, 'browser'),
  });

  app
    .listen({
      host: config.host,
      port: config.port,
    })
    .catch((error) => {
      app.log.error(error);
      process.exitCode = 1;
    });
}

module.exports = {
  configPathFromArgs,
  createDashboardServer,
  loadDashboardConfig,
};
