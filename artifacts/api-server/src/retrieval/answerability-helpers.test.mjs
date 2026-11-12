import assert from "node:assert/strict";
import test from "node:test";
import {
  AnswerStreamGuard,
  AnswerabilityResponseError,
  assessAnswerabilityWithRetry,
  NO_MATCH_ANSWER,
  createNoMatchCompletionEvent,
  createNoMatchQueryResponse,
  createQueryResponse,
  parseAnswerabilityDecision,
} from "./answerability-helpers.ts";

const chunks = [
  { id: 1, url: "https://mom.gov.sg/related", content: "Unrelated material." },
  { id: 2, url: "https://mom.gov.sg/direct", content: "Directly relevant material." },
];

test("empty retrieval produces the exact no-match response and empty references", () => {
  assert.deepEqual(createNoMatchQueryResponse(0), {
    answer: NO_MATCH_ANSWER,
    sources: [],
    retrievedChunks: 0,
    status: "no match",
  });
});

test("insufficient or unrelated passages yield no supporting evidence", () => {
  assert.equal(
    parseAnswerabilityDecision(
      '{"verdict":"no_answerable","supportingPassages":[]}',
      chunks
    ),
    null
  );
});

test("answerable decisions select only the cited evidence passages", () => {
  assert.deepEqual(
    parseAnswerabilityDecision(
      '{"verdict":"answerable","supportingPassages":[2]}',
      chunks
    ),
    [chunks[1]]
  );
});

test("matching query response keeps its existing response shape", () => {
  const sources = [{ url: "https://mom.gov.sg/direct", excerpt: "Relevant." }];
  assert.deepEqual(
    createQueryResponse("The supported answer.", sources, 2),
    { answer: "The supported answer.", sources, retrievedChunks: 2 }
  );
});

test("streaming no-match buffers the exact fallback and clears citation references", () => {
  const deltas = [];
  const guard = new AnswerStreamGuard((text) => deltas.push(text));
  for (const part of ["Sorry, I do not have ", "enough information from the ", "knowledge base."]) {
    guard.push(part);
  }

  const result = guard.finish();
  assert.deepEqual(result, { answer: NO_MATCH_ANSWER, noMatch: true });
  assert.deepEqual(deltas, [NO_MATCH_ANSWER]);
  assert.deepEqual(createNoMatchCompletionEvent(), {
    type: "done",
    answer: NO_MATCH_ANSWER,
    sources: [],
    passages: [],
    status: "no match",
  });
});

test("streaming fallback with surrounding whitespace is normalized", () => {
  const deltas = [];
  const guard = new AnswerStreamGuard((text) => deltas.push(text));
  guard.push(`  ${NO_MATCH_ANSWER}\n`);

  assert.deepEqual(guard.finish(), { answer: NO_MATCH_ANSWER, noMatch: true });
  assert.deepEqual(deltas, [NO_MATCH_ANSWER]);
});

test("matching streamed answers retain their original text", () => {
  const deltas = [];
  const guard = new AnswerStreamGuard((text) => deltas.push(text));
  guard.push("The supported answer");
  guard.push(" is unchanged.");

  const result = guard.finish();
  assert.deepEqual(result, {
    answer: "The supported answer is unchanged.",
    noMatch: false,
  });
  assert.deepEqual(deltas, ["The supported answer", " is unchanged."]);
});

const decisionResponse = (text, stop_reason = "end_turn") => ({
  stop_reason,
  content: [{ type: "text", text }],
});
const supported = '{"verdict":"answerable","supportingPassages":[2]}';
const unsupported = '{"verdict":"no_answerable","supportingPassages":[]}';

test("valid classifier output is accepted without retry", async () => {
  let calls = 0;
  assert.deepEqual(await assessAnswerabilityWithRetry(chunks, async () => {
    calls++;
    return decisionResponse(supported);
  }), [chunks[1]]);
  assert.equal(calls, 1);
});

test("malformed JSON is retried once and supporting evidence is preserved", async () => {
  const attempts = [];
  const retries = [];
  const result = await assessAnswerabilityWithRetry(chunks, async (attempt) => {
    attempts.push(attempt);
    return decisionResponse(attempt === 0 ? '{"verdict":' : supported);
  }, (error) => retries.push(error.message));
  assert.deepEqual(result, [chunks[1]]);
  assert.deepEqual(attempts, [0, 1]);
  assert.equal(retries.length, 1);
});

