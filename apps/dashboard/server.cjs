#!/usr/bin/env node

const http = require('node:http');
const https = require('node:https');
const { extname, join } = require('node:path');

const fastifyStatic = require('@fastify/static');
const fastify = require('fastify');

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
    throw new Error(
      'GATEWAY_URL must be an HTTP(S) origin without credentials',
    );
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
      request.log.error(error, 'Dashboard gateway proxy failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(502, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify({ error: 'Bad Gateway' }));
      } else {
        reply.raw.destroy(error);
      }
    });
    request.raw.on('aborted', () => proxy.destroy());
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
  const app = createDashboardServer({
    gatewayUrl: process.env.QUORUMGATE_GATEWAY_URL || 'http://localhost:8080',
    browserPath: join(__dirname, 'browser'),
  });

  app
    .listen({
      host: process.env.QUORUMGATE_DASHBOARD_HOST || '127.0.0.1',
      port: Number(process.env.QUORUMGATE_DASHBOARD_PORT || 4200),
    })
    .catch((error) => {
      app.log.error(error);
      process.exitCode = 1;
    });
}

module.exports = { createDashboardServer };
