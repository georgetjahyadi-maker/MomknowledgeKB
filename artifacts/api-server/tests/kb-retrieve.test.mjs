import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { build } from "esbuild";

// Bundle the real kb-retrieve route AND the real retrieval pipeline
// (index.ts, reranker.ts, query-preprocessor.ts, answerability.ts, synthesizer.ts),
// stubbing only database, embedding, logger, and the Anthropic SDK package.
const routeUrl = new URL("../src/routes/kb-retrieve.ts", import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), "kb-retrieve-test-"));
let registration;
let bundled;
globalThis.__registerRetrieveTest = (...args) => { registration = args; };

try {
  const outfile = path.join(directory, "retrieve-bundle.mjs");
  await build({
    stdin: {
      contents: `${await readFile(routeUrl, "utf8")}\nexport { retrieve as realRetrieve } from "../retrieval/index.js";`,
      resolveDir: path.dirname(fileURLToPath(routeUrl)),
      loader: "ts",
    },
    outfile,
    platform: "node",
    format: "esm",
    bundle: true,
    plugins: [{
      name: "retrieve-test-adapters",
      setup(builder) {
        const stubs = {
          express: `
            export const Router = () => ({
              post: (...args) => globalThis.__registerRetrieveTest(...args)
            });
          `,
          "../middleware/adminAuth.js": `
            export const adminAuth = Object.assign(() => {}, { testAuthMarker: true });
          `,
          "../lib/logger.js": `
            export const logger = { info() {}, warn() {}, error() {} };
          `,
          "./logger.js": `
            export const logger = { info() {}, warn() {}, error() {} };
          `,
          "./query-embedder.js": `
            export const embedQuery = (...args) => globalThis.__retrieveTest.embedQuery(...args);
          `,
          "./keyword-retrieval.js": `
            export const keywordSearch = (...args) => globalThis.__retrieveTest.keywordSearch(...args);
          `,
          "./vector-retrieval.js": `
            export const vectorSearch = (...args) => globalThis.__retrieveTest.vectorSearch(...args);
          `,
          "./graph-expansion.js": `
            export const graphExpand = (...args) => globalThis.__retrieveTest.graphExpand(...args);
          `,
          "@workspace/integrations-anthropic-ai": `
            export const anthropic = {
              messages: {
                create: (...args) => globalThis.__retrieveTest.anthropicCreate(...args),
              },
            };
            export const resolveModel = (model) => model;
          `,
        };
        builder.onResolve({ filter: /.*/ }, args =>
          Object.hasOwn(stubs, args.path)
            ? { path: args.path, namespace: "retrieve-test" }
            : undefined);
        builder.onLoad({ filter: /.*/, namespace: "retrieve-test" }, args =>
          ({ contents: stubs[args.path], loader: "js" }));
      },
    }],
  });
  bundled = await import(pathToFileURL(outfile).href);
} finally {
  await rm(directory, { recursive: true, force: true });
  delete globalThis.__registerRetrieveTest;
}

const [routePath, middleware, handler] = registration;
const { realRetrieve } = bundled;

function createMockRes() {
  const res = new EventEmitter();
  res.statusCode = 200;
  res.headers = {};
  res.body = undefined;
  res.writableEnded = false;
  res.setHeader = (name, value) => { res.headers[name.toLowerCase()] = value; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; res.writableEnded = true; return res; };
  return res;
}

