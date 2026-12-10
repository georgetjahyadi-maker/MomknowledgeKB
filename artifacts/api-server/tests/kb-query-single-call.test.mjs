import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { EventEmitter } from "node:events";
import { NO_MATCH_ANSWER } from "../src/retrieval/answerability-helpers.ts";

// Execute the real query handler and synthesizer with fake retrieval/model
// adapters. Never call the database, provider, or production API.
const sourceUrl = new URL("../src/routes/kb-query.ts", import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), "kb-query-test-"));
let registration;
let synthesizeAnswer;
globalThis.__registerQueryTest = (...args) => { registration = args; };
try {
  await build({
    stdin: {
      contents: `
        ${await readFile(sourceUrl, "utf8")}
        export { synthesizeAnswer } from "../retrieval/synthesizer.js";
      `,
      resolveDir: path.dirname(fileURLToPath(sourceUrl)),
      loader: "ts",
    },
    outfile: path.join(directory, "query.mjs"),
    platform: "node",
    format: "esm",
    bundle: true,
    plugins: [{
      name: "query-test-adapters",
      setup(builder) {
        const stubs = {
          express: `
            export const Router = () => ({
              post: (...args) => globalThis.__registerQueryTest(...args)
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
          "@workspace/integrations-anthropic-ai": `
            export const anthropic = {
              messages: { create() { throw new Error("Unexpected provider call"); } },
            };
            export const resolveModel = (model) => model;
          `,
          "../retrieval/index.js": `
            export const NO_MATCH_ANSWER = ${JSON.stringify(NO_MATCH_ANSWER)};
            export const retrieve = (...args) => globalThis.__queryTest.retrieve(...args);
            export const synthesizeAnswer = (...args) => globalThis.__queryTest.generate(...args);
            export const assessAnswerability = () => { throw new Error("Unexpected classifier call"); };
          `,
        };
        builder.onResolve({ filter: /.*/ }, args =>
          Object.hasOwn(stubs, args.path)
            ? { path: args.path, namespace: "query-test" }
            : undefined);
        builder.onLoad({ filter: /.*/, namespace: "query-test" }, args =>
          ({ contents: stubs[args.path], loader: "js" }));
      },
    }],
  });
  ({ synthesizeAnswer } = await import(pathToFileURL(path.join(directory, "query.mjs")).href));
} finally {
  await rm(directory, { recursive: true, force: true });
  delete globalThis.__registerQueryTest;
}
const [routePath, auth, handler] = registration;
const evidence = [{
  id: 1,
  url: "https://www.mom.gov.sg/employment-practices/leave/annual-leave/eligibility-and-entitlement",
  content: "Eligible employees receive 7 days in the first year.",
  sectionHeading: "Annual leave",
  finalScore: 1,
}];

async function invoke({
  body = { question: "What is my annual leave entitlement?" },
  chunks = evidence,
  answer = "Eligible employees receive 7 days in the first year.",
  error,
  retrievalError,
} = {}) {
  const calls = { retrieval: [], model: [], errors: [] };
  globalThis.__queryTest = {
    async retrieve(question) {
      calls.retrieval.push(question);
      if (retrievalError) throw retrievalError;
      return { chunks };
    },
    generate(question, passages, history, model, _adapter, options) {
      return synthesizeAnswer(question, passages, history, model, {
        async generate(input) {
          calls.model.push(input);
          if (error) throw error;
          return answer;
        },
        async *stream() { throw new Error("Query API must not stream"); },
      }, options);
    },
  };
  const response = Object.assign(new EventEmitter(), {
    code: 200,
    body: undefined,
    status(code) { this.code = code; return this; },
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    json(value) { this.body = value; },
  });
  try {
    await handler({ body, log: { error: (...args) => calls.errors.push(args) } }, response);
    return { response, calls };
  } finally {
    delete globalThis.__queryTest;
  }
}

test("query registration retains authentication and its endpoint", () => {
  assert.equal(routePath, "/kb/query");
  assert.equal(auth.testAuthMarker, true);
  assert.equal(registration.length, 3);
});

test("answerable query uses one answer call with all retrieved evidence and the default model", async () => {
  const { response, calls } = await invoke();
  assert.equal(response.code, 200);
  assert.equal(calls.retrieval.length, 1);
  assert.equal(calls.model.length, 1);
  assert.deepEqual(calls.model[0].passages, evidence);
  assert.deepEqual(calls.model[0].history, []);
  assert.equal(calls.model[0].model, "claude-sonnet-4-6");
  assert.deepEqual(Object.keys(response.body).sort(), ["answer", "retrievedChunks", "sources"]);
  assert.equal(response.body.retrievedChunks, 1);
  assert.equal(response.body.sources[0].url, evidence[0].url);
});

test("explicit Haiku selection is preserved", async () => {
  const { calls } = await invoke({ body: { question: "Leave?", model: "claude-haiku-4-5" } });
  assert.equal(calls.model.length, 1);
  assert.equal(calls.model[0].model, "claude-haiku-4-5");
});

test("empty retrieval returns no-match without any model calls", async () => {
  const { response, calls } = await invoke({ chunks: [] });
  assert.equal(calls.model.length, 0);
  assert.equal(response.code, 200);
  assert.deepEqual(response.body, {
    answer: NO_MATCH_ANSWER, sources: [], retrievedChunks: 0, status: "no match",
  });
});

test("model-declared insufficient evidence returns no-match without references", async () => {
  for (const answer of [NO_MATCH_ANSWER, `  ${NO_MATCH_ANSWER}\nExtra text must not leak.`]) {
    const { response, calls } = await invoke({ answer });
    assert.equal(calls.model.length, 1);
    assert.deepEqual(response.body, {
      answer: NO_MATCH_ANSWER, sources: [], retrievedChunks: 1, status: "no match",
    });
  }
});

test("invalid question or model fails validation without retrieval or model calls", async () => {
  for (const body of [{}, { question: "" }, { question: "x".repeat(2001) }, { question: "Leave?", model: "invalid" }]) {
    const { response, calls } = await invoke({ body });
    assert.equal(response.code, 400);
    assert.equal(calls.retrieval.length, 0);
    assert.equal(calls.model.length, 0);
  }
});

test("provider failures remain technical errors, never false no-match responses", async () => {
  for (const status of [429, 503]) {
    const error = Object.assign(
      new Error("Provider unavailable"),
      status === 429 ? { status, headers: { "retry-after": "0" } } : { status },
    );
    const { response, calls } = await invoke({ error });
    assert.equal(response.code, status === 429 ? 429 : 500);
    assert.deepEqual(response.body, {
      error: status === 429
        ? "The knowledge base is busy. Please try again shortly."
        : "Failed to process query",
    });
    if (status === 429) {
      assert.equal(response.headers["retry-after"], 0);
      assert.equal(calls.errors[0][0].status, 429);
      assert.equal("err" in calls.errors[0][0], false);
    } else {
      assert.deepEqual(calls.errors[0][0], { errorType: "Error", status });
    }
    assert.equal(calls.model.length, status === 429 ? 4 : 1);
  }
});

test("empty model output and retrieval failures remain explicit errors", async () => {
  for (const input of [{ answer: "" }, { retrievalError: new Error("Database unavailable") }]) {
    const { response } = await invoke(input);
    assert.equal(response.code, 500);
    assert.deepEqual(response.body, { error: "Failed to process query" });
  }
});
