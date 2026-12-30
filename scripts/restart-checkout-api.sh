#!/usr/bin/env bash
# Restart checkout-api and fail if the live 9696 process did not reload.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PORT="${API_PORT:-9696}"
HEALTH_URL="http://127.0.0.1:${PORT}/api/health"
VERSION_URL="http://127.0.0.1:${PORT}/api/app-version"
LOANS_URL="http://127.0.0.1:${PORT}/api/checkout-app/loans"

listener_pid() {
  ss -lptn 2>/dev/null | awk -v port=":${PORT}" '
    index($0, port) {
      if (match($0, /pid=[0-9]+/)) {
        print substr($0, RSTART + 4, RLENGTH - 4)
        exit
      }
    }
  '
}

parent_pid() {
  local pid="$1"
  ps -o ppid= -p "$pid" 2>/dev/null | tr -d '[:space:]'
}

owns_listener() {
  local pm2_pid="$1"
  local listen_pid="$2"
  local current="$listen_pid"
  local hops=0
  while [[ -n "$current" && "$current" != "0" && "$current" != "1" && "$hops" -lt 8 ]]; do
    if [[ "$current" == "$pm2_pid" ]]; then
      return 0
    fi
    current="$(parent_pid "$current")"
    hops=$((hops + 1))
  done
  return 1
}

json_started_at() {
  python3 -c 'import json,sys
try:
    print(json.load(sys.stdin).get("startedAt",""))
except Exception:
    print("")
'
}

if ! pm2 describe checkout-api >/dev/null 2>&1; then
  echo "checkout-api is not registered in PM2. Start it once with:"
  echo "  pm2 start ecosystem.config.cjs"
  echo "  pm2 save"
  exit 1
fi

BEFORE_VERSION="$(curl -sS "$VERSION_URL" || true)"
BEFORE_STARTED="$(printf '%s' "$BEFORE_VERSION" | json_started_at)"

pm2 restart checkout-api --update-env

ok=0
for _ in 1 2 3 4 5 6 7 8 9 10 11 12; do
  if curl -sf "$HEALTH_URL" >/dev/null; then
    ok=1
    break
  fi
  sleep 1
done

if [[ "$ok" -ne 1 ]]; then
  echo "CheckOut API did not become healthy on port ${PORT}."
  pm2 logs checkout-api --lines 40 --nostream || true
  exit 1
fi

AFTER_VERSION="$(curl -sS "$VERSION_URL")"
AFTER_STARTED="$(printf '%s' "$AFTER_VERSION" | json_started_at)"
PM2_PID="$(pm2 pid checkout-api | tr -d '[:space:]')"
LISTEN_PID="$(listener_pid)"
LOANS_BODY="$(curl -sS "$LOANS_URL" || true)"
LOANS_TYPE="$(curl -sS -o /dev/null -w '%{content_type}' "$LOANS_URL" || true)"

echo "pm2 pid: ${PM2_PID:-missing}"
echo "listen pid: ${LISTEN_PID:-missing}"
echo "app-version: ${AFTER_VERSION}"

if [[ -z "$PM2_PID" || -z "$LISTEN_PID" ]]; then
  echo "Could not match the PM2 process to the port ${PORT} listener."
  exit 1
fi

if ! owns_listener "$PM2_PID" "$LISTEN_PID"; then
  echo "Port ${PORT} is held by PID ${LISTEN_PID}, which is not checkout-api PID ${PM2_PID}."
  echo "Stop the leftover listener, then start checkout-api from ecosystem.config.cjs."
  exit 1
fi

if [[ -n "$BEFORE_STARTED" && "$BEFORE_STARTED" == "$AFTER_STARTED" ]]; then
  echo "startedAt did not change (${AFTER_STARTED}). The old API process is still serving."
  exit 1
fi

if [[ "$LOANS_TYPE" != application/json* ]]; then
  echo "API route check failed: ${LOANS_URL} returned ${LOANS_TYPE:-unknown}."
  echo "$LOANS_BODY"
  exit 1
fi

echo "checkout-api restarted and is serving the current process."
