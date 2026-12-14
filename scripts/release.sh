#!/usr/bin/env bash

set -euo pipefail

VERSION="${1:-}"

# Validate version format
if ! [[ "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-beta\.(0|[1-9][0-9]*))?$ ]]; then
    echo "Invalid version format."	
    echo "Usage: $0 <version>"
    echo "Examples: $0 0.1.1-beta.0 or $0 0.1.1"
    exit 1
fi

TAG="v$VERSION"

# Require a clean working directory
if [[ -n "$(git status --porcelain)" ]]; then
    echo "Working directory is not clean. Commit your changes first."
    exit 1
fi

# Switch to main and synchronize
git switch main
git pull --ff-only origin main
git fetch --tags origin

# Check if tag already exists
if git show-ref --verify --quiet "refs/tags/$TAG"; then
    echo "Tag $TAG already exists."
    exit 1
fi

# Confirm release
echo "Release: $TAG"
echo "Commit: $(git rev-parse HEAD)"

read -r -p "Create and push release tag? [y/N] " CONFIRM

if [[ "$CONFIRM" != "y" && "$CONFIRM" != "Y" ]]; then
    echo "Release cancelled."
    exit 0
fi

# Create and push annotated tag
git tag -a "$TAG" -m "QuorumGate release $VERSION"
git push origin "refs/tags/$TAG"

echo "Release tag $TAG successfully pushed."
echo "GitHub Actions will handle the release."
