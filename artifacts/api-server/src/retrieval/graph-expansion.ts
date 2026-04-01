import { db } from "@workspace/db";
import {
  kbChunksTable,
  kbChunkEntitiesTable,
  kbGraphEdgesTable,
  kbGraphNodesTable,
} from "@workspace/db";
import { inArray } from "drizzle-orm";
import type { GraphTrace } from "./types.js";

export interface GraphExpandedChunk {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
  graphWeight: number;
}

export interface GraphExpandResult {
  chunks: GraphExpandedChunk[];
  trace: GraphTrace;
}

export async function graphExpand(
  seedChunkIds: number[],
  excludeChunkIds: number[],
  maxResults = 10
): Promise<GraphExpandResult> {
  const emptyTrace: GraphTrace = {
    seedNodes: [],
    neighborNodes: [],
    edges: [],
    expandedChunkCount: 0,
  };

  if (seedChunkIds.length === 0) return { chunks: [], trace: emptyTrace };

  const entityLinks = await db
    .select({ nodeId: kbChunkEntitiesTable.nodeId })
    .from(kbChunkEntitiesTable)
    .where(inArray(kbChunkEntitiesTable.chunkId, seedChunkIds));

  if (entityLinks.length === 0) return { chunks: [], trace: emptyTrace };

  const seedNodeIds = [...new Set(entityLinks.map((e) => e.nodeId))];

  const [edges, seedNodeRows] = await Promise.all([
    db
      .select({
        fromNodeId: kbGraphEdgesTable.fromNodeId,
        toNodeId: kbGraphEdgesTable.toNodeId,
        relationship: kbGraphEdgesTable.relationship,
        weight: kbGraphEdgesTable.weight,
      })
      .from(kbGraphEdgesTable)
      .where(inArray(kbGraphEdgesTable.fromNodeId, seedNodeIds)),
    db
      .select({ id: kbGraphNodesTable.id, name: kbGraphNodesTable.name, type: kbGraphNodesTable.type })
      .from(kbGraphNodesTable)
      .where(inArray(kbGraphNodesTable.id, seedNodeIds)),
  ]);

  const relatedNodeIds = [
    ...new Set(edges.map((e) => e.toNodeId).filter((id) => !seedNodeIds.includes(id))),
  ];

  if (relatedNodeIds.length === 0) {
    return {
      chunks: [],
      trace: {
        seedNodes: seedNodeRows.slice(0, 15),
        neighborNodes: [],
        edges: [],
        expandedChunkCount: 0,
      },
    };
  }

  const edgeWeightByNode = new Map<number, number>();
  for (const edge of edges) {
    const existing = edgeWeightByNode.get(edge.toNodeId) ?? 0;
    edgeWeightByNode.set(edge.toNodeId, Math.max(existing, edge.weight));
  }

  const allExclude = [...new Set([...excludeChunkIds, ...seedChunkIds])];

  const [expandedLinks, neighborNodeRows] = await Promise.all([
    db
      .select({ chunkId: kbChunkEntitiesTable.chunkId, nodeId: kbChunkEntitiesTable.nodeId })
      .from(kbChunkEntitiesTable)
      .where(inArray(kbChunkEntitiesTable.nodeId, relatedNodeIds)),
    db
      .select({ id: kbGraphNodesTable.id, name: kbGraphNodesTable.name, type: kbGraphNodesTable.type })
      .from(kbGraphNodesTable)
      .where(inArray(kbGraphNodesTable.id, relatedNodeIds)),
  ]);

  const chunkWeightMap = new Map<number, number>();
  for (const link of expandedLinks) {
    const w = edgeWeightByNode.get(link.nodeId) ?? 1.0;
    const existing = chunkWeightMap.get(link.chunkId) ?? 0;
    chunkWeightMap.set(link.chunkId, Math.max(existing, w));
  }

  const expandedChunkIds = [...chunkWeightMap.keys()].filter(
    (id) => !allExclude.includes(id)
  );

  if (expandedChunkIds.length === 0) {
    return {
      chunks: [],
      trace: {
        seedNodes: seedNodeRows.slice(0, 15),
        neighborNodes: neighborNodeRows.slice(0, 15),
        edges: buildEdgeTrace(edges, seedNodeRows, neighborNodeRows, 20),
        expandedChunkCount: 0,
      },
    };
  }

  const chunks = await db
    .select({
      id: kbChunksTable.id,
      documentId: kbChunksTable.documentId,
      url: kbChunksTable.url,
      content: kbChunksTable.content,
      sectionHeading: kbChunksTable.sectionHeading,
    })
    .from(kbChunksTable)
    .where(inArray(kbChunksTable.id, expandedChunkIds.slice(0, maxResults * 3)));

  const finalChunks = chunks.slice(0, maxResults).map((c) => ({
    id: c.id,
    documentId: c.documentId,
    url: c.url ?? "",
    content: c.content,
    sectionHeading: c.sectionHeading,
    graphWeight: chunkWeightMap.get(c.id) ?? 1.0,
  }));

  return {
    chunks: finalChunks,
    trace: {
      seedNodes: seedNodeRows.slice(0, 15),
      neighborNodes: neighborNodeRows.slice(0, 15),
      edges: buildEdgeTrace(edges, seedNodeRows, neighborNodeRows, 20),
      expandedChunkCount: finalChunks.length,
    },
  };
}

function buildEdgeTrace(
  edges: Array<{ fromNodeId: number; toNodeId: number; relationship: string; weight: number }>,
  seedNodes: Array<{ id: number; name: string }>,
  neighborNodes: Array<{ id: number; name: string }>,
  limit: number
) {
  const seedNameById = new Map(seedNodes.map((n) => [n.id, n.name]));
  const neighborNameById = new Map(neighborNodes.map((n) => [n.id, n.name]));

  const result: Array<{ from: string; relationship: string; to: string; weight: number }> = [];
  for (const e of edges) {
    if (result.length >= limit) break;
    const fromName = seedNameById.get(e.fromNodeId);
    const toName = neighborNameById.get(e.toNodeId);
    if (fromName && toName) {
      result.push({ from: fromName, relationship: e.relationship, to: toName, weight: e.weight });
    }
  }
  return result;
}
