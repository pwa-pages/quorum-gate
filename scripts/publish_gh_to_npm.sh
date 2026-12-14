#gh auth login
#npm login

#!/usr/bin/env bash

set -euo pipefail

VERSION="${1:-}"
REPO="pwa-pages/quorum-gate"

# Validate version
if ! [[ "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-beta\.(0|[1-9][0-9]*))?$ ]]; then
    echo "Usage: $0 <version>"
    exit 1
fi

TAG="v$VERSION"

if [[ "$VERSION" == *-* ]]; then
    NPM_TAG="beta"
else
    NPM_TAG="latest"
fi

# Check required tools
for TOOL in gh npm tar; do
    if ! command -v "$TOOL" >/dev/null 2>&1; then
        echo "Required tool not found: $TOOL"
        exit 1
    fi
done

# Find successful release workflow
RUN_ID=$(gh run list \
    --repo "$REPO" \
    --workflow quorum-gate-release.yml \
    --branch "$TAG" \
    --status success \
    --limit 1 \
    --json databaseId \
    --jq '.[0].databaseId // empty')

if [[ -z "$RUN_ID" ]]; then
    echo "No successful release workflow found for $TAG"
    exit 1
fi

# Create temporary download directory
WORK_DIR=$(mktemp -d)
trap 'rm -rf "$WORK_DIR"' EXIT

# Download release artifacts
echo "Downloading release artifacts..."

gh run download "$RUN_ID" \
    --repo "$REPO" \
    --name "quorum-gate-$VERSION" \
    --dir "$WORK_DIR"

GATEWAY="$WORK_DIR/gateway/pebblerye-quorum-gate-$VERSION.tgz"
DASHBOARD="$WORK_DIR/dashboard/pebblerye-quorum-gate-dashboard-$VERSION.tgz"

# Verify both packages
for PACKAGE in "$GATEWAY" "$DASHBOARD"; do
    if [[ ! -f "$PACKAGE" ]]; then
        echo "Package not found: $PACKAGE"
        exit 1
    fi

    echo
    echo "Verifying: $(basename "$PACKAGE")"

    gh attestation verify "$PACKAGE" \
        --repo "$REPO" \
        --source-ref "refs/tags/$TAG"

    echo
    echo "Package contents:"
    tar -tzf "$PACKAGE"
done

# Check npm authentication
echo
echo "Publishing as: $(npm whoami)"

# Confirm publication
echo
echo "Release: $TAG"
echo "npm dist-tag: $NPM_TAG"
echo "GitHub workflow run: $RUN_ID"
echo

read -r -p "Publish both packages to npm? [y/N] " CONFIRM

if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
    echo "Publication cancelled."
    exit 0
fi

# Publish exact attested packages
npm publish "$GATEWAY" --tag "$NPM_TAG"
npm publish "$DASHBOARD" --tag "$NPM_TAG"

# Verify publication
echo
echo "Published versions:"

npm view "@pebblerye/quorum-gate@$NPM_TAG" version
npm view "@pebblerye/quorum-gate-dashboard@$NPM_TAG" version

echo
echo "Publication completed successfully."
