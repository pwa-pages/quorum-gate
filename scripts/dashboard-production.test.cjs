const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync, statSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const root = resolve(__dirname, '..');
const distribution = join(root, 'dist/apps/dashboard');

test('dashboard build includes the standalone runtime and browser output', () => {
  for (const file of ['server.cjs', 'package.json', 'browser/index.html']) {
    assert.ok(statSync(join(distribution, file)).isFile(), file);
  }
  for (const file of ['server.cjs', 'package.json']) {
    assert.equal(
      readFileSync(join(distribution, file), 'utf8'),
      readFileSync(join(root, 'apps/dashboard', file), 'utf8'),
    );
  }
});

test('dashboard distribution is ready for npm packaging', () => {
  const result = spawnSync(
    'npm',
    ['pack', '--dry-run', '--json', '--ignore-scripts'],
    { cwd: distribution, encoding: 'utf8' },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  const [pack] = JSON.parse(result.stdout);
  assert.equal(pack.name, '@pebblerye/quorum-gate-dashboard');
  const files = new Set(pack.files.map((file) => file.path));
  for (const file of [
    'server.cjs',
    'package.json',
    'browser/index.html',
    'LICENSE',
  ]) {
    assert.ok(files.has(file), file);
  }
  assert.ok([...files].some((file) => /^browser\/main-.*\.js$/.test(file)));
  const manifest = JSON.parse(
    readFileSync(join(distribution, 'package.json'), 'utf8'),
  );
  assert.equal(manifest.bin['quorum-gate-dashboard'], './server.cjs');
  assert.ok(manifest.dependencies.fastify);
  assert.ok(manifest.dependencies['@fastify/static']);
});