async function invokeRetrieve(body, overrides = {}) {
  const calls = {
    embed: [],
    keyword: [],
    vector: [],
    graph: [],
    anthropic: [],
    errors: [],
  };
  globalThis.__retrieveTest = {
    embedQuery: async (query) => {
      calls.embed.push(query);
      return overrides.embedQuery ? overrides.embedQuery(query) : [0.1, 0.2, 0.3];
    },
    keywordSearch: async (query, topK) => {
      calls.keyword.push({ query, topK });
      return overrides.keywordSearch ? overrides.keywordSearch(query, topK) : [];
    },
    vectorSearch: async (embedding, topK) => {
      calls.vector.push({ embedding, topK });
      return overrides.vectorSearch ? overrides.vectorSearch(embedding, topK) : [];
    },
    graphExpand: async (seedIds, allIds, maxResults) => {
      calls.graph.push({ seedIds, allIds, maxResults });
      return overrides.graphExpand
        ? overrides.graphExpand(seedIds, allIds, maxResults)
        : {
            chunks: [],
            trace: { seedNodes: [], neighborNodes: [], edges: [], expandedChunkCount: 0 },
          };
    },
    anthropicCreate: async (...args) => {
      calls.anthropic.push(args);
      if (overrides.anthropicCreate) return overrides.anthropicCreate(...args);
      throw new Error("Generative model must not be invoked");
    },
  };

  const req = {
    body,
    log: { error: (...args) => calls.errors.push(args) },
  };
  const res = createMockRes();
  await handler(req, res);
  return { res, calls };
}

test("retrieve route registers POST /kb/retrieve with adminAuth", () => {
  assert.equal(routePath, "/kb/retrieve");
  assert.equal(middleware.testAuthMarker, true);
});

test("usual retrieval path returns ranked passages, graph-expanded chunks, and citations with zero generative calls", async () => {
  const { res, calls } = await invokeRetrieve(
    { question: "What is annual leave entitlement under the Employment Act?" },
    {
      keywordSearch: async () => [
        {
          id: 10,
          documentId: 1,
          url: "https://www.mom.gov.sg/annual-leave",
          content: "Employees covered by the Employment Act are entitled to 7 days of annual leave in the first year.",
          sectionHeading: "Annual leave entitlement",
          bm25Score: 0.9,
          rank: 1,
        },
        {
          id: 11,
          documentId: 1,
          url: "https://www.mom.gov.sg/annual-leave",
          content: "Annual leave increases by 1 day for each subsequent year of service up to 14 days.",
          sectionHeading: "Subsequent years",
          bm25Score: 0.7,
          rank: 2,
        },
      ],
      vectorSearch: async () => [
        {
          id: 10,
          documentId: 1,
          url: "https://www.mom.gov.sg/annual-leave",
          content: "Employees covered by the Employment Act are entitled to 7 days of annual leave in the first year.",
          sectionHeading: "Annual leave entitlement",
          vectorScore: 0.92,
          rank: 1,
        },
        {
          id: 20,
          documentId: 2,
          url: "https://www.mom.gov.sg/pro-rated-leave",
          content: "Pro-rated annual leave applies if an employee has worked less than a full year.",
          sectionHeading: "Pro-rated leave",
          vectorScore: 0.85,
          rank: 2,
        },
      ],
      graphExpand: async () => ({
        chunks: [
          {
            id: 30,
            documentId: 3,
            url: "https://www.mom.gov.sg/leave-encashment",
            content: "Unused annual leave may be encashed upon termination under Employment Act provisions.",
            sectionHeading: "Leave encashment",
            graphWeight: 0.9,
          },
        ],
        trace: {
          seedNodes: [{ id: 1, name: "Annual Leave", type: "Policy" }],
          neighborNodes: [{ id: 2, name: "Leave Encashment", type: "Policy" }],
          edges: [{ from: "Annual Leave", relationship: "RELATED_TO", to: "Leave Encashment", weight: 0.9 }],
          expandedChunkCount: 1,
        },
      }),
    },
  );

  assert.equal(res.statusCode, 200);
  assert.equal(calls.embed.length, 1);
  assert.equal(calls.keyword.length, 1);
  assert.equal(calls.vector.length, 1);
  assert.equal(calls.graph.length, 1);
  assert.equal(calls.anthropic.length, 0);

  assert.equal(res.body.retrievedChunks, 4);
  assert.equal(res.body.passages.length, 4);
  assert.deepEqual(res.body.passages.map((p) => p.rank), [1, 2, 3, 4]);
  assert.equal(res.body.passages[0].id, 10);
  assert.equal(res.body.passages[0].url, "https://www.mom.gov.sg/annual-leave");
  assert.equal(res.body.passages[0].sectionHeading, "Annual leave entitlement");
  assert.match(res.body.passages[0].content, /7 days of annual leave/);
  assert.equal(res.body.passages[0].bm25Rank, 1);
  assert.equal(res.body.passages[0].vectorRank, 1);
  assert.equal(typeof res.body.passages[0].score, "number");

  const graphPassage = res.body.passages.find((p) => p.id === 30);
  assert.ok(graphPassage);
  assert.equal(graphPassage.isGraphExpanded, true);
  assert.ok(Number.isFinite(graphPassage.score) && graphPassage.score > 0);
  assert.equal("bm25Rank" in graphPassage, false);
  assert.equal("vectorRank" in graphPassage, false);

  // Sources are deduplicated by URL while passages preserve all ranked chunks.
  assert.equal(res.body.sources.length, 3);
  assert.equal(res.body.sources[0].url, "https://www.mom.gov.sg/annual-leave");
  assert.equal(res.body.stats.timings.preprocessMs, undefined);
  assert.equal(res.body.stats.counts.expandedQueryCount, undefined);
  assert.equal("answer" in res.body, false);
});

