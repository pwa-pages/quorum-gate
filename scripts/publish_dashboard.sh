./build-dashboard.sh

npx nx package dashboard
#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

cd "$ROOT_DIR/../dist/apps/dashboard/"

VERSION=$(node -p "require('./package.json').version")

# Automatically determine the npm tag
if [[ "${VERSION%%+*}" == *-* ]]; then
  TAG="beta"
else
  TAG="latest"
fi

echo "Publishing @pebblerye/quorum-gate-dashboard"
echo "Version: $VERSION"
echo "Tag: $TAG"

npm pack --dry-run
npm publish --access public --tag "$TAG"

