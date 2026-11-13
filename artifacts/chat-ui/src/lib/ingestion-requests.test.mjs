import assert from "node:assert/strict";
import test from "node:test";
import { createIngestionBatches, readApiError, runIngestionBatches } from "./ingestion-requests.ts";

const urls = Array.from({ length: 1459 }, (_, i) => `https://www.mom.gov.sg/faq/topic/question-${i}`);
const stream = events => new Response(events.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""), {
  headers: { "Content-Type": "text/event-stream" },
});
function options(overrides = {}) {
  return { urls, sourceId: 50, signal: new AbortController().signal,
    request: async () => stream([{ type: "complete" }]), onEvent() {}, ...overrides };
}

test("all 1,459 URLs retain order and source across bounded requests", () => {
  const batches = createIngestionBatches(urls, 50);
  assert.equal(batches.length, 59);
  assert.deepEqual(batches.flatMap(batch => batch.urls), urls);
  for (const batch of batches) {
    assert.equal(batch.sourceId, 50);
    assert.ok(batch.urls.length <= 25);
    assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= 64 * 1024);
  }
});

test("batch sizes use encoded bytes, including long non-ASCII URLs", () => {
  const long = Array.from({ length: 30 }, (_, i) => `https://example.com/${"語".repeat(3000)}/${i}`);
  const batches = createIngestionBatches(long);
  assert.ok(batches.length > 2);
  for (const batch of batches) assert.ok(Buffer.byteLength(JSON.stringify(batch)) <= 64 * 1024);
  assert.deepEqual(batches.flatMap(batch => batch.urls), long);
  assert.equal("sourceId" in batches[0], false);
});

test("oversized individual URL is rejected before any requests", async () => {
  let calls = 0;
  await assert.rejects(runIngestionBatches(options({
    urls: [...urls, `https://example.com/${"a".repeat(70000)}`],
    request: async () => { calls++; return stream([{ type: "complete" }]); },
  })), /too long/);
  assert.equal(calls, 0);
});

test("sequential batches consume completion before starting the next request", async () => {
  let calls = 0, completions = 0, documents = 0;
  await runIngestionBatches(options({
    request: async body => {
      assert.equal(calls, completions);
      calls++;
      return stream([...body.urls.map(url => ({ type: "done", url, chunkCount: 2 })),
        { type: "complete" }]);
    },
    onEvent: event => {
      if (event.type === "complete") completions++;
      if (event.type === "done") documents++;
    },
  }));
  assert.equal(calls, 59);
  assert.equal(documents, 1459);
});

test("disconnection prevents subsequent batches without retrying saved work", async () => {
  let calls = 0;
  await assert.rejects(runIngestionBatches(options({
    request: async () => { calls++; return stream([{ type: "done", url: urls[0] }]); },
  })), /server may still be processing/);
  assert.equal(calls, 1);
});

test("HTML 413 and proxy failures show actionable errors rather than JSON syntax", async () => {
  assert.match(await readApiError(new Response("<!DOCTYPE html>too large", { status: 413 }), "Failed"), /smaller batches/);
  assert.equal(await readApiError(new Response("<html>proxy</html>", { status: 502 }), "Ingestion request failed"),
    "Ingestion request failed (HTTP 502).");
  assert.equal(await readApiError(Response.json({ error: "Another ingestion is running" }, { status: 409 }), "Failed"),
    "Another ingestion is running");
});

test("HTTP errors stop the queue and preserve the server's JSON message", async () => {
  let calls = 0;
  await assert.rejects(runIngestionBatches(options({
    request: async () => { calls++; return Response.json({ error: "Database unavailable" }, { status: 503 }); },
  })), /Database unavailable/);
  assert.equal(calls, 1);
});

test("HTML success response cannot be reported as a completed ingestion", async () => {
  await assert.rejects(runIngestionBatches(options({
    request: async () => new Response("<!DOCTYPE html>wrong route", { headers: { "Content-Type": "text/html" } }),
  })), /unexpected response/);
});

test("malformed progress and server error events stop further requests", async () => {
  for (const response of [
    new Response("data: {invalid}\n\n", { headers: { "Content-Type": "text/event-stream" } }),
    stream([{ type: "error", message: "Graph failed" }]),
  ]) {
    let calls = 0;
    await assert.rejects(runIngestionBatches(options({
      request: async () => { calls++; return response; },
    })), /Invalid ingestion progress|Graph failed/);
    assert.equal(calls, 1);
  }
});

test("cancelling after a batch prevents the next request", async () => {
  const controller = new AbortController();
  let calls = 0;
  await assert.rejects(runIngestionBatches(options({
    signal: controller.signal,
    request: async () => { calls++; return stream([{ type: "complete" }]); },
    onEvent: event => { if (event.type === "complete") controller.abort(); },
  })), { name: "AbortError" });
  assert.equal(calls, 1);
});

test("per-document failures are preserved while the batch may finish", async () => {
  const events = [];
  await runIngestionBatches(options({
    urls: urls.slice(0, 2),
    request: async () => stream([
      { type: "failed", url: urls[0], message: "Failed to fetch page" },
      { type: "done", url: urls[1], chunkCount: 1 },
      { type: "complete" },
    ]),
    onEvent: event => events.push(event),
  }));
  assert.equal(events.filter(event => event.type === "failed").length, 1);
  assert.equal(events.filter(event => event.type === "done").length, 1);
});
