# MOM Knowledge Base (GraphRAG)

A pnpm workspace monorepo providing a GraphRAG-powered chat assistant and knowledge-base admin UI backed by PostgreSQL (`pgvector` + full-text search) and Anthropic Claude.

## Architecture & Services

To run the application locally, you need three things running:

1. **PostgreSQL 16+ with `pgvector`** — stores documents, chunks (`vector(384)` embeddings + `tsvector` full-text search), knowledge graph nodes/edges, conversations, and background jobs.
2. **API Server (`@workspace/api-server`)** — Express 5 backend. Also runs the background ingestion/graph job worker in-process (`startJobWorker`) and seeds default sources on startup, so **no separate queue, Redis, or worker process is required**.
3. **Chat & Admin UI (`@workspace/chat-ui`)** — Vite + React frontend serving the Chat UI (`/`) and KB Admin UI (`/admin`).

*(Note: `artifacts/mockup-sandbox` is a separate UI mockup sandbox and does not need to be started for the main app.)*

### Additional Prerequisites

- **Node.js 24** and **pnpm 10** (provided automatically if using the Nix flake in `flake.nix` / `.envrc`).
- **Chromium** is optional for the standalone crawler. For JavaScript rendering, install Playwright Chromium or set `KB_CRAWL_CHROMIUM_PATH` to a Chromium executable.
- **Outbound internet access on first run** — local embeddings use `@xenova/transformers` (`Xenova/all-MiniLM-L6-v2`, quantized) and download the model weights from Hugging Face on first query/ingestion. No external embedding API is required.

---

## Environment Variables

> **Note on `.env` files:** The Node/Vite apps themselves do **not** auto-load a root `.env` file (`vite.config.ts` also evaluates `process.env.PORT` and `process.env.BASE_PATH` before Vite loads `.env`). Instead, use `./start-db.sh` and `./start.sh`, which source `.env` from the repository root (see `.env.example`).

### Required for API Server (`@workspace/api-server`)

The server throws on startup if any of these are missing:

| Variable | Description | Example |
| --- | --- | --- |
| `PORT` | HTTP listen port. **Must be `8080` in local dev** to match Vite's `/api` proxy (`artifacts/chat-ui/vite.config.ts`). | `8080` |
| `DATABASE_URL` | PostgreSQL connection string (also used by Drizzle Kit in `lib/db`). | `postgres://postgres:postgres@localhost:5432/kb` |
| `AI_INTEGRATIONS_ANTHROPIC_BASE_URL` | Anthropic or Anthropic-compatible gateway base URL (no trailing `/v1`). | `https://api.anthropic.com` or `https://openrouter.ai/api` |
| `AI_INTEGRATIONS_ANTHROPIC_API_KEY` | API key sent via `x-api-key` *(set either this or `AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN`)*. | `sk-ant-...` |
| `AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN` | Bearer token sent via `Authorization: Bearer ...` (e.g. for OpenRouter) *(set either this or `AI_INTEGRATIONS_ANTHROPIC_API_KEY`)*. | `sk-or-v1-...` |

### Required for Chat UI (`@workspace/chat-ui`)

Vite throws on startup if either of these is missing:

