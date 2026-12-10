import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  createLoggedMessage,
  createObservedAnthropic,
  streamLoggedMessage,
} from "./observability.ts";
import { logEvent, withLogContext } from "./log-context.ts";
import { runBackgroundClaudeCall } from "./background-queue.ts";
import { KbRequestQueue } from "../../../artifacts/api-server/src/lib/kb-request-queue.ts";

const request = {
  model: "test-model",
  max_tokens: 16,
  messages: [{ role: "user", content: "private prompt" }],
};
const message = {
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: request.model,
  content: [{ type: "text", text: "private answer" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 4, output_tokens: 2 },
};

function recorder() {
  const records = [];
  const sink = Object.fromEntries(
    ["debug", "info", "warn", "error"].map((level) => [
      level,
      (fields) => records.push({ ...fields, level }),
    ]),
  );
  return { records, run: (fields, work) => withLogContext(fields, work, sink) };
}

function observed(fetch) {
  return createObservedAnthropic({
    apiKey: "credential-fixture",
    baseURL: "https://example.invalid",
    fetch,
  });
}

function providerError(status, id, message = "private provider error") {
  return Response.json(
    { error: { type: "provider_error", message } },
    {
      status,
      headers: {
        "request-id": id,
        "retry-after-ms": "1",
        "set-cookie": "sensitive_cookie",
      },
    },
  );
}

test("recovered SDK 429 and terminal 401 retain origin, quota and provider IDs", async () => {
  const { records, run } = recorder();
  const previous = process.env.ANTHROPIC_LOG_PAYLOADS;
  delete process.env.ANTHROPIC_LOG_PAYLOADS;
  try {
    let requests = 0;
    const client = observed(async () => {
      requests++;
      if (requests === 1) return providerError(429, "over-quota");
      if (requests === 2)
        return Response.json(message, { headers: { "request-id": "success" } });
      return providerError(401, "rejected");
    });
    await run({ requestId: "req-1", route: "/api/kb/query" }, async () => {
      assert.equal(
        (await createLoggedMessage("answer", () => client, request)).id,
        message.id,
      );
      await assert.rejects(
        createLoggedMessage("expand", () => client, request),
        { status: 401 },
      );
    });
    const attempts = records.filter(
      (row) => row.event === "anthropic.attempt.finished",
    );
    assert.deepEqual(
      attempts.map((row) => [row.attempt, row.status, row.providerRequestId]),
      [
        [1, 429, "over-quota"],
        [2, 200, "success"],
        [1, 401, "rejected"],
      ],
    );
    assert.equal(attempts[0].callId, attempts[1].callId);
    assert.notEqual(attempts[1].callId, attempts[2].callId);
    assert.equal(attempts[0].quotaHeaders["retry-after-ms"], "1");
    assert.equal(attempts[2].credentialMode, "api_key");
    assert.ok(
      records.every(
        (row) => row.route === "/api/kb/query" && row.requestId === "req-1",
      ),
    );
    assert.doesNotMatch(
      JSON.stringify(records),
      /private|sensitive_cookie|credential-fixture/,
    );
  } finally {
    if (previous !== undefined) process.env.ANTHROPIC_LOG_PAYLOADS = previous;
  }
});

test("payload opt-in captures bounded text and recovered error text with binary and keys removed", async () => {
  const { records, run } = recorder();
  const previous = process.env.ANTHROPIC_LOG_PAYLOADS;
  const previousKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_LOG_PAYLOADS = "true";
  process.env.ANTHROPIC_API_KEY = "credential-fixture";
  try {
    let requests = 0;
    const client = observed(async () =>
      ++requests === 1
        ? providerError(429, "retry", "busy credential-fixture")
        : Response.json(message),
    );
    await run({ runId: "test-run", entrypoint: "kb:crawl build" }, () =>
      createLoggedMessage("ocr", () => client, {
        ...request,
        system: "system credential-fixture",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: "dGVzdC1pbWFnZQ==",
                },
              },
              { type: "text", text: "文".repeat(40_000) },
            ],
          },
        ],
      }),
    );
    await setImmediate();
    const start = records.find((row) => row.requestPayload);
    assert.equal(start.requestPayload.truncated, true);
    assert.ok(Buffer.byteLength(start.requestPayload.text) <= 65536);
    assert.match(start.requestPayload.text, /image\/png/);
    assert.match(
      records.find((row) => row.responsePayload).responsePayload.text,
      /private answer/,
    );
    assert.match(
      records.find((row) => row.errorPayload).errorPayload.text,
      /busy \[REDACTED\]/,
    );
    assert.ok(records.every((row) => row.runId === "test-run"));
    assert.doesNotMatch(
      JSON.stringify(records),
      /credential-fixture|dGVzdC1pbWFnZQ==|sensitive_cookie/,
    );
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_LOG_PAYLOADS;
    else process.env.ANTHROPIC_LOG_PAYLOADS = previous;
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  }
});

