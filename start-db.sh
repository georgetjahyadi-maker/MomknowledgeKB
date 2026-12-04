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

POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-kb-postgres}"
POSTGRES_IMAGE="${POSTGRES_IMAGE:-docker.io/pgvector/pgvector:pg16}"
POSTGRES_VOLUME="${POSTGRES_VOLUME:-kb-postgres-data}"
POSTGRES_USER="${POSTGRES_USER:-postgres}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-postgres}"
POSTGRES_HOST="${POSTGRES_HOST:-localhost}"
POSTGRES_PORT="${POSTGRES_PORT:-5432}"
DATABASE_NAME="${DATABASE_NAME:-kb}"
DATABASE_URL="${DATABASE_URL:-postgres://${POSTGRES_USER}:${POSTGRES_PASSWORD}@${POSTGRES_HOST}:${POSTGRES_PORT}/${DATABASE_NAME}}"
export DATABASE_URL

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: docker is required to run ./start-db." >&2
  exit 1
fi

if ! docker info >/dev/null 2>&1; then
  echo "Error: Docker daemon is not running or not reachable." >&2
  exit 1
fi

if docker container inspect "$POSTGRES_CONTAINER" >/dev/null 2>&1; then
  if [[ "$(docker container inspect -f '{{.State.Running}}' "$POSTGRES_CONTAINER")" == "true" ]]; then
    echo "PostgreSQL container '$POSTGRES_CONTAINER' is already running."
  else
    echo "Starting existing PostgreSQL container '$POSTGRES_CONTAINER'..."
    docker start "$POSTGRES_CONTAINER" >/dev/null
  fi
else
  echo "Creating and starting PostgreSQL container '$POSTGRES_CONTAINER' ($POSTGRES_IMAGE)..."
  docker run -d \
    --name "$POSTGRES_CONTAINER" \
    -e POSTGRES_USER="$POSTGRES_USER" \
    -e POSTGRES_PASSWORD="$POSTGRES_PASSWORD" \
    -e POSTGRES_DB="$DATABASE_NAME" \
    -p "${POSTGRES_PORT}:5432" \
    -v "${POSTGRES_VOLUME}:/var/lib/postgresql/data" \
    "$POSTGRES_IMAGE" >/dev/null
fi

echo "Waiting for PostgreSQL to be ready..."
ready=0
for _ in $(seq 1 30); do
  if docker exec "$POSTGRES_CONTAINER" pg_isready -U "$POSTGRES_USER" -d "$DATABASE_NAME" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done

if [[ "$ready" -ne 1 ]]; then
  echo "Error: PostgreSQL did not become ready within 30 seconds." >&2
  exit 1
fi

echo "Ensuring pgvector extension is enabled in '$DATABASE_NAME'..."
docker exec "$POSTGRES_CONTAINER" \
  psql -U "$POSTGRES_USER" -d "$DATABASE_NAME" -v ON_ERROR_STOP=1 \
  -c "CREATE EXTENSION IF NOT EXISTS vector;" >/dev/null

if [[ "${1:-}" != "--no-push" ]]; then
  echo "Pushing Drizzle schema to database..."
  (cd "$SCRIPT_DIR" && pnpm --filter @workspace/db run push)
fi

echo "Database '$DATABASE_NAME' is ready at ${POSTGRES_HOST}:${POSTGRES_PORT}."
