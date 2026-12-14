const { copyFileSync } = require('node:fs');
const { join, resolve } = require('node:path');

const root = resolve(__dirname, '..');

for (const [app, files] of [
  ['gateway', ['package.json', 'cli.cjs']],
  ['dashboard', ['package.json', 'server.cjs']],
]) {
  for (const file of files) {
    copyFileSync(
      join(root, 'apps', app, file),
      join(root, 'dist', 'apps', app, file),
    );
  }
  copyFileSync(
    join(root, 'LICENSE'),
    join(root, 'dist', 'apps', app, 'LICENSE'),
  );
}
