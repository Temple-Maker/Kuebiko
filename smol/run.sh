#!/usr/bin/env bash
# Run a chore inside a smol machine (microVM).
#   ./smol/run.sh pay-electric-bill
#
# - API keys never enter the VM: smolvm hands the guest a placeholder and swaps in the real value
#   only on HTTPS requests to the matching host (--credential).
# - Egress is allowlisted to the APIs the agent needs (--allow-host). Everything else is blocked.
# - The repo is mounted read-only and copied in; .env and node_modules stay on the host.
# - .data is shared with the host, so you can approve payments from the web app on your laptop
#   (npm run dev) or right here in the terminal.
set -euo pipefail
cd "$(dirname "$0")/.."
CHORE="${1:-pay-electric-bill}"
SMOLVM="${SMOLVM:-$(command -v smolvm || echo "$HOME/.local/bin/smolvm")}"
[ -f .env ] && { set -a; . ./.env; set +a; }
mkdir -p .data

host_of() { echo "$1" | sed -E 's#^[a-z]+://([^/:]+).*#\1#'; }

creds=(--credential "NOTTE=NOTTE_API_KEY@api.notte.cc")
hosts=(registry.npmjs.org api.notte.cc)
[ -n "${OPENAI_API_KEY:-}" ] && { creds+=(--credential "OPENAI=OPENAI_API_KEY@api.openai.com"); hosts+=(api.openai.com); }
[ -n "${ANTHROPIC_API_KEY:-}" ] && { creds+=(--credential "ANTHROPIC=ANTHROPIC_API_KEY@api.anthropic.com"); hosts+=(api.anthropic.com); }
if [ -n "${LLM_BASE_URL:-}" ]; then
  h=$(host_of "$LLM_BASE_URL"); hosts+=("$h")
  [ -n "${LLM_API_KEY:-}" ] && creds+=(--credential "LLM=LLM_API_KEY@$h")
fi
if [ -n "${TRACEROOT_API_KEY:-}" ]; then
  h=$(host_of "${TRACEROOT_HOST_URL:-https://app.traceroot.ai}"); hosts+=("$h")
  creds+=(--credential "TRACEROOT=TRACEROOT_API_KEY@$h")
fi
[ -n "${PHOTON_API_KEY:-}" ] && { creds+=(--credential "PHOTON=PHOTON_API_KEY@api.photon.codes"); hosts+=(api.photon.codes); }
[ -n "${PRIMITIVE_API_KEY:-}" ] && { creds+=(--credential "PRIMITIVE=PRIMITIVE_API_KEY@api.primitive.dev"); hosts+=(api.primitive.dev); }

# Non-secret settings pass through as plain env vars.
envs=(-e DATA_DIR=/data -e NOTTE_SDK_DISABLE_VERSION_CHECK=1)
for v in LLM_PROVIDER LLM_MODEL LLM_BASE_URL MAX_PER_PAYMENT_USD MAX_DAILY_USD ALLOWED_PAYEES APPROVAL_TIMEOUT_SEC \
         APP_URL TRACEROOT_HOST_URL PHOTON_PROJECT_ID PHOTON_SPACE_ID PRIMITIVE_FROM NOTIFY_EMAIL \
         NOTTE_VIEWPORT_WIDTH NOTTE_VIEWPORT_HEIGHT NOTTE_PROXY_COUNTRY NOTTE_PROXY_CITY; do
  [ -n "${!v:-}" ] && envs+=(-e "$v=${!v}")
done
allow=(); for h in "${hosts[@]}"; do allow+=(--allow-host "$h"); done
tty=(); [ -t 0 ] && tty=(-it)

exec "$SMOLVM" machine run --image node:24-alpine "${tty[@]}" \
  "${allow[@]}" "${creds[@]}" "${envs[@]}" \
  -v "$PWD:/src:ro" -v "$PWD/.data:/data" \
  -- sh -c "mkdir -p /app && cd /src && tar --exclude=./node_modules --exclude=./.next --exclude=./.data --exclude='./.env*' -cf - . | tar -xf - -C /app \
    && cd /app && npm ci --no-audit --no-fund --loglevel=error && npx tsx scripts/chore.ts $CHORE"
