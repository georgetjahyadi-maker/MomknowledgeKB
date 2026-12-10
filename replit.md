# Workspace

## Overview

pnpm workspace monorepo using TypeScript. Each package manages its own dependencies.

## Stack

- **Monorepo tool**: pnpm workspaces
- **Node.js version**: 24
- **Package manager**: pnpm
- **TypeScript version**: 5.9
- **API framework**: Express 5
- **Database**: PostgreSQL + Drizzle ORM
- **Validation**: Zod (`zod/v4`), `drizzle-zod`
- **API codegen**: Orval (from OpenAPI spec)
- **Build**: esbuild (CJS bundle)

## Structure

```text
artifacts-monorepo/
├── artifacts/              # Deployable applications
│   └── api-server/         # Express API server
├── lib/                    # Shared libraries
│   ├── api-spec/           # OpenAPI spec + Orval codegen config
│   ├── api-client-react/   # Generated React Query hooks
│   ├── api-zod/            # Generated Zod schemas from OpenAPI
│   └── db/                 # Drizzle ORM schema + DB connection
├── scripts/                # Utility scripts (single workspace package)
│   └── src/                # Individual .ts scripts, run via `pnpm --filter @workspace/scripts run <script>`
├── pnpm-workspace.yaml     # pnpm workspace (artifacts/*, lib/*, lib/integrations/*, scripts)
├── tsconfig.base.json      # Shared TS options (composite, bundler resolution, es2022)
├── tsconfig.json           # Root TS project references
└── package.json            # Root package with hoisted devDeps
```

## TypeScript & Composite Projects

Every package extends `tsconfig.base.json` which sets `composite: true`. The root `tsconfig.json` lists all packages as project references. This means:

- **Always typecheck from the root** — run `pnpm run typecheck` (which runs `tsc --build --emitDeclarationOnly`). This builds the full dependency graph so that cross-package imports resolve correctly. Running `tsc` inside a single package will fail if its dependencies haven't been built yet.
- **`emitDeclarationOnly`** — we only emit `.d.ts` files during typecheck; actual JS bundling is handled by esbuild/tsx/vite...etc, not `tsc`.
- **Project references** — when package A depends on package B, A's `tsconfig.json` must list B in its `references` array. `tsc --build` uses this to determine build order and skip up-to-date packages.

## Root Scripts

- `pnpm run build` — runs `typecheck` first, then recursively runs `build` in all packages that define it
- `pnpm run typecheck` — runs `tsc --build --emitDeclarationOnly` using project references

## Packages

### `artifacts/api-server` (`@workspace/api-server`)

Express 5 API server. Routes live in `src/routes/` and use `@workspace/api-zod` for request and response validation and `@workspace/db` for persistence.

- Entry: `src/index.ts` — reads `PORT`, starts Express
- App setup: `src/app.ts` — mounts CORS, JSON/urlencoded parsing, routes at `/api`
- Routes: `src/routes/index.ts` mounts sub-routers; `src/routes/health.ts` exposes `GET /health` (full path: `/api/health`)
- Depends on: `@workspace/db`, `@workspace/api-zod`
- `pnpm --filter @workspace/api-server run dev` — run the dev server
- `pnpm --filter @workspace/api-server run build` — production esbuild bundle (`dist/index.cjs`)
- Build bundles an allowlist of deps (express, cors, pg, drizzle-orm, zod, etc.) and externalizes the rest

### `lib/db` (`@workspace/db`)

Database layer using Drizzle ORM with PostgreSQL. Exports a Drizzle client instance and schema models.

- `src/index.ts` — creates a `Pool` + Drizzle instance, exports schema
- `src/schema/index.ts` — barrel re-export of all models
- `src/schema/<modelname>.ts` — table definitions with `drizzle-zod` insert schemas (no models definitions exist right now)
- `drizzle.config.ts` — Drizzle Kit config (requires `DATABASE_URL`, automatically provided by Replit)
- Exports: `.` (pool, db, schema), `./schema` (schema only)

