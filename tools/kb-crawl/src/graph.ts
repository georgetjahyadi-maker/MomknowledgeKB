import { withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { createHash } from "node:crypto";
import {
  extractGraphChunk,
  validateGraphExtraction,
  type ExtractGraphChunk,
  type GraphChunk,
  type GraphEntity,
  type GraphRelationship,
} from "./graph-extraction.js";

export { extractGraphChunk, getGraphExtractionMetadata } from "./graph-extraction.js";
export type { ExtractGraphChunk, GraphChunk, GraphExtraction } from "./graph-extraction.js";

export interface GraphNode extends GraphEntity {
  id: string;
}

export interface GraphEdge {
  fromNodeId: string;
  toNodeId: string;
  relationship: GraphRelationship["predicate"];
  weight: number;
  source_document: string | null;
  source_documents?: string[];
  inferred?: true;
}

export interface GraphChunkEntity {
  chunkId: string;
  nodeId: string;
}

interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  chunkEntities: GraphChunkEntity[];
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function compareEdges(left: GraphEdge, right: GraphEdge): number {
  return compareStrings(left.fromNodeId, right.fromNodeId)
    || compareStrings(left.toNodeId, right.toNodeId)
    || compareStrings(left.relationship, right.relationship);
}

function edgeKey(edge: GraphEdge): string {
  return JSON.stringify([edge.fromNodeId, edge.toNodeId, edge.relationship]);
}

function entityId(entity: GraphEntity): string {
  return createHash("sha256").update(JSON.stringify([entity.type, entity.name])).digest("hex");
}

function normalizeVectors(vectors: number[][], count: number): number[][] {
  if (vectors.length !== count) throw new Error(`Expected ${count} entity embeddings, received ${vectors.length}`);
  const dimensions = vectors[0]?.length ?? 0;
  return vectors.map((vector, index) => {
    if (dimensions === 0 || vector.length !== dimensions || !vector.every(Number.isFinite)) {
      throw new Error(`Invalid entity embedding at index ${index}`);
    }
    const norm = Math.hypot(...vector);
    if (!Number.isFinite(norm) || norm === 0) throw new Error(`Invalid entity embedding norm at index ${index}`);
    return vector.map((component) => component / norm);
  });
}

function cosineSimilarity(left: number[], right: number[]): number {
  let dotProduct = 0;
  for (let index = 0; index < left.length; index++) dotProduct += left[index] * right[index];
  return Math.min(dotProduct, 1);
}

function similarityEdges(
  nodes: GraphNode[],
  vectors: number[][],
  documentsByNode: ReadonlyMap<string, Set<string>>,
): GraphEdge[] {
  const neighbors = new Map<string, number>();
  const candidates: { from: string; to: string; weight: number }[] = [];
  const groups = new Map<GraphNode["type"], number[]>();
  for (const [index, node] of nodes.entries()) {
    const group = groups.get(node.type) ?? [];
    group.push(index);
    groups.set(node.type, group);
  }
  for (const group of groups.values()) {
    for (let left = 0; left < group.length; left++) {
      const leftIndex = group[left];
      const from = nodes[leftIndex].id;
      const fromDocuments = documentsByNode.get(from)!;
      for (let right = left + 1; right < group.length; right++) {
        const rightIndex = group[right];
        const to = nodes[rightIndex].id;
        const toDocuments = documentsByNode.get(to)!;
        const onlySource = fromDocuments.values().next().value!;
        if (fromDocuments.size === 1 && toDocuments.size === 1 && toDocuments.has(onlySource)) continue;

        const weight = cosineSimilarity(vectors[leftIndex], vectors[rightIndex]);
        if (weight >= 0.88) candidates.push({ from, to, weight });
      }
    }
  }
  candidates.sort((left, right) => right.weight - left.weight
    || compareStrings(left.from, right.from)
    || compareStrings(left.to, right.to));

  const edges: GraphEdge[] = [];
  for (const { from, to, weight } of candidates) {
    const fromCount = neighbors.get(from) ?? 0;
    const toCount = neighbors.get(to) ?? 0;
    if (fromCount >= 5 || toCount >= 5) continue;
    edges.push(
      { fromNodeId: from, toNodeId: to, relationship: "RELATED_TO", weight, source_document: null },
      { fromNodeId: to, toNodeId: from, relationship: "RELATED_TO", weight, source_document: null },
    );
    neighbors.set(from, fromCount + 1);
    neighbors.set(to, toCount + 1);
  }
  return edges;
}

export async function buildGraph(
  chunks: GraphChunk[],
  embedTexts: (texts: string[]) => Promise<number[][]>,
  extract: ExtractGraphChunk = extractGraphChunk,
): Promise<Graph> {
  const orderedChunks = [...chunks].sort((left, right) => compareStrings(left.id, right.id));
  const nodesById = new Map<string, GraphNode>();
  const edgesByKey = new Map<string, GraphEdge>();
  const sourcesByEdge = new Map<string, Set<string>>();
  const chunkEntities: GraphChunkEntity[] = [];
  const documentsByNode = new Map<string, Set<string>>();

  for (const chunk of orderedChunks) {
    let result;
    try {
      result = validateGraphExtraction(await withLogContext({ chunkId: chunk.id, documentId: chunk.documentId }, () => extract(chunk)));
    } catch (cause) {
      throw new Error(`Graph extraction failed for chunk ${chunk.id}`, { cause });
    }
    const chunkNodes = new Map<string, string>();
    for (const entity of result.entities) {
      const id = entityId(entity);
      chunkNodes.set(entity.name, id);
      const previous = nodesById.get(id);
      if (!previous || compareStrings(entity.description, previous.description) < 0) {
        nodesById.set(id, { id, ...entity });
      }
      const documents = documentsByNode.get(id) ?? new Set<string>();
      documents.add(chunk.documentId);
      documentsByNode.set(id, documents);
    }
    for (const nodeId of [...chunkNodes.values()].sort(compareStrings)) {
      chunkEntities.push({ chunkId: chunk.id, nodeId });
    }
    for (const relationship of result.relationships) {
      const edge = {
        fromNodeId: chunkNodes.get(relationship.subject)!,
        toNodeId: chunkNodes.get(relationship.object)!,
        relationship: relationship.predicate,
        weight: 1,
        source_document: chunk.documentId,
      };
      const key = edgeKey(edge);
      edgesByKey.set(key, edge);
      const sources = sourcesByEdge.get(key) ?? new Set<string>();
      sources.add(chunk.documentId);
      sourcesByEdge.set(key, sources);
    }
  }

  const nodes = [...nodesById.values()].sort((left, right) => compareStrings(left.id, right.id));
  for (const [key, sources] of sourcesByEdge) {
    const edge = edgesByKey.get(key)!;
    const orderedSources = [...sources].sort(compareStrings);
    edge.source_document = orderedSources[0];
    if (orderedSources.length > 1) edge.source_documents = orderedSources;
  }
  if (nodes.length > 0) {
    const vectors = normalizeVectors(await embedTexts(nodes.map((node) => `${node.name}: ${node.description}`)), nodes.length);
    for (const edge of similarityEdges(nodes, vectors, documentsByNode)) {
      const key = edgeKey(edge);
      const extracted = edgesByKey.get(key);
      edgesByKey.set(key, extracted ? { ...extracted, weight: edge.weight, inferred: true } : edge);
    }
  }
  return { nodes, edges: [...edgesByKey.values()].sort(compareEdges), chunkEntities };
}
