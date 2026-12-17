#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export WRANGLER_SEND_METRICS=false
CLOUDFLARE_ACCOUNT_ID=$(python3 -c 'from release import account; print(account())')
export CLOUDFLARE_ACCOUNT_ID
DOCKER_CONFIG=$(mktemp -d /dev/shm/squishy-docker.XXXXXXXX)
export DOCKER_CONFIG
trap 'rm -rf "$DOCKER_CONFIG"' EXIT
node_modules/.bin/wrangler deploy
