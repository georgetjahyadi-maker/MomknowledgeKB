import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  assessAnswerabilityWithRetry,
  AnswerabilityResponseError,
} from "../src/retrieval/answerability-helpers.ts";

// Bundle the real route helpers with inert route/database adapters. No server,
// database, credentials or external model calls are used by these tests.
const routeUrl = new URL("../src/routes/kb-conversations.ts", import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), "kb-rate-limit-test-"));
const outfile = path.join(directory, "route.mjs");
await build({
  stdin: {
    contents: await readFile(routeUrl, "utf8") +
      '\nexport { runKbRequest, streamWithRetry, getRetryAfterMs, isRateLimitError, HISTORY_FETCH_LIMIT };' +
      '\nexport { kbRequestQueue as llmQueue } from "../lib/kb-request-queue.js";',
    resolveDir: path.dirname(fileURLToPath(routeUrl)),
    loader: "ts",
  },
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  plugins: [{
    name: "inert-route-adapters",
    setup(builder) {
      const stubs = {
        express: "export const Router = () => ({ get() {}, post() {} });",
        "@workspace/db": "export const db = {}, kbConversationsTable = {}, kbMessagesTable = {};",
        "drizzle-orm": "export const eq = () => {}, asc = () => {}, desc = () => {};",
        "../retrieval/index.js": `
          export const synthesizeAnswerStream = (...args) => globalThis.__kbTestStream(...args);
          export const retrieve = () => {}, extractSources = () => {}, extractPassages = () => {};
        `,
      };
      builder.onResolve({ filter: /.*/ }, args =>
        Object.hasOwn(stubs, args.path)
          ? { path: args.path, namespace: "test-adapter" }
          : undefined);
      builder.onLoad({ filter: /.*/, namespace: "test-adapter" }, args =>
        ({ contents: stubs[args.path], loader: "js" }));
    },
  }],
});
const route = await import(pathToFileURL(outfile).href);
await rm(directory, { recursive: true, force: true });

const chunks = [{ id: 1, content: "Evidence" }];
const accepted = {
  stop_reason: "end_turn",
  content: [{ type: "text", text: '{"verdict":"answerable","supportingPassages":[1]}' }],
};
const limited = (headers = { "retry-after": "0" }) =>
  Object.assign(new Error("Rate limit"), { status: 429, headers });

test("answerability recovers from 429 with Headers and preserves evidence", async () => {
  let calls = 0;
  const result = await assessAnswerabilityWithRetry(chunks, async () => {
    if (++calls < 3) throw limited(new Headers({ "retry-after": "0" }));
    return accepted;
  });
  assert.equal(calls, 3);
  assert.deepEqual(result, chunks);
});

test("answerability stops after four rate-limited attempts, preserving the original error", async () => {
  let calls = 0;
  const error = limited();
  await assert.rejects(assessAnswerabilityWithRetry(chunks, async () => {
    calls++;
    throw error;
  }), err => err === error);
  assert.equal(calls, 4);
});

test("non-429 provider errors are never retried", async () => {
  let calls = 0;
  const error = Object.assign(new Error("Unavailable"), { status: 503 });
  await assert.rejects(assessAnswerabilityWithRetry(chunks, async () => {
    calls++;
    throw error;
  }), err => err === error);
  assert.equal(calls, 1);
});

test("malformed classifier output still has only two validation attempts", async () => {
  let calls = 0;
  await assert.rejects(assessAnswerabilityWithRetry(chunks, async () => {
    calls++;
    return { stop_reason: "end_turn", content: [{ type: "text", text: "bad JSON" }] };
  }), AnswerabilityResponseError);
  assert.equal(calls, 2);
});

test("retry header parsing handles seconds, dates and SDK Headers in both helpers", async () => {
  assert.equal(route.getRetryAfterMs({ headers: { "retry-after": "1.5" } }, 0), 1500);
  assert.equal(route.getRetryAfterMs({ headers: new Headers({ "retry-after": "2" }) }, 0), 2000);
  const retryAt = new Date(Date.now() + 60_000).toUTCString();
  const delay = route.getRetryAfterMs({ headers: { "retry-after": retryAt } }, 0);
  assert.ok(delay > 58_000 && delay <= 60_000);
  assert.equal(route.getRetryAfterMs({ headers: { "retry-after": "invalid" } }, 20), 30_000);
  const fallback = route.getRetryAfterMs({}, 0);
  assert.ok(fallback >= 1000 && fallback < 1500);
  assert.equal(route.isRateLimitError({ status: 429 }), true);
  assert.equal(route.isRateLimitError({ status: 500 }), false);
  assert.equal(route.HISTORY_FETCH_LIMIT, 7);
});

test("live stream retries a 429 before text without duplicating the answer", async () => {
  let calls = 0;
  globalThis.__kbTestStream = async function* () {
    if (++calls === 1) throw limited();
    yield "Supported ";
    yield "answer";
  };
  const deltas = [];
  await route.streamWithRetry("question", chunks, [], "claude-haiku-4-5", d => deltas.push(d));
  assert.equal(calls, 2);
  assert.deepEqual(deltas, ["Supported ", "answer"]);
});

test("live stream never restarts after receiving text", async () => {
  let calls = 0;
  const error = limited();
  globalThis.__kbTestStream = async function* () {
    calls++;
    yield "Partial answer";
    throw error;
  };
  const deltas = [];
  await assert.rejects(
    route.streamWithRetry("question", chunks, [], "claude-haiku-4-5", d => deltas.push(d)),
    err => err === error,
  );
  assert.equal(calls, 1);
  assert.deepEqual(deltas, ["Partial answer"]);
});

test("live stream stops after four 429 attempts and passes other errors through", async () => {
  for (const status of [429, 503]) {
    let calls = 0;
    const error = Object.assign(limited(), { status });
    globalThis.__kbTestStream = async function* () { calls++; throw error; };
    await assert.rejects(
      route.streamWithRetry("question", chunks, [], "claude-haiku-4-5", () => {}),
      err => err === error,
    );
    assert.equal(calls, status === 429 ? 4 : 1);
  }
});

test("50 simultaneous live-chat requests never exceed three active streams", async () => {
  let active = 0;
  let peak = 0;
  globalThis.__kbTestStream = async function* (message) {
    active++;
    peak = Math.max(peak, active);
    try {
      await new Promise(resolve => setTimeout(resolve, 2));
      yield message;
    } finally {
      active--;
    }
  };
  await Promise.all(Array.from({ length: 50 }, async (_, i) => {
    const deltas = [];
    await route.runKbRequest(() =>
      route.streamWithRetry(`question ${i}`, chunks, [], "claude-haiku-4-5", d => deltas.push(d)));
    assert.deepEqual(deltas, [`question ${i}`]);
  }));
  assert.equal(peak, 3);
  assert.equal(active, 0);
  assert.equal(route.llmQueue.size, 0);
});