test("zero-keyword-match fallback uses query embeddings and vector search without invoking generative query expansion", async () => {
  const { res, calls } = await invokeRetrieve(
    { question: "My boss refuses to let me take time off when my baby is born" },
    {
      keywordSearch: async () => [],
      vectorSearch: async () => [
        {
          id: 30,
          documentId: 3,
          url: "https://www.mom.gov.sg/paternity-leave",
          content: "Eligible working fathers are entitled to Government-Paid Paternity Leave.",
          sectionHeading: "Paternity leave",
          vectorScore: 0.88,
          rank: 1,
        },
      ],
    },
  );

  assert.equal(res.statusCode, 200);
  assert.equal(calls.embed.length, 1);
  assert.equal(calls.keyword.length, 1);
  assert.equal(calls.vector.length, 1);
  assert.equal(calls.anthropic.length, 0);
  assert.equal(res.body.retrievedChunks, 1);
  assert.equal(res.body.passages[0].id, 30);
  assert.equal(res.body.passages[0].vectorRank, 1);
  assert.equal(res.body.sources.length, 1);
  assert.equal(res.body.sources[0].url, "https://www.mom.gov.sg/paternity-leave");
  assert.equal(res.body.stats.timings.preprocessMs, undefined);
  assert.equal(res.body.stats.counts.expandedQueryCount, undefined);
});

test("empty retrieval returns empty passages and sources without any generative calls", async () => {
  const { res, calls } = await invokeRetrieve({ question: "Unrelated query with zero matches" });

  assert.equal(res.statusCode, 200);
  assert.equal(calls.embed.length, 1);
  assert.equal(calls.anthropic.length, 0);
  assert.deepEqual(res.body.passages, []);
  assert.deepEqual(res.body.sources, []);
  assert.equal(res.body.retrievedChunks, 0);
});

test("topK controls ranked passage count and citation limit", async () => {
  const vectorHits = Array.from({ length: 10 }, (_, idx) => ({
    id: idx + 1,
    documentId: idx + 1,
    url: `https://www.mom.gov.sg/doc-${idx + 1}`,
    content: `Distinct MOM employment regulation topic number ${idx + 1} with unique keyword item${idx + 1}.`,
    sectionHeading: `Section ${idx + 1}`,
    vectorScore: 0.95 - idx * 0.02,
    rank: idx + 1,
  }));

  const { res } = await invokeRetrieve(
    { question: "employment regulation topic", topK: 8 },
    { vectorSearch: async () => vectorHits },
  );

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.passages.length, 8);
  assert.equal(res.body.sources.length, 8);
  assert.equal(res.body.retrievedChunks, 8);
});

