import assert from "node:assert/strict";
import { test } from "node:test";
import { buildGraph, type GraphChunk, type GraphExtraction } from "../src/graph.js";

test("graph canonicalizes entities and records directed edges for each source document", async () => {
  const chunks = [
    { id: "b", documentId: "doc-1", text: "" },
    { id: "a", documentId: "doc-1", text: "" },
    { id: "c", documentId: "doc-2", text: "" },
  ];
  const extract = async (chunk: GraphChunk, flip = false): Promise<GraphExtraction> => {
    const entities: GraphExtraction["entities"] = [
      {
        name: chunk.id === "a" ? "ANNUAL   LEAVE " : "annual leave",
        type: "Topic",
        description: chunk.id === "a" ? "Paid time off." : "Leave from work.",
      },
      { name: "Employment Act", type: "Policy", description: "A law." },
    ];
    return {
      entities: flip ? entities.reverse() : entities,
      relationships: [{ subject: "EMPLOYMENT ACT", predicate: "APPLIES_TO", object: " annual leave" }],
    };
  };
  const embed = async (texts: string[]) => {
    assert.deepEqual([...texts].sort(), ["annual leave: Leave from work.", "employment act: A law."]);
    return texts.map(() => [1]);
  };
  const graph = await buildGraph(chunks, embed, (chunk) => extract(chunk));
  const replay = await buildGraph([...chunks].reverse(), embed, (chunk) => extract(chunk, true));
  assert.deepEqual(replay, graph);
  const annualLeave = graph.nodes.find(({ name }) => name === "annual leave")!;
  const employmentAct = graph.nodes.find(({ name }) => name === "employment act")!;
  assert.equal(graph.nodes.length, 2);
  assert.equal(graph.chunkEntities.length, 6);
  assert.deepEqual(
    graph.chunkEntities.filter(({ nodeId }) => nodeId === annualLeave.id).map(({ chunkId }) => chunkId),
    ["a", "b", "c"],
  );
  assert.deepEqual(graph.edges, [{
    fromNodeId: employmentAct.id,
    toNodeId: annualLeave.id,
    relationship: "APPLIES_TO",
    weight: 1,
    source_document: "doc-1",
    source_documents: ["doc-1", "doc-2"],
  }]);
});

test("a similarity edge preserves evidence when it overlaps an extracted relationship", async () => {
  const chunks = [
    { id: "one", documentId: "doc-1", text: "" },
    { id: "two", documentId: "doc-2", text: "" },
  ];
  const graph = await buildGraph(chunks, async (texts) => texts.map((text) => text.startsWith("leave:")
    ? [0.88, Math.sqrt(1 - 0.88 ** 2)] : [1, 0]), async () => ({
    entities: [
      { name: "leave", type: "Topic", description: "Time away from work." },
      { name: "time off", type: "Topic", description: "Authorized absence." },
    ],
    relationships: [{ subject: "leave", predicate: "RELATED_TO", object: "time off" }],
  }));
  assert.equal(graph.edges.length, 2);
  const leave = graph.nodes.find(({ name }) => name === "leave")!;
  assert.deepEqual(graph.edges.find((edge) => edge.fromNodeId === leave.id), {
    fromNodeId: leave.id,
    toNodeId: graph.nodes.find(({ name }) => name === "time off")!.id,
    relationship: "RELATED_TO",
    weight: 0.88,
    source_document: "doc-1",
    source_documents: ["doc-1", "doc-2"],
    inferred: true,
  });
  assert.equal(graph.edges.find((edge) => edge.toNodeId === leave.id)!.weight, 0.88);
});

test("similarity edges use cross-document same-type pairs and include the cosine threshold", async () => {
  const chunks = [
    { id: "baseline", documentId: "doc-1", text: "" },
    { id: "same document", documentId: "doc-1", text: "" },
    { id: "other type", documentId: "doc-2", text: "" },
    { id: "threshold", documentId: "doc-2", text: "" },
    { id: "below", documentId: "doc-2", text: "" },
  ];
  const graph = await buildGraph(chunks, async (texts) => texts.map((text) => {
    if (text.startsWith("threshold:")) return [0.88, Math.sqrt(1 - 0.88 ** 2)];
    if (text.startsWith("below:")) return [0.879, Math.sqrt(1 - 0.879 ** 2)];
    return [2, 0];
  }), async (chunk) => ({
    entities: [{ name: chunk.id, type: chunk.id === "other type" ? "Policy" : "Topic", description: "Test." }],
    relationships: [],
  }));
  const names = new Map(graph.nodes.map(({ id, name }) => [id, name]));
  assert.equal(graph.edges.length, 4);
  assert.deepEqual(
    graph.edges.map(({ fromNodeId, toNodeId }) => [names.get(fromNodeId), names.get(toNodeId)].join(" → ")).sort(),
    ["baseline → threshold", "same document → threshold", "threshold → baseline", "threshold → same document"],
  );
  assert.ok(graph.edges.every((edge) => edge.relationship === "RELATED_TO"
    && edge.source_document === null && edge.weight === 0.88));
});

test("similarity ties are stable and the degree limit applies to both endpoints", async () => {
  const chunks = Array.from({ length: 8 }, (_, index) => ({ id: `n${index}`, documentId: `d${index}`, text: "" }));
  const extract = async ({ id }: GraphChunk): Promise<GraphExtraction> => ({
    entities: [{ name: id, type: "Topic", description: "A peer." }],
    relationships: [],
  });
  const embed = async (texts: string[]) => texts.map(() => [1, 0]);
  const graph = await buildGraph(chunks, embed, extract);
  assert.deepEqual(graph, await buildGraph([...chunks].reverse(), embed, extract));
  assert.equal(graph.edges.length, 32);
  for (const node of graph.nodes) {
    const outgoing = graph.edges.filter((edge) => edge.fromNodeId === node.id);
    assert.ok(outgoing.length <= 5);
    for (const edge of outgoing) {
      assert.ok(graph.edges.some((reverse) => reverse.fromNodeId === edge.toNodeId
        && reverse.toNodeId === node.id && reverse.weight === edge.weight));
    }
  }
});

test("invalid extraction entity types fail the graph build", async () => {
  const chunks = [{ id: "invalid", documentId: "doc", text: "" }];
  const valid = { entities: [
    { name: "annual leave", type: "Topic", description: "Paid time off." },
    { name: "Employment Act", type: "Policy", description: "A law." },
  ] };
  for (const malformed of [
    { ...valid, entities: [...valid.entities, { name: "worker", type: "Person", description: "One worker." }], relationships: [] },
  ]) {
    await assert.rejects(buildGraph(chunks, async () => assert.fail("invalid graph called embedder"),
      async () => malformed as GraphExtraction), /Graph extraction failed for chunk invalid/);
  }
});
