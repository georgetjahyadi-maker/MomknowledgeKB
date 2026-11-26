import assert from "node:assert/strict";
import test from "node:test";
import { anthropic } from "./client.ts";
import { runBackgroundClaudeCall } from "./background-queue.ts";

test("shared SDK retries a rate-limited request five times, then exposes 429", async () => {
  let requests = 0;
  const client = anthropic.withOptions({
    apiKey: "test-only-not-a-credential",
    baseURL: "https://example.invalid",
    fetch: async () => {
      requests++;
      return new Response(JSON.stringify({
        type: "error",
        error: { type: "rate_limit_error", message: "Test rate limit" },
      }), {
        status: 429,
        headers: { "content-type": "application/json", "retry-after-ms": "1" },
      });
    },
  });
  assert.equal(client.maxRetries, 5);
  await assert.rejects(
    client.messages.create({
      model: "claude-haiku-4-5",
      max_tokens: 150,
      messages: [{ role: "user", content: "test" }],
    }),
    (error) => error.status === 429,
  );
  assert.equal(requests, 6); // Original attempt plus five retries.
});

test("SDK returns a successful retry without another application retry", async () => {
  let requests = 0;
  const client = anthropic.withOptions({
    apiKey: "test-only-not-a-credential",
    baseURL: "https://example.invalid",
    fetch: async () => {
      requests++;
      if (requests === 1) {
        return new Response('{"error":{"type":"rate_limit_error","message":"busy"}}', {
          status: 429,
          headers: { "content-type": "application/json", "retry-after-ms": "1" },
        });
      }
      return Response.json({
        id: "test-message", type: "message", role: "assistant",
        model: "claude-haiku-4-5", content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn", stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    },
  });
  const result = await client.messages.create({
    model: "claude-haiku-4-5", max_tokens: 150,
    messages: [{ role: "user", content: "test" }],
  });
  assert.equal(result.content[0].text, "OK");
  assert.equal(requests, 2);
});

test("background calls serialize and retain a 500ms gap after failures", async () => {
  let active = 0;
  let peakActive = 0;
  let previousEnd = 0;
  const gaps = [];
  const results = await Promise.allSettled([0, 1, 2].map((index) =>
    runBackgroundClaudeCall(async () => {
      if (previousEnd) gaps.push(Date.now() - previousEnd);
      active++;
      peakActive = Math.max(peakActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (index === 1) throw new Error("Test extraction failure");
        return index;
      } finally {
        active--;
        previousEnd = Date.now();
      }
    }),
  ));
  assert.equal(peakActive, 1);
  assert.ok(gaps.every((gap) => gap >= 490), JSON.stringify(gaps));
  assert.deepEqual(results.map((result) => result.status), [
    "fulfilled", "rejected", "fulfilled",
  ]);
});
