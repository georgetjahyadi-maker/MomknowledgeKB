import assert from "node:assert/strict";
import test from "node:test";
import {
  AnswerStreamGuard,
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
