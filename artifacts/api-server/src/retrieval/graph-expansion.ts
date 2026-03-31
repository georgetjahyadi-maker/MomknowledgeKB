import { db } from "@workspace/db";
import { kbChunksTable, kbChunkEntitiesTable, kbGraphEdgesTable } from "@workspace/db";
import { inArray } from "drizzle-orm";

export interface GraphExpandedChunk {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
  graphWeight: number;
}

export async function graphExpand(
  seedChunkIds: number[],
  excludeChunkIds: number[],
  maxResults = 10
): Promise<GraphExpandedChunk[]> {
  if (seedChunkIds.length === 0) return [];

  const entityLinks = await db
    .select({ nodeId: kbChunkEntitiesTable.nodeId })
    .from(kbChunkEntitiesTable)
    .where(inArray(kbChunkEntitiesTable.chunkId, seedChunkIds));

  if (entityLinks.length === 0) return [];

  const seedNodeIds = [...new Set(entityLinks.map((e) => e.nodeId))];

  const edges = await db
    .select({
      fromNodeId: kbGraphEdgesTable.fromNodeId,
      toNodeId: kbGraphEdgesTable.toNodeId,
      weight: kbGraphEdgesTable.weight,
    })
    .from(kbGraphEdgesTable)
    .where(inArray(kbGraphEdgesTable.fromNodeId, seedNodeIds));

  const relatedNodeIds = [
    ...new Set(edges.map((e) => e.toNodeId).filter((id) => !seedNodeIds.includes(id))),
  ];

  if (relatedNodeIds.length === 0) return [];

  const edgeWeightByNode = new Map<number, number>();
  for (const edge of edges) {
    const existing = edgeWeightByNode.get(edge.toNodeId) ?? 0;
    edgeWeightByNode.set(edge.toNodeId, Math.max(existing, edge.weight));
  }

  const allExclude = [...new Set([...excludeChunkIds, ...seedChunkIds])];

  const expandedLinks = await db
    .select({
      chunkId: kbChunkEntitiesTable.chunkId,
      nodeId: kbChunkEntitiesTable.nodeId,
    })
    .from(kbChunkEntitiesTable)
    .where(inArray(kbChunkEntitiesTable.nodeId, relatedNodeIds));

  const chunkWeightMap = new Map<number, number>();
  for (const link of expandedLinks) {
    const w = edgeWeightByNode.get(link.nodeId) ?? 1.0;
    const existing = chunkWeightMap.get(link.chunkId) ?? 0;
    chunkWeightMap.set(link.chunkId, Math.max(existing, w));
  }

  const expandedChunkIds = [...chunkWeightMap.keys()].filter(
    (id) => !allExclude.includes(id)
  );

  if (expandedChunkIds.length === 0) return [];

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

  return chunks.slice(0, maxResults).map((c) => ({
    id: c.id,
    documentId: c.documentId,
    url: c.url ?? "",
    content: c.content,
    sectionHeading: c.sectionHeading,
    graphWeight: chunkWeightMap.get(c.id) ?? 1.0,
  }));
}
