import assert from "node:assert/strict";
import test from "node:test";
import {
  KbRequestQueue, KbCapacityError, kbRetryAfterSeconds, isKbRateLimitError, KB_QUEUE_WAIT_MS,
} from "../src/lib/kb-request-queue.ts";
import { rateLimiter } from "../src/middleware/rateLimiter.ts";

const tick = () => new Promise(resolve => setImmediate(resolve));
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};

test("the default queue wait is five minutes", () => {
  assert.equal(KB_QUEUE_WAIT_MS, 5 * 60 * 1000);
});

test("100 accepted mixed workloads share ten slots; request 101 receives 429", async () => {
  const queue = new KbRequestQueue();
  const gate = deferred();
  let active = 0, peak = 0;
  const results = Array.from({ length: 100 }, (_, index) => queue.run(async () => {
    active++;
    peak = Math.max(peak, active);
    await gate.promise;
    active--;
    return `${index % 2 ? "chat" : "api"} ${index}`;
  }));
  await tick();
  assert.equal(queue.pending, 10);
  assert.equal(queue.size, 90);
  await assert.rejects(queue.run(async () => "overflow"), error =>
    error instanceof KbCapacityError && error.status === 429);
  gate.resolve();
  assert.equal((await Promise.all(results)).length, 100);
  await tick();
  assert.equal(peak, 10);
  assert.equal(queue.size + queue.pending, 0);
  assert.equal(await queue.run(async () => "recovered"), "recovered");
});

test("waiting tasks run FIFO and failures free their slots", async () => {
  const queue = new KbRequestQueue(1, 3);
  const gate = deferred();
  const order = [];
  const first = queue.run(async () => { await gate.promise; throw new Error("failed"); });
  const rejected = assert.rejects(first, /failed/);
  const second = queue.run(async () => { order.push(2); });
  const third = queue.run(async () => { order.push(3); });
  gate.resolve();
  await Promise.all([rejected, second, third]);
  assert.deepEqual(order, [2, 3]);
});

test("queue wait is bounded and expired tasks never execute", async () => {
  const queue = new KbRequestQueue(1, 2, 20);
  const gate = deferred();
  const first = queue.run(() => gate.promise);
  let ran = false;
  const queued = queue.run(async () => { ran = true; });
  // The implementation's timeout does not keep a server process alive.
  const keepAlive = setTimeout(() => {}, 100);
  try {
    await assert.rejects(queued, error => error.status === 429 && /timed out/.test(error.message));
    assert.equal(ran, false);
    assert.equal(queue.size, 0);
  } finally {
    clearTimeout(keepAlive);
    gate.resolve();
    await first;
  }
});

test("disconnected queued callers are removed without running work", async () => {
  const queue = new KbRequestQueue(1, 2);
  const gate = deferred();
  const first = queue.run(() => gate.promise);
  const controller = new AbortController();
  let ran = false;
  const queued = queue.run(async () => { ran = true; }, controller.signal);
  controller.abort();
  await assert.rejects(queued, { name: "AbortError" });
  assert.equal(queue.size, 0);
  assert.equal(ran, false);
  gate.resolve();
  await first;
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(queue.run(async () => {}, alreadyAborted.signal), { name: "AbortError" });
});

test("disconnecting running work cannot prematurely open another execution slot", async () => {
  const queue = new KbRequestQueue(1, 2);
  const gate = deferred();
  const controller = new AbortController();
  const first = queue.run(() => gate.promise, controller.signal);
  await tick();
  controller.abort();
  let ran = false;
  const next = queue.run(async () => { ran = true; });
  await tick();
  assert.equal(queue.pending, 1);
  assert.equal(ran, false);
  gate.resolve();
  await Promise.all([first, next]);
  assert.equal(ran, true);
});

test("accepted queued callers are notified; overflow is rejected without starting a stream", async () => {
  const queue = new KbRequestQueue(1, 2);
  const gate = deferred();
  const first = queue.run(() => gate.promise);
  let notices = 0;
  const next = queue.run(async () => {}, undefined, () => { notices++; });
  await assert.rejects(queue.run(async () => {}, undefined, () => { notices++; }), KbCapacityError);
  assert.equal(notices, 1);
  gate.resolve();
  await Promise.all([first, next]);
});

test("retry hints preserve provider seconds and dates without exposing provider details", () => {
  assert.equal(kbRetryAfterSeconds({ headers: new Headers({ "retry-after": "2.1" }) }), 3);
  assert.equal(kbRetryAfterSeconds({ headers: { "retry-after": "0" } }), 0);
  const seconds = kbRetryAfterSeconds({ headers: { "retry-after": new Date(Date.now() + 20_000).toUTCString() } });
  assert.ok(seconds >= 19 && seconds <= 20);
  assert.equal(kbRetryAfterSeconds({ headers: { "retry-after": "invalid" } }), 15);
  assert.equal(isKbRateLimitError({ status: 429 }), true);
  assert.equal(isKbRateLimitError({ status: 503 }), false);
  assert.equal(isKbRateLimitError(new Error("429 in a message is not a status")), false);
});

test("the message limiter admits 100 requests, rejects 101 with a retry hint, and keeps request state", () => {
  const limit = rateLimiter(100, 60_000);
  const req = {
    path: "/kb/conversations/queue-unit-test/messages",
    headers: {}, socket: { remoteAddress: "queue-unit-test" },
    session: { conversationId: "retained" },
  };
  let nextCalls = 0;
  const res = {
    code: 200, headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; },
  };
  for (let index = 0; index < 101; index++) limit(req, res, () => { nextCalls++; });
  assert.equal(nextCalls, 100);
  assert.equal(res.code, 429);
  assert.ok(res.headers["Retry-After"] > 0 && res.headers["Retry-After"] <= 60);
  assert.deepEqual(req.session, { conversationId: "retained" });
});