Production migrations are handled by Replit when publishing. In development, we just use `pnpm --filter @workspace/db run push`, and we fallback to `pnpm --filter @workspace/db run push-force`.

### `lib/api-spec` (`@workspace/api-spec`)

Owns the OpenAPI 3.1 spec (`openapi.yaml`) and the Orval config (`orval.config.ts`). Running codegen produces output into two sibling packages:

1. `lib/api-client-react/src/generated/` — React Query hooks + fetch client
2. `lib/api-zod/src/generated/` — Zod schemas

Run codegen: `pnpm --filter @workspace/api-spec run codegen`

### `lib/api-zod` (`@workspace/api-zod`)

Generated Zod schemas from the OpenAPI spec (e.g. `HealthCheckResponse`). Used by `api-server` for response validation.

### `lib/api-client-react` (`@workspace/api-client-react`)

Generated React Query hooks and fetch client from the OpenAPI spec (e.g. `useHealthCheck`, `healthCheck`).

### `lib/integrations-anthropic-ai` (`@workspace/integrations-anthropic-ai`)

Anthropic AI integration via Replit AI Integrations proxy. Exports `anthropic` client (using `AI_INTEGRATIONS_ANTHROPIC_BASE_URL` + `AI_INTEGRATIONS_ANTHROPIC_API_KEY` env vars, auto-set by Replit). Also exports `batchProcess` / `batchProcessWithSSE` for rate-limited batch processing.

### `scripts` (`@workspace/scripts`)

Utility scripts package. Each script is a `.ts` file in `src/` with a corresponding npm script in `package.json`. Run scripts via `pnpm --filter @workspace/scripts run <script>`. Scripts can import any workspace package (e.g., `@workspace/db`) by adding it as a dependency in `scripts/package.json`.

#### GraphRAG Ingestion Pipeline

- `src/crawl.ts` — BFS web crawler: starts at `https://www.mom.gov.sg/employment-practices`, follows links up to MAX_DEPTH=4, handles both HTML pages and PDFs (saves raw bytes for extraction), 1s delay between requests
- `src/pdf-extractor.ts` — Extracts text from PDF buffers using `pdf-parse`
- `src/chunker.ts` — Splits text into ~400-word chunks with 80-word overlap for context continuity
- `src/embedder.ts` — Generates 384-dim embeddings using `@xenova/transformers` (Xenova/all-MiniLM-L6-v2, runs locally, no external API)
- `src/entity-extractor.ts` — Calls Claude Haiku via Anthropic integration to extract entities (Topic, Policy, PassType, Requirement, Sector) and relationships (APPLIES_TO, REQUIRES, EXEMPTS, SUPERSEDES, LINKED_TO, PART_OF) from text
- `src/ingest.ts` — Full pipeline: crawl HTML → deduplicate (SHA-256 content_hash) → chunk → embed → entity-extract → build knowledge graph. Run via `pnpm --filter @workspace/scripts run ingest`
- `src/targeted-ingest.ts` — Fetches specific URL list and runs the full pipeline; used to add individual missing pages
- `src/pdf-ingest.ts` — Re-fetches all stored HTML pages, discovers PDF links, downloads & processes PDFs not yet in the DB. Includes recovery logic for PDFs saved but not yet chunked. Run via `pnpm --filter @workspace/scripts run pdf:ingest`

**Current knowledge base (as of last ingest):** 140 documents (93 HTML pages + 47 PDFs), 512 chunks, 1320 graph nodes, 1471 edges, 5465 chunk-entity links.

#### GraphRAG Database Schema (`lib/db/src/schema/`)

- `kb_documents` — Crawled pages/PDFs: url, title, content_hash, content_type, raw_text
- `kb_chunks` — Text chunks with `embedding vector(384)` for pgvector cosine similarity search (DB-side `<=>` operator) + `search_vector tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED` with GIN index for BM25 full-text search
- `kb_graph_nodes` — Knowledge graph entities with type, name, description
- `kb_graph_edges` — Entity relationships (subject → predicate → object) with confidence scores
- `kb_chunk_entities` — Many-to-many link between chunks and graph nodes
- `kb_conversations` — Conversation sessions for multi-turn chat history
- `kb_messages` — Individual messages (user/assistant) with sources JSON

