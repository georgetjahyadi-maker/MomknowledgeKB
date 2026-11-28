# Production API 429 & 500/5xx Error Trace Report (25–27 Nov 2026)

| Field | Details |
| :--- | :--- |
| **Audit source** | `MOM_KB_Production_API_Audit_25-27_Nov_2026.xlsx` |
| **Audit window** | `2026-11-25 07:28:32` to `2026-11-27 07:28:32` SGT (`2026-11-24T23:28:32.502Z` – `2026-11-26T23:28:32.502Z`) |
| **Production URL** | `https://mom-knowledge-graph.replit.app` |
| **Deployed build verified** | `82e076d5-856e-48ee-8d3e-ab66690f1219` (deployed `2026-11-24T02:41:19Z`), matching repository commit `2051e60` down to exact stack-frame line and column numbers (`synthesizer.ts:89:22`, `synthesizer.ts:172:18`, `kb-query.ts:46:35`, `job-worker.ts:137:31`) |

---

## 1. Calls Made BY the App (Outbound)

### A. Outbound `429` Errors — 22 Confirmed (Anthropic via Replit AI Integrations Proxy)

* **Exact call path:** `anthropicAdapter.generate` (`artifacts/api-server/src/retrieval/synthesizer.ts:86-109`) → `anthropic.messages.create(...)` (`synthesizer.ts:89-103`) via `lib/integrations-anthropic-ai/src/client.ts:15-18` (`AI_INTEGRATIONS_ANTHROPIC_BASE_URL`).
* **Upstream error:** `RateLimitError` (`status: 429`, `code: "RATELIMIT_EXCEEDED"`, `requestID: null`). The `RATELIMIT_EXCEEDED` error code and `x-ratelimit-*` message come from the **Replit AI Integrations Anthropic proxy**, rather than Anthropic's direct `rate_limit_error` format.
* **Why the app hit `429`:**
  1. **Tight per-minute upstream quota & calendar-minute reset:** During the `2026-11-25 14:23–14:27 SGT` (`06:23–06:27Z`) burst (19 of the 22 `429`s), the proxy allowed only **2–3 successful queries per minute** and then rejected every subsequent call until the next `:00` minute rollover:
     * `06:23Z`: `3 × 200`, then **`8 × 429`**
     * `06:24Z`: `2 × 200`, then **`2 × 429`**
     * `06:25Z`: `2 × 200`, then **`3 × 429`**
     * `06:26Z`: `3 × 200`, then **`6 × 429`**
     * `06:27Z`: recovered immediately (`2 × 200`)
     * `06:48Z`, `06:49Z`, & `2026-11-26 08:56Z`: even a **2nd** query within 5–7 seconds of a `200` returned `429`
  2. **Zero retries on the `/api/kb/query` path:** `synthesizer.ts:102` explicitly passed `{ timeout: 60_000, maxRetries: 0 }`, and `artifacts/api-server/src/routes/kb-query.ts:36-63` had no application-level retry loop (unlike live chat's `streamWithRetry` in `artifacts/api-server/src/routes/kb-conversations.ts:76-113`). Every `429` failed immediately on attempt 1 in **581–1,376 ms** (median **725 ms**).
  3. **Shared quota contention with unpaced background jobs (likely contributor, especially on Nov 26):** Two `POST /api/kb/jobs` submissions at `2026-11-25T03:59Z` started background ingestion/graphing jobs that ran across the full 48-hour window (evidenced by 85 `Background KB batch interrupted` events in `job-worker.ts` and raw logs in `attached_assets/Pasted--level-50-time-1795587973386-pid-19-hostname-localhost-_1795588122483.txt`). In deployed build `2051e60`, `extractEntities` (`entity-extractor.ts:60-101`, `claude-haiku-4-5`, `max_tokens: 2048` per chunk) and `extractTextViaVision` (`vision-extractor.ts:53-83`, `claude-sonnet-4-6`, `max_tokens: 4096` per 5-page batch) share the same Anthropic client with no pacing queue. Additionally, `preprocessQuery` (`query-preprocessor.ts:22-56`, `maxRetries: 0`) silently swallows `429`s, and `extractEntities`/`extractTextViaVision` log failures via `console.warn` instead of structured pino logs.
* **Observability caveat:** `err.headers` logged as `{}` in `RateLimitError` (`x-ratelimit-*` and `retry-after` were not captured), so the exact tripped dimension (RPM vs. input/output TPM) cannot be proven from historical logs alone.

### B. Outbound `500` & Other Upstream Errors — 0 Logged Anthropic `500`s; 85 Postgres Auth Timeouts

* **Anthropic API:** **0** `500` / `InternalServerError` / `overloaded_error` responses were logged in the 48-hour window.
* **Website crawler (`www.mom.gov.sg`):** Raw excerpts show Playwright `page.goto` 30s timeouts (`browser-renderer.ts:128-131`), with no logged `500`s.
* **PostgreSQL (`@workspace/db`):** **85** `DatabaseError2: Authentication timed out` (`code: 08P01`) errors in `artifacts/api-server/src/ingestion/job-worker.ts:137` during the 10-second heartbeat (`checkControl` calling `pool.query` on `lib/db/src/index.ts:13`, which configures no explicit pool/timeout limits). These repeatedly interrupted background KB batches (`status='retrying'`).

---

## 2. Calls Made TO the App (Inbound)

### A. Inbound `429` Errors — 22 Total (100% on `POST /api/kb/query`)

* **1-to-1 correlation:** All **22 / 22** HTTP `429` responses returned on `POST /api/kb/query` match the **22** upstream Anthropic `RateLimitError` exceptions by `pid + req.id` within `0–5 ms`.
* **Code path:** `kb-query.ts:57-60` catches the upstream `RateLimitError`, matches `isKbRateLimitError(err)` (`err.status === 429`), sets `Retry-After` via `kbRetryAfterSeconds(err)` (falling back to `15` seconds because `err.headers` had no `retry-after`), and returns HTTP `429` directly to the caller.
* **Internal rate limiters did NOT trigger any `429`:**
  * `kbRequestQueue` (`artifacts/api-server/src/lib/kb-request-queue.ts:3-6`, `KB_CONCURRENCY = 10`, `KB_MAX_REQUESTS = 100`) never saturated (peak concurrent `/api/kb/query` was ≤3).
  * `rateLimiter` (`artifacts/api-server/src/middleware/rateLimiter.ts:11-33`) is only mounted on `/api/kb/conversations*`, which handled only 7 requests total in 48 hours (all `200`/`201`).

### B. Inbound `500` / `5xx` Errors — Three Distinct Sources

**Zero** Express-generated HTTP `500`s occurred in the 48-hour window. All `500`/`5xx` evidence splits into three distinct causes:

#### 1. 41 × `healthcheck /api returned status 500` (Startup probes during container cold starts)

* **Evidence:** All 41 error lines (plus 1 `connection refused` on `:1104/api`) cluster across **exactly 4 container cold starts** (`13 + 10 + 7 + 11 = 41`):
  * `2026-11-25 04:27:34–04:27:36Z` (13×) → `pid=21` booted at `04:27:37Z`
  * `2026-11-25 06:26:50–06:26:52Z` (10×) → autoscale `pid=19` booted at `06:26:52.794Z`
  * `2026-11-26 03:11:09–03:11:10Z` (1 × `connection refused` + 7 × `500`) → autoscale `pid=19` booted at `03:11:11.984Z`
  * `2026-11-26 03:30:50–03:30:52Z` (11×) → `pid=20` booted at `03:30:53Z`
* **Root cause:** Under `.replit` (`router = "application"`, `deploymentTarget = "autoscale"`) and `artifacts/api-server/.replit-artifact/artifact.toml`, Replit's application router (`port 1104`) opens **before** Node binds `port 8080` (`Server listening`). Startup probes hitting `/api` during those 1–2.6 seconds receive HTTP `500` from the Replit router until Express listens on `:8080`, after which `/api/healthz` immediately returns `200`. These are platform boot probes, not user API failures.

#### 2. 22 × Aggregate `5xx` on `POST /api/kb/query` (Failed at Replit Application Router / Cloud Run edge before reaching Express)

* **Why Express did NOT generate these 22 `5xx`s:**
  1. `pinoHttp` (`artifacts/api-server/src/app.ts:13-31`) is mounted as the very first Express middleware, assigning sequential `req.id`s to every request entering Express and logging `"msg":"request errored"` with `"statusCode":500` on any Express `500`.
  2. Unfiltered log searches for `"statusCode":500`, `"Failed to process query"`, and `"InternalServerError"` all returned **0 hits** (untruncated).
  3. Across all `3,252` completed requests in all 5 container streams, **0 `req.id`s are missing around `/api/kb/query`** (only 1 single `req.id` is missing anywhere in 48 hours — see #3 below).
  4. **Direct client trace:** In `attached_assets/Pasted--chatId-f8f180a6-d265-4f79-b9fe-dd8ba6d052da-exportedAt_1795588058064.txt`, an external caller sent `POST /api/kb/query` at `2026-11-25T04:08:52.853Z` and received **`HTTP 500`** with **plain-text body `"Internal Server Error"`** in **521 ms** (whereas `kb-query.ts:62` returns JSON `{"error":"Failed to process query"}`). Meanwhile, Express `pid=19` went straight from `req.id=1967` (`04:08:35.632Z`) to `req.id=1968` (`04:08:59.941Z`) without ever seeing the request.
* **Mechanism:** Replit's application router / Cloud Run edge returned `500 Internal Server Error` (or another `5xx`) without forwarding to Express — consistent with autoscale routing to cold/draining instances or proxy-to-backend connection failures while the single Node process was also running headless Chromium crawling and local ONNX embeddings (`artifacts/api-server/src/index.ts:27`). *(Individual timestamps for the other 21 `/api/kb/query` `5xx`s were not logged by the router.)*

#### 3. 2 × Aggregate `5xx` on `POST /api/kb/ingest` (+ 1 Unattributed in Total 25 Aggregate `5xx`)

* **Observed vs. metrics:** Endpoint metrics record `16` requests to `/api/kb/ingest` (`13 × 4xx`, `2 × 5xx`, P95/P99 latency `10,000 ms`), while `"request completed"` logs record `13 × 409 Conflict` (background worker already held the global PostgreSQL advisory lock).
* **Likely match for at least 1 of the 2:** The **only missing `req.id`** in the entire 48-hour log is **`pid=19, id=1995`** at `2026-11-25T04:20:35Z` — mid-burst of rapid `POST /api/kb/ingest` requests (`id=1991` at `04:20:32Z`, `id=1993` at `04:20:34Z`). When `pool.connect()` hits a PostgreSQL `08P01` auth timeout, `acquireLockForRequest` (`artifacts/api-server/src/lib/database-errors.ts:19-42`) returns **HTTP `503`** (counted in aggregate `5xx`, takes 10+ seconds, logged by `pino-http` as `"request errored"` rather than `"request completed"`, and does not match `"statusCode":500`). Alternatively, `id=1995` was a client-aborted request, and the remaining `/api/kb/ingest` `5xx` (plus the 1 remaining aggregate `5xx`) failed at the Replit router / Cloud Run layer.

---

## 3. Summary Table

| Direction | Status | Count | Layer / Origin | Root Cause |
| :--- | :--- | :---: | :--- | :--- |
| **By app** (outbound) | `429` | **22** | Replit AI Integrations Anthropic proxy (`synthesizer.ts:89`) | Tight per-minute upstream quota (~2–3 req/min during burst) + `maxRetries: 0` (`synthesizer.ts:102`) + shared quota with unpaced background jobs |
| **By app** (outbound) | `500` | **0** | *(None logged)* | No upstream Anthropic `500`s; 85 Postgres `08P01` auth timeouts occurred in background `job-worker.ts:137` |
| **To app** (inbound) | `429` | **22** | Express (`kb-query.ts:58-60`) | 1-to-1 propagation of the 22 upstream `RateLimitError`s (0 from internal `rateLimiter` or `KbCapacityError`) |
| **To app** (inbound) | `500` (healthcheck) | **41** | Replit app router (`:1104` → `:8080`) | Startup health probes hitting `/api` during 4 container cold starts before Node bound `:8080` |
| **To app** (inbound) | `5xx` (`/api/kb/query`) | **22** | Replit app router / Cloud Run edge | Plain-text `500 Internal Server Error` returned before reaching Express (0 Express `statusCode:500`, 0 missing `req.id`s on `/api/kb/query`, confirmed by `04:08:53Z` caller trace) |
| **To app** (inbound) | `5xx` (`/api/kb/ingest` + 1 other) | **2 + 1** | Replit edge and/or Express `503` | Likely `acquireLockForRequest` (`database-errors.ts:39`) `503` on DB auth timeout (matching sole missing `req.id=1995` at `04:20:35Z` + 10s P95/P99) and/or Replit router `5xx` |

---

## 4. Architectural Deep Dive & Deployment Timeline

### A. What the Anthropic API Is Used For (Double-LLM Hop)

All Anthropic calls go through Replit AI Integrations (`lib/integrations-anthropic-ai/src/client.ts:15-18`) for four tasks (embeddings run locally, not on Anthropic):

1. **Answer synthesis on every query (source of all 22 `429`s):** `synthesizer.ts:86-139` sends the user question + top 6 retrieved passages to **`claude-sonnet-4-6`** (default; `claude-haiku-4-5` optional, `max_tokens: 600`) to generate a grounded prose answer with `[N]` citations.
2. **Conditional query expansion:** `query-preprocessor.ts:17-57` calls **`claude-haiku-4-5`** (`max_tokens: 150`) only when BM25 returns 0 matches, rewriting the query into 3 short MOM keyword queries.
3. **Background knowledge-graph extraction:** `entity-extractor.ts:60-101` calls **`claude-haiku-4-5`** (`max_tokens: 2048`) once per chunk during graph jobs to extract entities and relationships.
4. **Scanned PDF OCR / Vision extraction:** `vision-extractor.ts:70-74` calls **`claude-sonnet-4-6`** (`max_tokens: 4096`) only when standard PDF text extraction yields `< 100` characters.

> **Architectural bottleneck:** External callers like the advisor bot (`attached_assets/Pasted--chatId-f8f180a6...txt`) already run their own LLM orchestrator, so `POST /api/kb/query` adds a redundant `claude-sonnet-4-6` call inside the KB service on every search.

### B. Hybrid Retrieval, Chunking, & Local Embedding Model

* **Hybrid retrieval pipeline (`retrieval/index.ts`, `reranker.ts`):** Combines **3 signals** using Reciprocal Rank Fusion (`RRF_K = 60`) plus heuristic relevance scoring and near-duplicate filtering to return the top **6** chunks:
  1. **BM25 keyword search (top 20):** Postgres `tsvector` GIN index (`keyword-retrieval.ts`) with an `AND` → `OR` fallback, plus conditional Claude Haiku query expansion if BM25 returns 0 matches.
  2. **Vector cosine search (top 20):** `pgvector` `<=>` distance (`vector-retrieval.ts`).
  3. **1-hop knowledge-graph expansion (up to 10 chunks):** Expands entities linked to the top 8 keyword + top 8 vector chunks (`graph-expansion.ts`).
* **Chunking strategy (`artifacts/api-server/src/ingestion/chunker.ts:8-154`):** Documents are split into `TARGET_WORDS = 300` chunks with `60`-word overlap (`MIN_CHUNK_WORDS = 20`), intended to break along headings and paragraphs.
* **Two hidden chunking & embedding bugs:**
  * **Silent ~40% vector truncation:** `Xenova/all-MiniLM-L6-v2` has a hard **`256`-token** max sequence length (~180–200 English words), while `chunker.ts` targets **300 words** (~390–420 tokens) — so the tail ~40–50% of every full chunk is silently truncated during embedding.
  * **Broken heading/paragraph splitting on HTML pages:** `crawl.ts:59` runs `.replace(/\s+/g, " ").replace(/\n{3,}/g, "\n\n")`. Because `\s+` matches `\n`, the first replace wipes out **every newline** before the second runs — collapsing every crawled HTML page into a single giant line. As a result, heading/paragraph detection in `chunker.ts` never triggers on HTML pages; every page falls back to blind 300-word sliding slices with `sectionHeading: undefined`.
* **Local embedding model loading issues:**
  * **Model:** **`Xenova/all-MiniLM-L6-v2`** (quantized ONNX, 384 dimensions, mean-pooled, L2-normalized) running on CPU via `@xenova/transformers`.
  * **Loaded twice in RAM:** `artifacts/api-server/src/retrieval/query-embedder.ts:2` and `artifacts/api-server/src/ingestion/embedder.ts:2` maintain separate `embedderInstance` singletons instead of sharing one.
  * **Downloaded on every cold start:** Both set `env.allowLocalModels = false` and do not cache the in-flight initialization `Promise`, so fresh Autoscale containers download model weights from Hugging Face at first use (and concurrent cold requests can race).
* **DB retrieval performance vs. future scaling:** DB retrieval did **not** cause the Nov 25–27 `500`s (the `429` requests ran full retrieval + hit Anthropic in 581–1,376 ms total; the captured `04:08:53Z` `500` failed in 521 ms before reaching Express). However, `lib/db/src/schema/kb-chunks.ts:28-31` has a GIN index on `search_vector` (BM25) but **no `pgvector` HNSW/IVFFlat index on `embedding`**, so `vectorSearch` (`vector-retrieval.ts:25-32`) performs a sequential scan and will degrade as chunk volume grows.

### C. Ingestion, Playwright Crawler, & Deployment Timeline

* **Where the RAG data lives:** None of the RAG content or embeddings are stored in this repo; all data resides in external PostgreSQL (`kb_source_urls`, `kb_documents`, `kb_chunks`, `kb_graph_nodes`, `kb_graph_edges`, `kb_chunk_entities`).
* **Why Playwright is used:** Added so the crawler executes JavaScript (`domcontentloaded` + up to 5s `networkidle`) before scraping text and links (`.agents/memory/website-ingestion.md`), because static `axios` + `cheerio` can miss JS-hydrated content on `mom.gov.sg`. Although MOM FAQ URL *discovery* uses `sitemap.xml` over `axios`, *ingesting* every discovered FAQ URL renders each page in headless Chromium (`browser-renderer.ts:107-146`).
* **Does ingestion run continuously?** No — there is no scheduled auto-crawl. `startJobWorker()` (`job-worker.ts:243-258`) polls `kb_jobs` every 3 seconds and stays idle when no job is queued. During the Nov 25–27 window, two manually submitted jobs (`POST /api/kb/jobs` at `2026-11-25 11:59 SGT`, starting at `"jobId": 1`) ran for 44+ hours because of batch size, the automatic follow-up `graph` job (`advanceStage`), and 85 DB auth-timeout rollbacks/retries.
* **How ingestion evolved into production (SGT):**

| Date (SGT) | Commit / Build | Milestone |
| :--- | :--- | :--- |
| **Mar–Apr 1, 2026** | `scripts/src/ingest.ts` | Originally offline CLI scripts (`axios` + `cheerio`) run against dev DB + copied to prod via `POST /api/admin/migrate-from-dev` (~140 docs / 512 chunks). Prod API did zero crawling. |
| **Apr 1–14, 2026** | `fe0b0d4` – `8baa773` | Self-service Admin UI, manual SSE `POST /api/kb/ingest`, and file upload ingestion added to the API server. |
| **Nov 11–13, 2026** | `c50fade`, `ecb771d`, `135442b` | Headless Chromium (`playwright-core`) crawler and MOM FAQ / XML sitemap discovery committed. |
| **Nov 17, 14:28** | **`738455c` (Published)** | **Playwright Chromium + sitemap discovery went live in prod.** Note: on this build (confirmed by Nov 18 logs), `POST /api/kb/query` made 2 Claude calls/query and returned **HTTP `500`** on every Anthropic `429`. |
| **Nov 19, 15:56** | `2e53944`, `b869b40` | Persistent in-process background job worker (`job-worker.ts`, `POST /api/kb/jobs`) committed, plus `429` passthrough & single-LLM-call refactor in `kb-query.ts`. |
| **Nov 24, 10:41** | **`2051e60` (Published)** | **Background job worker + `429` passthrough went live in prod.** Post-Nov-24 `500`s shifted from Express-wrapped `429`s to Replit router/edge `500`s coinciding with Chromium + ONNX + Autoscale cold starts (`jobId: 1` submitted Nov 25 11:59 SGT). |

### D. Database Pooling Root Cause (All 85 `08P01` Errors)

`lib/db/src/index.ts:13` initializes `new Pool({ connectionString: process.env.DATABASE_URL })` with **no explicit pool options**, inheriting `pg-pool` defaults (`max: 10`, `idleTimeoutMillis: 10_000`, `connectionTimeoutMillis: 0`, `keepAlive: false`):

1. **10s idle eviction vs. 10s heartbeat collision (82 of 85 DB errors):** `pg-pool`'s default `idleTimeoutMillis` (`10,000 ms`) matches `JOB_HEARTBEAT_MS` (`10,000 ms` in `job-types.ts:3`). While a job runs, `job-worker.ts` holds 1 dedicated lock connection (`client`) and runs `checkControl()` every 10 seconds on **`pool.query(...)`** (`job-worker.ts:137, 165`). Because idle pool connections expire right around 10 seconds, `pool.query` repeatedly tears down and opens brand-new TLS + Postgres auth handshakes to Replit/Neon Postgres. Whenever Neon stalls a fresh handshake past Postgres's auth timeout, it throws `08P01: Authentication timed out` — and `checkControl()` has **no retry**, immediately aborting and rolling back the in-flight page (`Background KB batch interrupted`). All 85 `08P01` errors hit `pool.query` in `checkControl` (82 from the heartbeat, 3 from loop start); **0** hit the already-open lock `client` (`SELECT 1`).
2. **Missing pool safety timeouts:** `connectionTimeoutMillis: 0` (infinite wait) allows stalled connects to hang requests such as `POST /api/kb/ingest` (`acquireLockForRequest`), and `keepAlive: false` lets cloud proxies silently drop idle sockets.
3. **Open transactions during external I/O:** `job-worker.ts:185-193` holds a `BEGIN ... COMMIT` transaction open across up to 30s Chromium renders and Claude API calls, pinning a Postgres connection `idle in transaction`.

### E. How the Architecture Evolved Into This State

Documented across `.agents/memory/` and `attached_assets/`, each layer was added as an incremental local patch to the previous symptom inside Replit's single-container Autoscale deployment:

1. **Clean prototype (Apr 2026):** Started as offline CLI scripts (`scripts/src/`) crawling ~140 MOM pages into dev Postgres, copied to prod via `/api/admin/migrate-from-dev`, serving a small standalone React chat UI.
2. **Moved ingestion into the live API server (Apr 2026):** For self-service admin use, crawling/chunking/embedding/graphing was moved into Express behind an SSE endpoint (`POST /api/kb/ingest`).
3. **Added headless Chromium + bulk sitemap discovery to the API server (Nov 11–13):** Because static HTML missed JS-rendered MOM guidance (`.agents/memory/website-ingestion.md`), Playwright Chromium and XML sitemap discovery were added directly to the API container — enabling admins to queue hundreds/thousands of URLs for multi-hour crawls inside the live serving process.
4. **Built an in-process durable job engine to survive dropped crawls (Nov 19):** Large SSE crawls disconnected mid-stream and idle Postgres terminations crashed Node (`.agents/memory/production-ingestion.md`). Rather than separating ingestion into a dedicated worker, a Postgres advisory-lock + session-fenced transaction + 10-second heartbeat engine (`job-worker.ts`) was built *inside* the API server — holding `BEGIN ... COMMIT` open around Chromium renders to enforce lock fencing while leaving `pg.Pool` at default `idleTimeoutMillis: 10_000` (colliding with the 10s heartbeat).
5. **Asymmetric `429` patching (Nov 18–19):** One change added retries to live chat (`kb-conversations.ts`) while explicitly instructing `"Do not modify kb-query.ts"` (`attached_assets/Pasted-Fix-rate-limit-429...txt`), and a subsequent capacity update set `100 queued / 10 concurrent` (`.agents/memory/kb-capacity-policy.md`) with `maxRetries: 0` in `synthesizer.ts`, leaving `POST /api/kb/query` failing immediately on every upstream proxy `429`.
6. **External LLM caller wired to a standalone chatbot endpoint:** Because the app originated as a standalone chat UI, the external advisor bot was wired to `POST /api/kb/query` rather than a retrieval-only endpoint — creating an unnecessary double-LLM hop through Replit's tightly rate-limited AI Integrations proxy.

---

## 5. Possible Fixes (Quick Notes)

1. **Eliminate / fix `429` errors on `POST /api/kb/query` (outbound & inbound):**
   * **Best architectural fix — retrieval-only endpoint:** Add a retrieval-only endpoint (e.g., `POST /api/kb/retrieve`) so external LLM callers (like the advisor bot) fetch the top passages directly and synthesize answers themselves — cutting latency from ~6s to < 500 ms and removing Anthropic `429`s from `/api/kb/query` completely.
   * **Enable retries with backoff:** Re-enable retries on the Anthropic client / `synthesizer.ts` (remove `maxRetries: 0` in `synthesizer.ts:102` and `query-preprocessor.ts:27`, or wrap `kb-query.ts` with bounded retry/backoff honoring `retry-after`).
   * **Pace & deprioritize background LLM calls:** Route `entity-extractor.ts` and `vision-extractor.ts` through a shared low-concurrency, paced queue (e.g., 1 concurrent call + inter-call delay, smaller vision batch size) so ingestion/graphing doesn't starve live `/api/kb/query` traffic on the shared proxy quota.
   * **Align concurrency & quota:** Lower `KB_CONCURRENCY` (currently `10`) or switch to a direct Anthropic API key with known RPM/TPM limits if Replit AI Integrations proxy limits remain at ~2–3 req/min.
   * **Respect `Retry-After` on callers:** External callers should honor the `Retry-After` header on `429` rather than bursting retries within the same minute.

2. **Reduce Replit Router / Cloud Run `5xx` errors (`22` on `/api/kb/query`, `2` on `/api/kb/ingest`, `41` startup healthchecks):**
   * **Decouple ingestion from API serving:** Move Playwright crawling, chunking, embedding, and graphing out of `artifacts/api-server/src/index.ts:27` into a separate worker process or offline script (as originally done in `scripts/src/`). Also verify whether MOM FAQ answer pages actually require Chromium vs. static HTTP.
   * **Avoid Autoscale cold starts:** On Replit Autoscale, cold starts create the 1–2.6s window where the router returns `500` to healthchecks (and can race incoming traffic). Switch to a Reserved VM (always-on) deployment if consistent API availability is required.
   * **Fix local embedding model loading & vector indexing:** Share one singleton with an in-flight `Promise` guard, pre-cache model weights locally, and add a `pgvector` HNSW index on `kb_chunks.embedding` before chunk counts grow large.
   * **Fix HTML chunking & vector truncation:** Preserve block/heading newlines in `crawl.ts:59` (e.g., collapse horizontal whitespace `[ \t]+` instead of `\s+`) so `chunker.ts` keeps real paragraphs and `sectionHeading`s, and either lower `TARGET_WORDS` to ~160–180 words to fit `all-MiniLM-L6-v2`'s 256-token window or upgrade to a 512-token embedding model (e.g., `bge-small-en-v1.5` or an embedding API).
   * **Add caller-side retry on transient `500`/`502`/`503`:** Have the external caller perform 1 short retry on plain-text gateway `5xx` responses (since `POST /api/kb/query` is idempotent).

3. **Fix PostgreSQL pooling & `08P01` (`Authentication timed out`) errors (85 events + possible `/api/kb/ingest` `503`):**
   * **Configure explicit `pg.Pool` settings:** Set `idleTimeoutMillis: 30_000` (longer than the 10s heartbeat so warm connections are reused), `connectionTimeoutMillis: 10_000`, `keepAlive: true`, and explicit `max` in `lib/db/src/index.ts:13`.
   * **Retry transient `08P01` errors in `checkControl`:** Add a 1–2 retry guard (`job-worker.ts:135-141`) so a single connect blip doesn't roll back an in-flight page.
   * **Shorten database transactions:** Don't hold `BEGIN ... COMMIT` open across Playwright/LLM I/O in `job-worker.ts:185-193` — fetch/embed/extract first, then open a short transaction solely to persist results and update the checkpoint.
   * **Fix `DATABASE_URL` SSL mode:** Add `sslmode=verify-full` (or `uselibpqcompat=true&sslmode=require`) to `DATABASE_URL` to eliminate the noisy `pg` SSL warnings logged at `ERROR` severity on every boot.

4. **Close logging gaps for future triage:**
   * **Log safe upstream rate-limit metadata:** In `kb-query.ts` / `synthesizer.ts`, explicitly extract and log safe upstream metadata on `APIError` (`err.status`, `err.requestID`, `err.headers?.get("retry-after")`, `x-ratelimit-*` / `anthropic-ratelimit-*`, `model`, `max_tokens`, attempt count) — never log prompts or API keys.
   * **Standardize structured error logs:** Ensure `pino-http` error logs (`"request errored"` / `503`) and `entity-extractor.ts` / `vision-extractor.ts` failures use structured `logger.warn`/`logger.error` so they are searchable alongside normal request logs.