test("invalid request payloads return 400 without running retrieval or models", async () => {
  for (const badBody of [
    {},
    { question: "" },
    { question: "   " },
    { question: "a".repeat(2001) },
    { question: "valid", topK: 0 },
    { question: "valid", topK: 21 },
    { question: "valid", topK: 2.5 },
  ]) {
    const { res, calls } = await invokeRetrieve(badBody);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, "Invalid request");
    assert.equal(calls.embed.length, 0);
    assert.equal(calls.keyword.length, 0);
    assert.equal(calls.anthropic.length, 0);
  }
});

test("rate-limit errors return 429 with Retry-After and other retrieval failures return 500", async () => {
  const rateErr = Object.assign(new Error("busy"), { status: 429, headers: { "retry-after": "12" } });
  const rateResult = await invokeRetrieve(
    { question: "What is notice period?" },
    { embedQuery: async () => { throw rateErr; } },
  );
  assert.equal(rateResult.res.statusCode, 429);
  assert.equal(rateResult.res.headers["retry-after"], 12);
  assert.equal(rateResult.calls.errors.length, 1);

  const dbResult = await invokeRetrieve(
    { question: "What is notice period?" },
    { keywordSearch: async () => { throw new Error("db unavailable"); } },
  );
  assert.equal(dbResult.res.statusCode, 500);
  assert.equal(dbResult.res.body.error, "Failed to retrieve passages");
  assert.equal(dbResult.calls.errors.length, 1);
});

test("client disconnect aborts silently without writing response or leaking close listener", async () => {
  let resolveEmbed;
  let notifyEmbedStarted;
  const embedStarted = new Promise((resolve) => { notifyEmbedStarted = resolve; });
  const embedDeferred = new Promise((resolve) => { resolveEmbed = resolve; });
  const errors = [];

  globalThis.__retrieveTest = {
    embedQuery: () => {
      notifyEmbedStarted();
      return embedDeferred;
    },
    keywordSearch: async () => [],
    vectorSearch: async () => [],
    graphExpand: async () => ({
      chunks: [],
      trace: { seedNodes: [], neighborNodes: [], edges: [], expandedChunkCount: 0 },
    }),
    anthropicCreate: async () => { throw new Error("Generative model must not be invoked"); },
  };

  const req = {
    body: { question: "What is notice period?" },
    log: { error: (...args) => errors.push(args) },
  };
  const res = createMockRes();
  const pending = handler(req, res);

  // Wait until retrieve() is actively in flight before disconnecting the client.
  await embedStarted;
  res.emit("close");
  resolveEmbed([0.1, 0.2, 0.3]);
  await pending;

  assert.equal(res.body, undefined);
  assert.equal(errors.length, 0);
  assert.equal(res.listenerCount("close"), 0);
});

test("default retrieve() retains query expansion fallback via real query-preprocessor for existing callers", async () => {
  const anthropicCalls = [];
  const keywordCalls = [];
  globalThis.__retrieveTest = {
    embedQuery: async () => [0.1, 0.2],
    keywordSearch: async (query) => {
      keywordCalls.push(query);
      if (keywordCalls.length === 1) return [];
      return [{
        id: 99,
        documentId: 9,
        url: "https://www.mom.gov.sg/expanded",
        content: "Expanded query hit on maternity leave rules.",
        sectionHeading: "Maternity leave",
        bm25Score: 0.8,
        rank: 1,
      }];
    },
    vectorSearch: async () => [],
    graphExpand: async () => ({
      chunks: [],
      trace: { seedNodes: [], neighborNodes: [], edges: [], expandedChunkCount: 0 },
    }),
    anthropicCreate: async (params) => {
      anthropicCalls.push(params);
      return {
        content: [{
          type: "text",
          text: JSON.stringify({ queries: ["maternity leave"], entities: ["maternity leave"] }),
        }],
      };
    },
  };

  const result = await realRetrieve("time off after childbirth");
  assert.equal(anthropicCalls.length, 1);
  assert.equal(anthropicCalls[0].model, "claude-haiku-4-5");
  assert.equal(result.chunks.length, 1);
  assert.equal(result.stats.counts.expandedQueryCount, 1);
  assert.equal(typeof result.stats.timings.preprocessMs, "number");
});
