const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} = require('node:fs');
const net = require('node:net');
const {
  basename,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} = require('node:path');
const { test } = require('node:test');

const root = resolve(__dirname, '..');
const packageDir = join(root, 'dist/apps/gateway');

function run(command, args, cwd) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    timeout: 120_000,
    env: { ...process.env, NODE_PATH: '', NODE_OPTIONS: '' },
  });
  assert.ifError(result.error);
  assert.equal(
    result.status,
    0,
    `${command}: ${result.stderr}\n${result.stdout}`,
  );
  return result.stdout;
}

async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

test(
  'packed gateway starts its monitoring worker outside the repository',
  { timeout: 180_000 },
  async (t) => {
    assert.ok(
      process.env.PACKAGE_RUNTIME_DIR,
      'Set PACKAGE_RUNTIME_DIR to an existing directory outside the repository',
    );
    const baseDirectory = realpathSync(process.env.PACKAGE_RUNTIME_DIR);
    const fromRoot = relative(realpathSync(root), baseDirectory);
    assert.ok(
      fromRoot.startsWith(`..${sep}`) ||
        fromRoot === '..' ||
        isAbsolute(fromRoot),
      'PACKAGE_RUNTIME_DIR must be outside the repository',
    );
    const directory = mkdtempSync(join(baseDirectory, 'quorum-gate-package-'));

    const manifest = require(join(packageDir, 'package.json'));
    const tarball = join(
      directory,
      `${manifest.name.replace(/^@/, '').replace('/', '-')}-${manifest.version}.tgz`,
    );
    const modules = join(directory, 'node_modules');
    const config = join(directory, 'quorum-gate-package-smoke.json');
    const probe = join(directory, 'quorum-gate-package-smoke-probe.cjs');
    const database = join(directory, 'quorum-gate-package-smoke.sqlite');
    writeFileSync(
      join(directory, 'package.json'),
      JSON.stringify({ name: 'quorum-gate-package-smoke', private: true }),
    );
    let child;
    let exited = false;
    t.after(async () => {
      if (child && !exited && child.pid) {
        const done = new Promise((resolve) => child.once('exit', resolve));
        child.kill();
        await done;
      }
      rmSync(directory, { recursive: true, force: true });
    });

    const pack = JSON.parse(
      run('npm', ['pack', packageDir, '--json', '--ignore-scripts'], directory),
    )[0];
    assert.equal(pack.filename, basename(tarball));
    assert.ok(
      pack.files.some((file) => file.path === 'monitoring-worker.js'),
      'monitoring-worker.js is missing from the npm tarball',
    );
    run(
      'npm',
      [
        'install',
        '--no-save',
        '--no-package-lock',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        tarball,
      ],
      directory,
    );

    const installed = join(modules, ...manifest.name.split('/'));
    const worker = join(installed, 'monitoring-worker.js');
    assert.ok(
      existsSync(worker),
      'monitoring-worker.js is missing from the installed package',
    );
    const port = await unusedPort();
    writeFileSync(
      config,
      JSON.stringify({
        host: '127.0.0.1',
        port,
        databasePath: database,
        logLevel: 'info',
      }),
    );
    writeFileSync(
      probe,
      `
    const threads = require('node:worker_threads');
    const { fileURLToPath } = require('node:url');
    const OriginalWorker = threads.Worker;
    threads.Worker = class extends OriginalWorker {
      constructor(filename, options) {
        super(filename, options);
        const path = filename instanceof URL ? fileURLToPath(filename) : String(filename);
        this.on('online', () => process.stdout.write('PACKAGE_WORKER_ONLINE ' + path + '\\n'));
        this.on('message', (message) => {
          if (message && message.type === 'ready') {
            process.stdout.write('PACKAGE_WORKER_READY ' + path + '\\n');
          }
        });
        this.on('error', (error) => process.stdout.write('PACKAGE_WORKER_ERROR ' + error.message + '\\n'));
        this.on('exit', (code) => process.stdout.write('PACKAGE_WORKER_EXIT ' + code + '\\n'));
      }
    };
  `,
    );
    child = spawn(
      process.execPath,
      [join(installed, 'cli.cjs'), '--config', config],
      {
        cwd: directory,
        env: {
          ...process.env,
          NODE_PATH: '',
          NODE_OPTIONS: `--require=${JSON.stringify(probe)}`,
          NODE_ENV: 'production',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let output = '';
    child.stdout.on('data', (data) => {
      output += data;
    });
    child.stderr.on('data', (data) => {
      output += data;
    });
    child.on('exit', () => {
      exited = true;
    });

    const deadline = Date.now() + 15_000;
    let healthy = false;
    while (Date.now() < deadline) {
      assert.ok(!exited, `Gateway exited before readiness:\n${output}`);
      assert.ok(
        !output.includes('PACKAGE_WORKER_ERROR'),
        `Worker failed:\n${output}`,
      );
      assert.ok(
        !output.includes('PACKAGE_WORKER_EXIT'),
        `Worker exited before readiness:\n${output}`,
      );
      try {
        const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
          signal: AbortSignal.timeout(500),
        });
        healthy = response.ok && (await response.json()).status === 'ok';
      } catch {
        // The server may not have started listening yet.
      }
      if (healthy && output.includes(`PACKAGE_WORKER_READY ${worker}\n`)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.ok(healthy, `Gateway health check did not succeed:\n${output}`);
    assert.ok(
      output.includes(`PACKAGE_WORKER_READY ${worker}\n`),
      `Installed monitoring worker did not become ready:\n${output}`,
    );
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(
      !exited &&
        !output.includes('PACKAGE_WORKER_ERROR') &&
        !output.includes('PACKAGE_WORKER_EXIT'),
      `Gateway or worker failed after starting:\n${output}`,
    );
  },
);
