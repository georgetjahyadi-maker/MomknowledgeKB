import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { NO_MATCH_ANSWER } from "../src/retrieval/answerability-helpers.ts";

// Bundle the API and conversation routes together to exercise their
// production queues. Only database, Express registration and model/retrieval IO are fake.
const registrations = new Map();
globalThis.__kbRegisterCapacity = (url, ...handlers) => registrations.set(url, handlers.at(-1));
const directory = await mkdtemp(path.join(tmpdir(), "kb-capacity-routes-"));
let queue;
try {
  await build({
    stdin: {
      contents: `
        import "./routes/kb-conversations.js";
        import "./routes/kb-query.js";
        import "./routes/kb-retrieve.js";
        export { kbRequestQueue } from "./lib/kb-request-queue.js";
      `,
      resolveDir: fileURLToPath(new URL("../src/", import.meta.url)),
      loader: "ts",
    },
    outfile: path.join(directory, "routes.mjs"),
    bundle: true, format: "esm", platform: "node",
    plugins: [{
      name: "capacity-route-adapters",
      setup(builder) {
        const stubs = {
          express: `
            export const Router = () => ({
              get() {},
              post: (...args) => globalThis.__kbRegisterCapacity(...args)
            });
          `,
          "@workspace/db": `
            export const kbConversationsTable = {id: "conversation"};
            export const kbMessagesTable = {conversationId: "conversationId", createdAt: "createdAt"};
            export const db = {
              select() { return {
                from() { return this; }, where() { return this; }, orderBy() { return this; },
                async limit(n) { return n === 1 ? [{id: "kept"}] : []; }
              }; },
              insert() { return {
                async values(value) { globalThis.__kbCapacityIO.saved.push(value); }
              }; },
              update() { return {set() { return { async where() {} }; }}; }
            };
          `,
          "drizzle-orm": "export const eq = () => {}, asc = () => {}, desc = () => {};",
          "./logger.js": "export const logger = { warn() {} };",
          "../middleware/adminAuth.js": "export const adminAuth = (_req, _res, next) => next();",
          "../retrieval/index.js": `
            export const NO_MATCH_ANSWER = ${JSON.stringify(NO_MATCH_ANSWER)};
            export const retrieve = (...args) => globalThis.__kbCapacityIO.retrieve(...args);
            export const synthesizeAnswer = (...args) => globalThis.__kbCapacityIO.generate(...args);
            export const synthesizeAnswerStream = (...args) => globalThis.__kbCapacityIO.stream(...args);
            export const extractSources = () => [], extractPassages = () => [];
          `,
        };
        builder.onResolve({ filter: /.*/ }, args => Object.hasOwn(stubs, args.path)
          ? { path: args.path, namespace: "capacity-test" } : undefined);
        builder.onLoad({ filter: /.*/, namespace: "capacity-test" }, args =>
          ({ contents: stubs[args.path], loader: "js" }));
      },
    }],
  });
  ({ kbRequestQueue: queue } = await import(pathToFileURL(path.join(directory, "routes.mjs")).href));
} finally {
  delete globalThis.__kbRegisterCapacity;
  await rm(directory, { recursive: true, force: true });
}

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};
const evidence = { chunks: [{ id: 1, content: "KB evidence", finalScore: 1 }], sources: [], stats: { timings: { totalRetrievalMs: 1 } } };
function harness(overrides = {}) {
  globalThis.__kbCapacityIO = {
    saved: [],
    async retrieve() { return evidence; },
    async generate() { return { answer: "Supported answer", sources: [] }; },
    async *stream() { yield "Supported answer."; },
    ...overrides,
  };
  return globalThis.__kbCapacityIO;
}
function invoke(kind, question = "Question") {
  const res = Object.assign(new EventEmitter(), {
    code: 200, headers: {}, headersSent: false, writableEnded: false, destroyed: false, output: "",
    status(code) { this.code = code; return this; },
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    flushHeaders() { this.headersSent = true; },
    json(body) { this.body = body; this.writableEnded = true; },
    write(text) { this.output += text; },
    end() { this.writableEnded = true; },
  });
  const req = {
    body: kind === "chat" ? { message: question } : { question },
    params: { id: "kept" }, log: { error() {} },
  };
  const route = kind === "chat" ? "/kb/conversations/:id/messages" : `/kb/${kind}`;
  return { res, completion: registrations.get(route)(req, res) };
}

