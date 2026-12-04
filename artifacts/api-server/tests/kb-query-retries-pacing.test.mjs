import assert from "node:assert/strict";
import test from "node:test";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { EventEmitter } from "node:events";
import { build } from "esbuild";

// Bundle real kb-query.ts + real query-preprocessor.ts + real anthropic-quota.ts
// + real kb-request-queue.ts with inert retrieval/model/logger stubs so this suite
// runs directly under plain `node --test` without needing a TypeScript loader.
const queryUrl = new URL("../src/routes/kb-query.ts", import.meta.url);
const directory = await mkdtemp(path.join(tmpdir(), "kb-query-retry-test-"));
let registration;
let bundled;
globalThis.__registerRetryRoute = (...args) => { registration = args; };

try {
  const outfile = path.join(directory, "bundle.mjs");
  await build({
    stdin: {
      contents: `
        ${await readFile(queryUrl, "utf8")}
        export {
          QuotaCooldownError,
          extractSafeQuotaHeaders,
          getAnthropicCooldownRemainingMs,
          recordAnthropicCooldown,
          resetAnthropicCooldown,
          runWithAnthropicRetry,
        } from "../lib/anthropic-quota.js";
        export {
          kbRetryAfterSeconds,
          parseKbRetryAfterMs,
        } from "../lib/kb-request-queue.js";
        export { preprocessQuery } from "../retrieval/query-preprocessor.js";
      `,
      resolveDir: path.dirname(fileURLToPath(queryUrl)),
      loader: "ts",
    },
    outfile,
    platform: "node",
    format: "esm",
    bundle: true,
    plugins: [{
      name: "retry-route-test-adapters",
      setup(builder) {
        const stubs = {
          express: `
            export const Router = () => ({
              post: (...args) => globalThis.__registerRetryRoute(...args)
            });
          `,
          "../middleware/adminAuth.js": `
            export const adminAuth = Object.assign(() => {}, { testAuthMarker: true });
          `,
          "../lib/logger.js": `
            export const logger = {
              info: (...args) => globalThis.__retryLogs?.info?.(...args),
              warn: (...args) => globalThis.__retryLogs?.warn?.(...args),
              error: (...args) => globalThis.__retryLogs?.error?.(...args),
            };
          `,
          "./logger.js": `
            export const logger = {
              info: (...args) => globalThis.__retryLogs?.info?.(...args),
              warn: (...args) => globalThis.__retryLogs?.warn?.(...args),
              error: (...args) => globalThis.__retryLogs?.error?.(...args),
            };
          `,
          "../retrieval/index.js": `
            export const NO_MATCH_ANSWER = "I do not have enough information in the knowledge base to answer this question.";
            export const retrieve = (...args) => globalThis.__retryRoute.retrieve(...args);
            export const synthesizeAnswer = (...args) => globalThis.__retryRoute.synthesizeAnswer(...args);
          `,
          "@workspace/integrations-anthropic-ai": `
            export const anthropic = {
              messages: {
                create: (...args) => globalThis.__retryAnthropic.create(...args),
              },
            };
            export const resolveModel = (model) => model;
          `,
        };
        builder.onResolve({ filter: /.*/ }, args =>
          Object.hasOwn(stubs, args.path)
            ? { path: args.path, namespace: "retry-route-test" }
            : undefined);
        builder.onLoad({ filter: /.*/, namespace: "retry-route-test" }, args =>
          ({ contents: stubs[args.path], loader: "js" }));
      },
    }],
  });
  bundled = await import(pathToFileURL(outfile).href);
} finally {
  await rm(directory, { recursive: true, force: true });
  delete globalThis.__registerRetryRoute;
}

const [, , queryHandler] = registration;
const {
  QuotaCooldownError,
  extractSafeQuotaHeaders,
  getAnthropicCooldownRemainingMs,
  kbRetryAfterSeconds,
  parseKbRetryAfterMs,
  preprocessQuery,
  recordAnthropicCooldown,
  resetAnthropicCooldown,
  runWithAnthropicRetry,
} = bundled;