#### GraphRAG Retrieval Engine (`artifacts/api-server/src/retrieval/`)

- `query-embedder.ts` — Generates query embedding using `@xenova/transformers` (same model as ingest)
- `keyword-retrieval.ts` — Full-text search using PostgreSQL `tsvector` + `tsquery` (BM25-style)
- `vector-retrieval.ts` — Cosine similarity search: uses pgvector `<=>` operator at DB layer (no in-memory loading), returns top-K chunks by embedding distance
- `graph-expansion.ts` — 1-hop graph traversal: finds entities in top chunks, fetches related chunks, includes edge weights for differentiated RRF bonus
- `reranker.ts` — Reciprocal Rank Fusion (RRF, k=60) merges keyword/vector/graph results; graph bonus is scaled by edge weight
- `synthesizer.ts` — Streams answer via `claude-sonnet-4-6` (both sync and SSE streaming), passes conversation history for multi-turn context

#### GraphRAG API Endpoints

- `GET /api/kb/status` — Returns document/chunk/graph counts and last ingestion time
- `POST /api/kb/query` — One-shot query: `{ question }` → `{ answer, sources, retrievedChunks }`
- `POST /api/kb/retrieve` — Retrieval-only search (no generative model calls): `{ question, topK? }` → `{ passages, sources, retrievedChunks, stats }`
- `POST /api/kb/conversations` — Create conversation session → `{ id, createdAt }`
- `GET /api/kb/conversations/:id/messages` — Fetch conversation history
- `POST /api/kb/conversations/:id/messages` — `{ message }` → SSE stream of `{type:delta|done|error}` events
- `GET /api/kb/sources` — List saved source URLs with doc counts
- `POST /api/kb/sources` — Add a source `{ name, baseUrl, scanDepth }` → source record
- `DELETE /api/kb/sources/:id` — Remove source entry (not documents)
- `POST /api/kb/scan-url` — Scan a URL `{ url, depth }` → `{ items: [{url, title, type, sizeBytes, alreadyInKb}] }`
- `POST /api/kb/ingest` — Ingest documents via SSE `{ urls: [{url, type}], sourceId? }` → SSE progress events
- `GET /api/kb/documents` — Paginated document list `?search&type&page&limit` → `{ docs, total, totalPages }`
- `DELETE /api/kb/documents/:id` — Delete document + all derived data (chunks, graph edges)

#### KB Admin UI (`/admin`)

The chat UI includes a KB Admin page at `/admin` (linked from the chat header as "KB Admin"). Features:
- **Stats bar**: live counts of Documents, Chunks, Graph Nodes, Graph Edges, Last Ingested
- **Sources tab**: Manage saved source websites; Add Source form (name, URL, depth); Scan button pre-fills Ingest tab; Delete removes source entry only
- **Ingest tab**: URL + depth scanner; checklist of found pages/PDFs with type badges, file size, "In KB" indicator; Select All/None; Ingest Selected with SSE live progress per document (downloading → extracting → chunking → embedding → graphing → done/error) + overall progress bar
- **Library tab**: Searchable, paginated document table with type filter; per-row delete with confirmation dialog

#### Important: sharp native binary setup

`@xenova/transformers` v2.17.2 requires `sharp` for image processing. sharp requires a prebuilt native binary downloaded via `node install/libvips.js`. The root `package.json` includes `"pnpm": { "onlyBuiltDependencies": ["sharp"] }` to ensure pnpm runs sharp's install script on fresh installs.

A pnpm patch (`patches/@xenova__transformers@2.17.2.patch`) is also applied to `image.js` to gracefully fall back (`loadImageFunction = null`) when no image library is available, preventing hard startup failures. This is a safety net only — sharp native binary is expected to be available.

The `artifacts/api-server/sharp-stub/` directory is a minimal CJS stub (kept for reference) but the symlink is now set to the real `sharp@0.32.6` package.
