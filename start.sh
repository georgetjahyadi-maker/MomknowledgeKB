#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-$SCRIPT_DIR/.env}"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Error: $ENV_FILE not found." >&2
  echo "Create it from the example first: cp .env.example .env" >&2
  exit 1
fi

set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

POSTGRES_USER="${POSTGRES_USER:-postgres}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-postgres}"
POSTGRES_HOST="${POSTGRES_HOST:-localhost}"
POSTGRES_PORT="${POSTGRES_PORT:-5432}"
DATABASE_NAME="${DATABASE_NAME:-kb}"
DATABASE_URL="${DATABASE_URL:-postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${POSTGRES_HOST}:${POSTGRES_PORT}/${DATABASE_NAME}}"
export DATABASE_URL

API_PORT="${API_PORT:-8080}"
UI_PORT="${UI_PORT:-5173}"
BASE_PATH="${BASE_PATH:-/}"
AI_INTEGRATIONS_ANTHROPIC_BASE_URL="${AI_INTEGRATIONS_ANTHROPIC_BASE_URL:-https://api.anthropic.com}"
VITE_ADMIN_API_KEY="${VITE_ADMIN_API_KEY:-${KB_QUERY_API_KEY:-}}"

export BASE_PATH
export AI_INTEGRATIONS_ANTHROPIC_BASE_URL
export VITE_ADMIN_API_KEY

missing=()
if [[ -z "${DATABASE_URL:-}" ]]; then missing+=("DATABASE_URL"); fi
if [[ -z "${AI_INTEGRATIONS_ANTHROPIC_BASE_URL:-}" ]]; then missing+=("AI_INTEGRATIONS_ANTHROPIC_BASE_URL"); fi
if [[ -z "${AI_INTEGRATIONS_ANTHROPIC_API_KEY:-}" && -z "${AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN:-}" ]]; then
  missing+=("AI_INTEGRATIONS_ANTHROPIC_API_KEY or AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN")
fi

if [[ "${#missing[@]}" -gt 0 ]]; then
  echo "Error: missing required environment variable(s) in $ENV_FILE: ${missing[*]}" >&2
  exit 1
fi

if [[ "$API_PORT" == "$UI_PORT" ]]; then
  echo "Error: API_PORT and UI_PORT cannot be the same ($API_PORT)." >&2
  exit 1
fi

if [[ "$API_PORT" != "8080" ]]; then
  echo "Warning: API_PORT is $API_PORT, but artifacts/chat-ui/vite.config.ts proxies /api to http://localhost:8080." >&2
fi

if [[ -z "${KB_QUERY_API_KEY:-}" ]]; then
  echo "Warning: KB_QUERY_API_KEY is not set; /admin and protected /api/kb/* endpoints will fail auth." >&2
fi

api_pid=""
ui_pid=""

cleanup() {
  trap - INT TERM EXIT
  echo ""
  echo "Stopping services..."
  for pid in "$api_pid" "$ui_pid"; do
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      pkill -P "$pid" 2>/dev/null || true
      kill "$pid" 2>/dev/null || true
    fi
  done
  wait 2>/dev/null || true
}

trap cleanup INT TERM EXIT

cd "$SCRIPT_DIR"

echo "Starting API server on port ${API_PORT}..."
PORT="$API_PORT" pnpm --filter @workspace/api-server run dev &
api_pid=$!

echo "Starting Chat UI on port ${UI_PORT} (BASE_PATH=${BASE_PATH})..."
PORT="$UI_PORT" BASE_PATH="$BASE_PATH" VITE_ADMIN_API_KEY="$VITE_ADMIN_API_KEY" \
  pnpm --filter @workspace/chat-ui run dev &
ui_pid=$!

echo "App starting:"
echo "  API server: http://localhost:${API_PORT}/api/health"
echo "  Chat UI:    http://localhost:${UI_PORT}${BASE_PATH}"
echo "  KB Admin:   http://localhost:${UI_PORT}${BASE_PATH%/}/admin"

set +e
wait -n "$api_pid" "$ui_pid"
exit_code=$?
set -e
echo "A service exited unexpectedly (code ${exit_code}); shutting down remaining services..." >&2
exit "$exit_code"