function createVirtualClock(startMs = 1_700_000_000_000) {
  let current = startMs;
  const sleeps = [];
  return {
    now: () => current,
    advance: (ms) => { current += ms; },
    sleeps,
    sleep: async (ms, signal) => {
      if (signal?.aborted) throw new DOMException("Request cancelled", "AbortError");
      sleeps.push(ms);
      current += ms;
    },
  };
}

function make429(headers) {
  return Object.assign(new Error("Rate limit exceeded"), { status: 429, headers });
}

test("header parsing honors retry-after-ms, case-insensitive Retry-After, HTTP-date, and allowlists safe quota headers", () => {
  const now = 1_700_000_000_000;
  assert.equal(parseKbRetryAfterMs({ "retry-after-ms": "1250" }, now), 1250);
  assert.equal(parseKbRetryAfterMs({ "Retry-After": "3.2" }, now), 3200);
  assert.equal(parseKbRetryAfterMs(new Headers({ "retry-after": "0" }), now), 0);
  assert.equal(
    parseKbRetryAfterMs({ "Retry-After": new Date(now + 5000).toUTCString() }, now),
    5000,
  );

  assert.equal(kbRetryAfterSeconds({ headers: { "retry-after-ms": "2100" } }), 3);
  assert.equal(kbRetryAfterSeconds({ headers: { "Retry-After": "7" } }), 7);
  assert.equal(kbRetryAfterSeconds({ headers: {} }), 15);

  const safe = extractSafeQuotaHeaders(new Headers({
    "retry-after": "12",
    "x-ratelimit-remaining": "0",
    "anthropic-ratelimit-requests-limit": "50",
    "anthropic-ratelimit-requests-remaining": "5",
    "request-id": "req_123",
    "authorization": "Bearer super-secret-key",
    "x-api-key": "sk-ant-secret",
    "cookie": "session=abc",
    "x-custom-secret": "do-not-log",
  }));

  assert.deepEqual(safe, {
    "retry-after": "12",
    "request-id": "req_123",
    "x-ratelimit-remaining": "0",
    "anthropic-ratelimit-requests-limit": "50",
    "anthropic-ratelimit-requests-remaining": "5",
  });
});

test("retry honors upstream Retry-After, logs safe quota headers/attempts, and recovers on later attempt", async () => {
  resetAnthropicCooldown();
  const clock = createVirtualClock();
  const warnings = [];
  let attempts = 0;

  const result = await runWithAnthropicRetry(
    async ({ attempt }) => {
      attempts++;
      if (attempt === 1) {
        throw make429(new Headers({
          "retry-after": "4",
          "x-ratelimit-remaining": "0",
          "authorization": "Bearer secret",
        }));
      }
      if (attempt === 2) {
        throw make429({ "retry-after-ms": "1500", "request-id": "req_2" });
      }
      return "grounded answer";
    },
    {
      model: "claude-sonnet-4-6",
      operation: "kb.query.synthesize",
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
      log: { warn: (obj, msg) => warnings.push({ obj, msg }) },
    },
  );

  assert.equal(result, "grounded answer");
  assert.equal(attempts, 3);
  assert.deepEqual(clock.sleeps, [4000, 1500]);
  assert.equal(warnings.length, 2);
  assert.equal(warnings[0].obj.attempt, 1);
  assert.equal(warnings[0].obj.delayMs, 4000);
  assert.deepEqual(warnings[0].obj.quotaHeaders, {
    "retry-after": "4",
    "x-ratelimit-remaining": "0",
  });
  assert.equal("authorization" in warnings[0].obj.quotaHeaders, false);
  assert.equal(warnings[1].obj.attempt, 2);
  assert.equal(warnings[1].obj.delayMs, 1500);
  resetAnthropicCooldown();
});

