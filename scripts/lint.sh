#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

npx nx run-many -t lint --skip-nx-cache --max-warnings=0
