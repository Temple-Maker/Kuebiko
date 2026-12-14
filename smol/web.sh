#!/bin/bash
set -eu
# Only this job's scratch directory and the fixed decision loop are mounted.
# The Notte control connection, user store, and inbox remain with the host.
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/scripts" "$stage/lib/autonomy"
cp scripts/web-planner.mjs "$stage/scripts/"
cp lib/autonomy/planner-settings.mjs "$stage/lib/autonomy/"
"${SMOLVM:-$HOME/.local/bin/smolvm}" machine run --image "${KUEBIKO_NODE_IMAGE:-node:24-alpine}" --seed-digest-ttl 86400 \
 --no-workspace --cpus 1 --mem 512 --timeout 630s \
 --credential OPENAI=OPENAI_API_KEY@api.openai.com --allow-host api.openai.com \
 -e "KUEBIKO_PLANNER_MODEL=${KUEBIKO_PLANNER_MODEL:?}" \
 -v "$stage:/src:ro" -v "$1:/job" -- node /src/scripts/web-planner.mjs