test("100 actual retrieval and query handlers share capacity and reject overflow", async () => {
  const gate = deferred();
  let retrieving = 0, peak = 0;
  harness({
    async retrieve() {
      retrieving++;
      peak = Math.max(peak, retrieving);
      await gate.promise;
      retrieving--;
      return evidence;
    },
  });
  const requests = Array.from({ length: 100 }, (_, i) => invoke(i % 2 ? "retrieve" : "query", `Question ${i}`));
  await tick();
  assert.equal(queue.pending, 10);
  assert.equal(queue.size, 90);
  for (const kind of ["query", "retrieve"]) {
    const overflow = invoke(kind);
    await overflow.completion;
    assert.equal(overflow.res.code, 429);
    assert.equal(overflow.res.headers["retry-after"], 15);
    assert.equal(overflow.res.headersSent, false);
  }
  gate.resolve();
  await Promise.all(requests.map(r => r.completion));
  await tick();
  assert.equal(peak, 10);
  assert.equal(queue.size + queue.pending, 0);
  for (let i = 0; i < requests.length; i++) {
    const { res } = requests[i];
    assert.equal(res.code, 200);
    if (i % 2) {
      assert.equal(res.body.passages[0].content, "KB evidence");
    } else {
      assert.equal(res.body.answer, "Supported answer");
    }
  }
});

test("upstream 429 stays 429 for API and chat exposes a generic error while preserving the conversation", async () => {
  const limited = Object.assign(new Error("private provider detail"), {
    status: 429, headers: new Headers({ "retry-after": "0" }),
  });
  let streamCalls = 0;
  const io = harness({
    async generate() { throw limited; },
    async *stream() { streamCalls++; throw limited; },
  });
  const api = invoke("query");
  await api.completion;
  assert.equal(api.res.code, 429);
  assert.equal(api.res.headers["retry-after"], 0);
  assert.doesNotMatch(JSON.stringify(api.res.body), /private provider/);
  const chat = invoke("chat");
  await chat.completion;
  assert.equal(chat.res.code, 200);
  assert.match(chat.res.output, /"type":"error".*"message":"Failed to generate response"/);
  assert.doesNotMatch(chat.res.output, /private provider/);
  assert.equal(streamCalls, 1);
  assert.equal(io.saved.length, 1);
  assert.equal(io.saved[0].conversationId, "kept");
  // Same session remains usable for the next question.
  harness();
  const retry = invoke("chat");
  await retry.completion;
  assert.match(retry.res.output, /"type":"done"/);
});

test("a partial answer is never restarted after a rate limit, and non-rate faults are not mislabeled", async () => {
  let streamCalls = 0;
  harness({
    async generate() { throw new Error("database or model fault"); },
    async *stream() {
      streamCalls++;
      yield "A sufficiently long partial supported answer.";
      throw Object.assign(new Error("limited"), { status: 429, headers: { "retry-after": "0" } });
    },
  });
  const chat = invoke("chat");
  await chat.completion;
  assert.equal(streamCalls, 1);
  assert.match(chat.res.output, /"type":"error"/);
  const api = invoke("query");
  await api.completion;
  assert.equal(api.res.code, 500);
  assert.equal(api.res.body.error, "Failed to process query");
});

test("disconnecting a waiting retrieval removes work without executing it", async () => {
  const gate = deferred();
  let calls = 0;
  harness({ async retrieve() { calls++; await gate.promise; return evidence; } });
  const active = Array.from({ length: 10 }, () => invoke("query"));
  await tick();
  const waiting = invoke("retrieve");
  await tick();
  assert.equal(queue.size, 1);
  waiting.res.destroyed = true;
  waiting.res.emit("close");
  await waiting.completion;
  assert.equal(queue.size, 0);
  assert.equal(calls, 10);
  gate.resolve();
  await Promise.all(active.map(r => r.completion));
});
