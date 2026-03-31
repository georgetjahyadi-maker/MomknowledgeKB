import { db } from "@workspace/db";
import { kbChunksTable, kbChunkEntitiesTable, kbGraphEdgesTable } from "@workspace/db";
import { inArray, notInArray, isNotNull } from "drizzle-orm";

export interface GraphExpandedChunk {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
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
    })
    .from(kbGraphEdgesTable)
    .where(inArray(kbGraphEdgesTable.fromNodeId, seedNodeIds));

  const relatedNodeIds = [
    ...new Set(edges.map((e) => e.toNodeId).filter((id) => !seedNodeIds.includes(id))),
  ];

  if (relatedNodeIds.length === 0) return [];

  const allExclude = [...new Set([...excludeChunkIds, ...seedChunkIds])];

  const expandedLinks = await db
    .select({ chunkId: kbChunkEntitiesTable.chunkId })
    .from(kbChunkEntitiesTable)
    .where(inArray(kbChunkEntitiesTable.nodeId, relatedNodeIds));

  const expandedChunkIds = [...new Set(expandedLinks.map((e) => e.chunkId))].filter(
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
  }));
}
