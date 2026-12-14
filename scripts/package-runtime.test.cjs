const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');

const { createDashboardServer } = require('../apps/dashboard/server.cjs');

test('dashboard serves SPA routes and proxies API requests and failures', async (t) => {
  const browserPath = mkdtempSync(join(tmpdir(), 'quorumgate-dashboard-'));
  writeFileSync(join(browserPath, 'index.html'), '<h1>Dashboard</h1>');
  t.after(() => rmSync(browserPath, { recursive: true, force: true }));

  const gateway = http.createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          url: request.url,
          authorization: request.headers.authorization,
          body,
        }),
      );
    });
  });
  await new Promise((resolve) => gateway.listen(0, '127.0.0.1', resolve));
  t.after(() => gateway.close());

  const app = createDashboardServer({
    gatewayUrl: `http://127.0.0.1:${gateway.address().port}`,
    browserPath,
    logger: false,
  });
  const address = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const page = await fetch(`${address}/listeners/123`, {
    headers: { accept: 'text/html' },
  });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Dashboard/);
  assert.equal((await fetch(`${address}/missing.js`)).status, 404);
  assert.equal(
    (
      await fetch(`${address}/rpc/missing`, {
        headers: { accept: 'text/html' },
      })
    ).status,
    404,
  );

  const response = await fetch(`${address}/api/listeners?test=1`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer test',
      'content-type': 'application/json',
    },
    body: '{"name":"test"}',
  });
  assert.equal(response.status, 201);
  assert.deepEqual(await response.json(), {
    url: '/api/listeners?test=1',
    authorization: 'Bearer test',
    body: '{"name":"test"}',
  });

  const absoluteForm = await new Promise((resolve, reject) => {
    const request = http.get(
      `${address}/`,
      { path: 'http://untrusted.invalid/api/health?test=1' },
      (result) => {
        let body = '';
        result.setEncoding('utf8');
        result.on('data', (chunk) => {
          body += chunk;
        });
        result.on('end', () => resolve({ status: result.statusCode, body }));
        result.on('error', reject);
      },
    );
    request.on('error', reject);
  });
  assert.equal(absoluteForm.status, 201);
  assert.equal(JSON.parse(absoluteForm.body).url, '/api/health?test=1');

  await new Promise((resolve, reject) =>
    gateway.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    }),
  );
  const failure = await fetch(`${address}/api/health`);
  assert.equal(failure.status, 502);
  assert.deepEqual(await failure.json(), { error: 'Bad Gateway' });
});

test('dashboard rejects invalid gateway origins', () => {
  for (const gatewayUrl of [
    'file:///tmp/test',
    'http://user:password@localhost',
    'http://localhost/api',
    'http://localhost/?test=1',
  ]) {
    assert.throws(() =>
      createDashboardServer({ gatewayUrl, browserPath: '/tmp', logger: false }),
    );
  }
});