test("exhausted 429s and transport failures have a terminal event", async () => {
  const { records, run } = recorder();
  await run({}, async () => {
    const throttled = observed(async () => providerError(429, "busy"));
    await assert.rejects(
      createLoggedMessage("throttled", () => throttled, request, {
        maxRetries: 2,
      }),
      { status: 429 },
    );
    const unavailable = observed(async () => {
      throw new TypeError("fetch failed");
    });
    await assert.rejects(
      createLoggedMessage("unavailable", () => unavailable, request, {
        maxRetries: 0,
      }),
      { name: "Error" },
    );
  });
  const finished = records.filter(
    (row) => row.event === "anthropic.call.finished",
  );
  assert.deepEqual(
    finished.map((row) => [row.attempts, row.outcome]),
    [
      [3, "failed"],
      [1, "failed"],
    ],
  );
  assert.ok(records.some((row) => row.outcome === "connection_error"));
});

test("SSE events are delivered unchanged and a late error logs partial output", async () => {
  const { records, run } = recorder();
  const previous = process.env.ANTHROPIC_LOG_PAYLOADS;
  process.env.ANTHROPIC_LOG_PAYLOADS = "true";
  const delta = {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "partial" },
  };
  const client = observed(
    async () =>
      new Response(
        `event: content_block_delta\ndata: ${JSON.stringify(delta)}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n`,
        {
          headers: {
            "content-type": "text/event-stream",
            "request-id": "stream-1",
          },
        },
      ),
  );
  try {
    await run({ requestId: "chat" }, async () => {
      const stream = streamLoggedMessage("stream", () => client, {
        ...request,
        stream: true,
      });
      assert.deepEqual((await stream.next()).value, delta);
      await assert.rejects(stream.next());
    });
    const finished = records.find(
      (row) => row.event === "anthropic.call.finished",
    );
    assert.equal(finished.outcome, "failed");
    assert.equal(finished.providerRequestId, "stream-1");
    assert.equal(finished.responsePayload.text, "partial");
  } finally {
    if (previous === undefined) delete process.env.ANTHROPIC_LOG_PAYLOADS;
    else process.env.ANTHROPIC_LOG_PAYLOADS = previous;
  }
});

test("queued API work and background items retain submitting context", async () => {
  const { records, run } = recorder();
  const queue = new KbRequestQueue(1, 4, 5_000);
  const emit = async (label) => {
    await setImmediate();
    logEvent("info", "work", { label });
  };
  await Promise.all([
    run({ requestId: "a" }, () => queue.run(() => emit("a"))),
    run({ requestId: "b" }, () => queue.run(() => emit("b"))),
    run({ jobId: 1, itemId: 11 }, () =>
      runBackgroundClaudeCall(() => emit("item-11")),
    ),
    run({ jobId: 2, itemId: 12 }, () =>
      runBackgroundClaudeCall(() => emit("item-12")),
    ),
  ]);
  const work = records.filter((row) => row.event === "work");
  for (const id of ["a", "b"])
    assert.equal(work.find((row) => row.label === id).requestId, id);
  for (const id of [11, 12])
    assert.equal(work.find((row) => row.label === `item-${id}`).itemId, id);
});
