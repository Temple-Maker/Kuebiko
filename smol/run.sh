#!/usr/bin/env bash
# Never source untrusted shell text or mount a directory containing .env.
set -eo pipefail
cd "$(dirname "$0")/.."
if [[ "${KUEBIKO_ENV_LOADED:-}" != 1 ]]; then
  exec node --env-file-if-exists=.env --input-type=module -e '
    import {spawnSync} from "node:child_process";
    process.exit(spawnSync("bash",process.argv.slice(1),{stdio:"inherit",env:{...process.env,KUEBIKO_ENV_LOADED:"1"}}).status ?? 1)
  ' smol/run.sh "$@"
fi
chore=${1:-pay-electric-bill}
case "$chore" in pay-electric-bill|pay-therapy-bill|dispute-duplicate-charge|book-appointment|submit-form) ;; *) exit 2;; esac
smol=${SMOLVM:-$(command -v smolvm || echo "$HOME/.local/bin/smolvm")}
shared="${DATA_DIR:-$PWD/.data}"
mkdir -p "$shared"
shared=$(cd "$shared" && pwd)
stage=$(mktemp -d)
cleanup() {
  if [[ -n "$bridge" ]]; then kill "$bridge" 2>/dev/null || true; fi
  rm -rf "$stage"
}
trap cleanup EXIT
cp -R lib scripts package.json package-lock.json tsconfig.json "$stage/"
hosts=(registry.npmjs.org)
if [[ "$chore" == pay-electric-bill ]]; then BROWSER_MODE=notte; fi
if [[ -z "$BROWSER_MODE" ]]; then
  if [[ -z "$NOTTE_API_KEY" || "$NOTTE_PAUSED" == 1 ]]; then BROWSER_MODE=chrome; else BROWSER_MODE=notte; fi
fi
if [[ "$BROWSER_MODE" == notte && "$NOTTE_PAUSED" == 1 ]]; then echo "Notte sessions are paused." >&2; exit 1; fi
export BROWSER_MODE
args=()
if [[ -n "$NOTTE_API_KEY" && "$chore" != pay-electric-bill && "$BROWSER_MODE" != chrome ]]; then
  bash smol/notte.sh "$stage"
  args+=(-e NOTTE_BIN=/app/notte)
fi
if [[ "$chore" != pay-electric-bill && ( -z "$NOTTE_API_KEY" || "$BROWSER_MODE" == chrome ) ]]; then
  if [[ -z "$KUEBIKO_RUN_ID" ]]; then
    KUEBIKO_RUN_ID=$(node --import tsx --input-type=module -e 'import {reserve} from "./lib/agent/billing.ts";console.log(reserve(process.argv[1],{}).id)' "$chore")
    export KUEBIKO_RUN_ID
  fi
  node --import tsx scripts/chrome-bridge.ts &
  bridge=$!
  args+=(-e CHROME_BRIDGE=1)
fi
host_of() { node -e 'console.log(new URL(process.argv[1]).hostname)' "$1"; }
bind_key() {
  if [[ -n "${!1}" ]]; then
    hosts+=("$2")
    args+=(--credential "${1%_API_KEY}=$1@$2")
  fi
}
if [[ "$BROWSER_MODE" == notte ]]; then bind_key NOTTE_API_KEY api.notte.cc; fi
bind_key OPENAI_API_KEY api.openai.com
bind_key ANTHROPIC_API_KEY api.anthropic.com
if [[ -n "$LLM_BASE_URL" ]]; then bind_key LLM_API_KEY "$(host_of "$LLM_BASE_URL")"; fi
bind_key TRACEROOT_API_KEY "$(host_of "${TRACEROOT_HOST_URL:-https://app.traceroot.ai}")"
bind_key PHOTON_API_KEY api.photon.codes
for v in NOTTE_API_URL NOTTE_REQUEST_ORIGIN NOTTE_PAUSED CHROME_MODEL BROWSER_MODE LLM_PROVIDER LLM_MODEL LLM_BASE_URL MAX_PER_PAYMENT_USD MAX_DAILY_USD ALLOWED_PAYEES APPROVAL_TIMEOUT_SEC \
         APP_URL TRACEROOT_GIT_REPO TRACEROOT_GIT_REF TRACEROOT_ENABLED TRACEROOT_HOST_URL TRACEROOT_PROJECT_ID PHOTON_PROJECT_ID PHOTON_SPACE_ID PHOTON_SENDER_ID PHOTON_MOCK \
         NOTTE_VIEWPORT_WIDTH NOTTE_VIEWPORT_HEIGHT KUEBIKO_RICH_MESSAGES NOTTE_PROXY_COUNTRY NOTTE_PROXY_CITY KUEBIKO_RUN_ID; do
  if [[ -n "${!v}" ]]; then args+=(-e "$v=${!v}"); fi
done
for h in "${hosts[@]}"; do args+=(--allow-host "$h"); done
if [ -t 0 ]; then args+=(-it); fi
# Reuse a recently resolved base image across ephemeral machines. Never
# retry the chore on a registry error, since it may already have started.
"$smol" machine run --image "${KUEBIKO_NODE_IMAGE:-node:24-alpine}" --seed-digest-ttl 86400 "${args[@]}" \
  -e DATA_DIR=/data -e KUEBIKO_SHARED_CLOCK=1 -e NOTTE_SDK_DISABLE_VERSION_CHECK=1 \
  -v "$stage:/src:ro" -v "$shared:/data" \
  -- sh -ec 'mkdir -p /app; cp -R /src/. /app; cd /app
    test ! -e /src/.env
    npm ci --no-audit --no-fund --loglevel=error
    exec node_modules/.bin/tsx scripts/chore.ts "$1"' sh "$chore"
