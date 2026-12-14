#!/bin/sh
set -eu

cd "$(dirname "$0")/.."

npx nx reset


exec ./node_modules/.bin/nx build dashboard "$@"