test("retry stops early when Retry-After exceeds deadline and preserves full cooldown expiry beyond 60s", async () => {
  resetAnthropicCooldown();
  const clock = createVirtualClock();
  const warnings = [];
  const rateErr = make429(new Headers({ "retry-after": "120" }));
  let firstCalls = 0;

  await assert.rejects(
    () => runWithAnthropicRetry(
      async () => {
        firstCalls++;
        throw rateErr;
      },
      {
        model: "claude-sonnet-4-6",
        operation: "kb.query.synthesize",
        deadlineMs: 45_000,
        now: clock.now,
        sleep: clock.sleep,
        log: { warn: (obj, msg) => warnings.push({ obj, msg }) },
      },
    ),
    (err) => err === rateErr && kbRetryAfterSeconds(err) === 120,
  );

  assert.equal(firstCalls, 1);
  assert.deepEqual(clock.sleeps, []);
  assert.equal(warnings[0].obj.exhaustedReason, "deadline_exceeded");
  assert.equal(getAnthropicCooldownRemainingMs(clock.now()), 120_000);

  // 61s later: 59s remain, so a new request with a 45s deadline fails fast with Retry-After: 59.
  clock.advance(61_000);
  let secondCalls = 0;
  await assert.rejects(
    () => runWithAnthropicRetry(
      async () => {
        secondCalls++;
        return "should not execute";
      },
      {
        model: "claude-sonnet-4-6",
        operation: "kb.query.synthesize",
        deadlineMs: 45_000,
        now: clock.now,
        sleep: clock.sleep,
        log: { warn() {} },
      },
    ),
    (err) => err instanceof QuotaCooldownError && err.status === 429 && kbRetryAfterSeconds(err) === 59,
  );
  assert.equal(secondCalls, 0);

  // After the full 120s window expires, requests proceed normally.
  clock.advance(59_000);
  let thirdCalls = 0;
  const ok = await runWithAnthropicRetry(
    async () => {
      thirdCalls++;
      return "recovered";
    },
    {
      model: "claude-sonnet-4-6",
      operation: "kb.query.synthesize",
      deadlineMs: 45_000,
      now: clock.now,
      sleep: clock.sleep,
      log: { warn() {} },
    },
  );
  assert.equal(ok, "recovered");
  assert.equal(thirdCalls, 1);
  resetAnthropicCooldown();
});

test("bounded exponential backoff applies when Retry-After is absent and stops at maxAttempts", async () => {
  resetAnthropicCooldown();
  const clock = createVirtualClock();
  const rateErr = make429(undefined);
  let attempts = 0;

  await assert.rejects(
    () => runWithAnthropicRetry(
      async () => {
        attempts++;
        throw rateErr;
      },
      {
        model: "claude-sonnet-4-6",
        operation: "kb.query.synthesize",
        maxAttempts: 4,
        baseBackoffMs: 1_000,
        maxBackoffMs: 3_000,
        deadlineMs: 30_000,
        now: clock.now,
        sleep: clock.sleep,
        random: () => 0,
        log: { warn() {} },
      },
    ),
    (err) => err === rateErr && kbRetryAfterSeconds(err) === 15,
  );

  assert.equal(attempts, 4);
  assert.deepEqual(clock.sleeps, [1_000, 2_000, 3_000]);
  resetAnthropicCooldown();
});

test("re-checks shared cooldown after waking if another caller extended it", async () => {
  resetAnthropicCooldown();
  const clock = createVirtualClock();
  recordAnthropicCooldown({ "retry-after": "3" }, 0, clock.now());

  let extended = false;
  let attempts = 0;
  const customSleep = async (ms, signal) => {
    await clock.sleep(ms, signal);
    if (!extended) {
      extended = true;
      recordAnthropicCooldown({ "retry-after": "4" }, 0, clock.now());
    }
  };

  const result = await runWithAnthropicRetry(
    async () => {
      attempts++;
      return "ok";
    },
    {
      model: "claude-sonnet-4-6",
      operation: "kb.query.synthesize",
      deadlineMs: 20_000,
      now: clock.now,
      sleep: customSleep,
      log: { warn() {} },
    },
  );

  assert.equal(result, "ok");
  assert.equal(attempts, 1);
  assert.deepEqual(clock.sleeps, [3_000, 4_000]);
  resetAnthropicCooldown();
});

test("abort signal cancels retry backoff immediately without extra attempts", async () => {
  resetAnthropicCooldown();
  const controller = new AbortController();
  let attempts = 0;
  const started = Date.now();

  const pending = runWithAnthropicRetry(
    async () => {
      attempts++;
      setTimeout(() => controller.abort(), 15);
      throw make429({ "retry-after": "10" });
    },
    {
      model: "claude-sonnet-4-6",
      operation: "kb.query.synthesize",
      signal: controller.signal,
      log: { warn() {} },
    },
  );

  await assert.rejects(pending, (err) => err.name === "AbortError");
  assert.equal(attempts, 1);
  assert.ok(Date.now() - started < 1_000, "abort should cancel backoff sleep immediately");
  resetAnthropicCooldown();
});

