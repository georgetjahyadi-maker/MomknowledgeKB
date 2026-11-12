import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { synthesizeAnswerStream } from "./synthesizer.ts";
import { AnswerStreamGuard, NO_MATCH_ANSWER } from "./answerability-helpers.ts";

const chunks = [{
  id: 1, url: "https://www.mom.gov.sg/leave", content: "Annual leave starts at 7 days.",
  sectionHeading: "Annual leave", finalScore: 1,
}];

async function runStream(parts) {
  const deltas = [];
  const guard = new AnswerStreamGuard(text => deltas.push(text));
  const adapter = {
    generate: async () => { throw new Error("must stream"); },
    async *stream(input) {
      assert.deepEqual(input.passages, chunks);
      for (const part of parts) yield part;
    },
  };
  for await (const delta of synthesizeAnswerStream(
    "What is annual leave?", chunks, [], "claude-haiku-4-5", adapter,
  )) guard.push(delta);
  return { ...guard.finish(), deltas };
}

test("live chat streams normal KB answer text unchanged, not JSON", async () => {
  const parts = ["Annual leave starts at ", "7 days.\n", 'Text can contain {braces} and "quotes".'];
  const result = await runStream(parts);
  assert.equal(result.answer, parts.join(""));
  assert.equal(result.noMatch, false);
  assert.deepEqual(result.deltas, parts);
});

test("live chat still preserves exact insufficient-evidence response", async () => {
  const result = await runStream([NO_MATCH_ANSWER.slice(0, 20), NO_MATCH_ANSWER.slice(20)]);
  assert.equal(result.answer, NO_MATCH_ANSWER);
  assert.equal(result.noMatch, true);
  assert.deepEqual(result.deltas, [NO_MATCH_ANSWER]);
});

test("an explanation appended to no-match does not leak text or references", async () => {
  const result = await runStream([NO_MATCH_ANSWER, "\n\nRelated but insufficient content [1]."]);
  assert.equal(result.answer, NO_MATCH_ANSWER);
  assert.equal(result.noMatch, true);
  assert.deepEqual(result.deltas, [NO_MATCH_ANSWER]);
});

test("live chat route has no classifier gate and persists the streamed answer", () => {
  const route = readFileSync(new URL("../routes/kb-conversations.ts", import.meta.url), "utf8");
  assert.doesNotMatch(route, /assessAnswerability/);
  assert.match(route, /const supportingChunks = chunks/);
  assert.match(route, /content: fullAnswer/);
  assert.match(route, /JSON\.stringify\(data\)/);
});

test("empty model stream remains an explicit error, not a false no-match", async () => {
  await assert.rejects(runStream([]), /empty answer/);
});