test("a valid no-match verdict retains the no-match behavior", async () => {
  assert.equal(await assessAnswerabilityWithRetry(chunks, async () =>
    decisionResponse(unsupported)), null);
});

test("empty retrieval never calls the classifier", async () => {
  assert.equal(await assessAnswerabilityWithRetry([], async () => {
    throw new Error("must not call");
  }), null);
});

test("all text blocks are read, not just the first content block", async () => {
  assert.deepEqual(await assessAnswerabilityWithRetry(chunks, async () => ({
    stop_reason: "end_turn",
    content: [
      { type: "thinking" },
      { type: "text", text: '{"verdict":"answerable",' },
      { type: "text", text: '"supportingPassages":[2]}' },
    ],
  })), [chunks[1]]);
});

for (const [label, response] of [
  ["fenced JSON", decisionResponse(`\`\`\`json\n${supported}\n\`\`\``)],
]) {
  test(`${label} is parsed without weakening the schema`, async () => {
    assert.deepEqual(await assessAnswerabilityWithRetry(chunks, async () => response), [chunks[1]]);
  });
}

for (const [label, response] of [
  ["invalid JSON", decisionResponse("not JSON")],
  ["missing text", { stop_reason: "end_turn", content: [{ type: "thinking" }] }],
  ["truncation despite valid-looking JSON", decisionResponse(supported, "max_tokens")],
  ["wrong schema", decisionResponse('{"answerable":true}')],
  ["invalid verdict", decisionResponse('{"verdict":"maybe","supportingPassages":[]}')],
  ["out-of-range reference", decisionResponse('{"verdict":"answerable","supportingPassages":[3]}')],
  ["duplicate references", decisionResponse('{"verdict":"answerable","supportingPassages":[2,2]}')],
  ["non-integer reference", decisionResponse('{"verdict":"answerable","supportingPassages":[1.5]}')],
  ["empty positive evidence", decisionResponse('{"verdict":"answerable","supportingPassages":[]}')],
  ["contradictory negative evidence", decisionResponse('{"verdict":"no_answerable","supportingPassages":[1]}')],
]) {
  test(`${label} fails explicitly after exactly two attempts`, async () => {
    let calls = 0;
    await assert.rejects(assessAnswerabilityWithRetry(chunks, async () => {
      calls++;
      return response;
    }), AnswerabilityResponseError);
    assert.equal(calls, 2);
  });
}

test("provider errors propagate without classifier retries or false no-match", async () => {
  let calls = 0;
  const providerError = new Error("upstream unavailable");
  await assert.rejects(assessAnswerabilityWithRetry(chunks, async () => {
    calls++;
    throw providerError;
  }), (error) => error === providerError);
  assert.equal(calls, 1);
});

test("structured tool input is consumed directly without parsing model text as JSON", async () => {
  assert.deepEqual(await assessAnswerabilityWithRetry(chunks, async () => ({
    stop_reason: "tool_use",
    content: [
      { type: "text", text: "This is not JSON and does not need to be." },
      { type: "tool_use", name: "submit_answerability",
        input: { verdict: "answerable", supportingPassages: [2] } },
    ],
  })), [chunks[1]]);
});

test("structured no-match input retains the evidence check", async () => {
  assert.equal(await assessAnswerabilityWithRetry(chunks, async () => ({
    stop_reason: "tool_use",
    content: [{ type: "tool_use", name: "submit_answerability",
      input: { verdict: "no_answerable", supportingPassages: [] } }],
  })), null);
});

for (const [label, input, name, stop] of [
  ["bad references", { verdict: "answerable", supportingPassages: [99] }, "submit_answerability", "tool_use"],
  ["wrong tool", { verdict: "answerable", supportingPassages: [2] }, "other", "tool_use"],
  ["truncated tool", { verdict: "answerable", supportingPassages: [2] }, "submit_answerability", "max_tokens"],
  ["missing tool", null, null, "tool_use"],
]) {
  test(`structured ${label} is rejected, never treated as evidence`, async () => {
    await assert.rejects(assessAnswerabilityWithRetry(chunks, async () => ({
      stop_reason: stop,
      content: name ? [{ type: "tool_use", name, input }] : [],
    })), AnswerabilityResponseError);
  });
}