test("POST /api/kb/query retries transient 429, preserves Retry-After on exhaustion, and skips preprocessQuery during cooldown", async () => {
  resetAnthropicCooldown();
  const warnings = [];
  const errors = [];
  globalThis.__retryLogs = {
    warn: (obj, msg) => warnings.push({ obj, msg }),
    error: (obj, msg) => errors.push({ obj, msg }),
  };

  let synthesizeCalls = 0;
  globalThis.__retryRoute = {
    retrieve: async () => ({
      chunks: [{
        id: 1,
        url: "https://www.mom.gov.sg/leave",
        content: "Employees get 7 days of annual leave.",
        sectionHeading: "Annual leave",
        finalScore: 0.9,
      }],
    }),
    synthesizeAnswer: async () => {
      synthesizeCalls++;
      if (synthesizeCalls === 1) {
        throw make429({ "retry-after": "0", "x-ratelimit-remaining": "0" });
      }
      return {
        answer: "Employees get 7 days of annual leave [1].",
        status: "match",
        sources: [{ url: "https://www.mom.gov.sg/leave", excerpt: "Employees get 7 days…", score: 0.9 }],
        passages: [],
      };
    },
  };

  const res1 = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    body: undefined,
    writableEnded: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.writableEnded = true; return this; },
  });

  await queryHandler(
    {
      body: { question: "What is annual leave?" },
      log: {
        warn: (obj, msg) => warnings.push({ obj, msg }),
        error: (obj, msg) => errors.push({ obj, msg }),
      },
    },
    res1,
  );

  assert.equal(res1.statusCode, 200);
  assert.equal(synthesizeCalls, 2);
  assert.match(res1.body.answer, /7 days/);
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].obj.attempt, 1);

  // Exhaust retries with Retry-After exceeding 45s deadline -> 429 preserving Retry-After: 60.
  // Verify raw upstream error message/body markers never appear in captured logs.
  resetAnthropicCooldown();
  const upstreamBodyMarker = "UPSTREAM_SECRET_BODY_MARKER_98765";
  let exhaustedCalls = 0;
  globalThis.__retryRoute.synthesizeAnswer = async () => {
    exhaustedCalls++;
    throw Object.assign(
      new Error(`Upstream rejected request: ${upstreamBodyMarker}`),
      {
        status: 429,
        headers: new Headers({
          "retry-after": "60",
          "x-ratelimit-remaining": "0",
          "authorization": `Bearer ${upstreamBodyMarker}`,
        }),
        error: { type: "rate_limit_error", message: upstreamBodyMarker },
        body: { raw: upstreamBodyMarker },
      },
    );
  };

  const res2 = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {},
    body: undefined,
    writableEnded: false,
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; this.writableEnded = true; return this; },
  });

  await queryHandler(
    {
      body: { question: "What is annual leave?" },
      log: { error: (obj, msg) => errors.push({ obj, msg }) },
    },
    res2,
  );

  assert.equal(res2.statusCode, 429);
  assert.equal(res2.headers["retry-after"], 60);
  assert.equal(exhaustedCalls, 1);
  assert.deepEqual(errors[0].obj, {
    status: 429,
    model: "claude-sonnet-4-6",
    retryAfterSeconds: 60,
    quotaHeaders: {
      "retry-after": "60",
      "x-ratelimit-remaining": "0",
    },
  });
  assert.equal("err" in errors[0].obj, false);
  assert.equal(JSON.stringify(errors).includes(upstreamBodyMarker), false);
  assert.equal(JSON.stringify(warnings).includes(upstreamBodyMarker), false);

  // preprocessQuery skips immediately while shared cooldown is active.
  let preprocessApiCalls = 0;
  globalThis.__retryAnthropic = {
    create: async () => {
      preprocessApiCalls++;
      return { content: [{ type: "text", text: '{"queries":["leave"],"entities":[]}' }] };
    },
  };
  const skipped = await preprocessQuery("time off");
  assert.equal(skipped, null);
  assert.equal(preprocessApiCalls, 0);

  resetAnthropicCooldown();
});
