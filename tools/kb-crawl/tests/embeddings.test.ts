import assert from "node:assert/strict";
import { test } from "node:test";
import { createEmbedTexts, embeddingMetadata } from "../src/embeddings.js";

const { dimensions } = embeddingMetadata;

test("embeds texts one at a time in input order using one model", async () => {
  let loads = 0;
  const calls: string[] = [];
  const embed = createEmbedTexts(async () => {
    loads++;
    return async (text) => {
      calls.push(text);
      return {
        data: new Float32Array(dimensions).fill(text.length),
        dims: [1, dimensions],
      };
    };
  });

  assert.deepEqual(await embed([]), []);
  assert.equal(loads, 0);
  const vectors = await embed(["first", "second"]);
  assert.deepEqual(vectors, [Array(dimensions).fill(5), Array(dimensions).fill(6)]);
  assert.deepEqual(await embed(["first"]), [vectors[0]]);
  assert.deepEqual(calls, ["first", "second", "first"]);
  assert.equal(loads, 1);
});

test("rejects invalid embedding shapes and non-finite values", async () => {
  const expected = { data: new Float32Array(dimensions), dims: [1, dimensions] };
  const nonFinite = Float32Array.from(expected.data);
  nonFinite[0] = Infinity;
  for (const output of [
    { ...expected, dims: [2, dimensions] },
    { ...expected, data: new Float32Array(dimensions - 1) },
    { ...expected, data: nonFinite },
  ]) {
    const embed = createEmbedTexts(async () => async () => output);
    await assert.rejects(embed(["text"]), /Expected a finite 384-dimensional embedding/);
  }
});

test("retries initialization after a failed model load", async () => {
  let attempts = 0;
  const embed = createEmbedTexts(async () => {
    if (++attempts === 1) throw new Error("unavailable");
    return async () => ({data:new Float32Array(dimensions).fill(1),dims:[1,dimensions]});
  });
  await assert.rejects(embed(["first"]), /unavailable/);
  assert.equal((await embed(["second"])).length, 1);
  assert.equal(attempts, 2);
});