| Variable | Description | Example |
| --- | --- | --- |
| `PORT` | Vite dev server port (must differ from the API server's `8080`). | `5173` |
| `BASE_PATH` | Public base URL path for the frontend router and assets. | `/` |

### Required for KB Admin UI (`/admin`) & Protected KB Endpoints

Required to use `/admin` and endpoints guarded by `adminAuth` (`/api/kb/query`, `/api/kb/retrieve`, sources, scanning, ingestion, uploads, documents, regraph, jobs):

| Variable | Scope | Description |
| --- | --- | --- |
| `KB_QUERY_API_KEY` | API Server | Shared secret verified against `Authorization: Bearer <key>` or `x-api-key`. |
| `VITE_ADMIN_API_KEY` | Chat UI | Must match `KB_QUERY_API_KEY` so the `/admin` frontend authenticates with the API. |

### Optional

| Variable | Scope | Description |
| --- | --- | --- |
| `LOG_LEVEL` | API Server / CLI | Minimum log level (default: `info`). |
| `ANTHROPIC_LOG_PAYLOADS` | API Server / CLI | Set to `true` to log Anthropic request, response, and provider error text. Defaults to off. |
| `NODE_ENV` | API Server | `development` enables `pino-pretty` formatting; `production` outputs structured JSON. |
| `LLM_SONNET_MODEL` | API Server / Scripts | Optional override for logical model `claude-sonnet-4-6` (e.g. `anthropic/claude-sonnet-4.6` on OpenRouter). |
| `LLM_HAIKU_MODEL` | API Server / Scripts | Optional override for logical model `claude-haiku-4-5` (e.g. `anthropic/claude-haiku-4.5` on OpenRouter). |
| `CHAT_PASSWORD` | API Server | Only required if calling `POST /api/auth/login`. |
| `MIGRATION_TOKEN` | API Server | Bearer token required only if calling `POST /api/admin/migrate-from-dev`. |
| `KB_CRAWL_CHROMIUM_PATH` | CLI (`tools/kb-crawl`) | Optional Chromium executable path for the standalone `pnpm kb:crawl` CLI. |

---

## Investigating Anthropic errors

Search for `anthropic.attempt.finished` with `status=401` or `status=429`. Use its `callId` to find the start, terminal outcome, and other HTTP attempts for that SDK call. The records carry the API route and request ID, job and item IDs, or CLI command and run ID. The attempt includes the provider request ID, endpoint hostname, auth mode, and any returned retry or quota headers. Local queue and cooldown events can explain a 429 with no matching provider attempt.

The API uses Pino and the CLI writes JSON events to stderr. Set `ANTHROPIC_LOG_PAYLOADS=true` in the process environment to add prompt and response text, including chat history and document excerpts. Provider error text is attached to the failed attempt when available. Text is capped at 64 KiB per payload and attachment blocks log metadata only.

## Local Setup & Quick Start

### 1. Install dependencies & create `.env`

```bash
pnpm install
cp .env.example .env
# Edit .env and set AI_INTEGRATIONS_ANTHROPIC_API_KEY (and any other values)
```

### 2. Start PostgreSQL + push schema (`./start-db.sh`)

```bash
./start-db.sh
```

`./start-db.sh` sources `.env`, starts (or creates) the Docker `pgvector/pgvector:pg16` container with a persistent volume, enables the `vector` extension, and runs `pnpm --filter @workspace/db run push` (pass `--no-push` to skip the schema push).

### 3. Start the API server and Chat UI (`./start.sh`)

```bash
./start.sh
```

`./start.sh` sources `.env` and launches both `@workspace/api-server` (on `API_PORT`, default `8080`) and `@workspace/chat-ui` (on `UI_PORT`, default `5173`), stopping both cleanly on `Ctrl+C`.

Open:
- **Chat UI:** `http://localhost:5173/`
- **KB Admin UI:** `http://localhost:5173/admin`

*(Both scripts also accept `ENV_FILE=/path/to/custom.env` if you want to use a different env file.)*

### Using OpenRouter for Local Testing

In `.env`, set:

```dotenv
AI_INTEGRATIONS_ANTHROPIC_BASE_URL=https://openrouter.ai/api
AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN=sk-or-v1-...
LLM_SONNET_MODEL=anthropic/claude-sonnet-4.6
LLM_HAIKU_MODEL=anthropic/claude-haiku-4.5
```

(Leave `AI_INTEGRATIONS_ANTHROPIC_API_KEY` unset so the client sends `Authorization: Bearer` instead of `x-api-key`.)

---

## Other Useful Commands

- **Typecheck entire workspace (always run from root):**
  ```bash
  pnpm run typecheck
  ```
- **Build all packages:**
  ```bash
  pnpm run build
  ```
- **Standalone offline crawler CLI:**
  See [`tools/kb-crawl/README.md`](tools/kb-crawl/README.md) (`pnpm kb:crawl`).
