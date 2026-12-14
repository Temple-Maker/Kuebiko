#!/bin/bash
set -eu
# Only this job's scratch directory and the fixed decision loop are mounted.
# The Notte control connection, user store, and inbox remain with the host.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
cp scripts/web-planner.mjs "$stage/"
"${SMOLVM:-$HOME/.local/bin/smolvm}" machine run --image "${KUEBIKO_NODE_IMAGE:-node:24-alpine}" --seed-digest-ttl 86400 \
 --no-workspace --cpus 1 --mem 512 --timeout 630s \
 --credential OPENAI=OPENAI_API_KEY@api.openai.com --allow-host api.openai.com \
 -v "$stage:/src:ro" -v "$1:/job" -- node /src/web-planner.mjs
