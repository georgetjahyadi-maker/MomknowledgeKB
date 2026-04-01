import { db } from "@workspace/db";
import {
  kbChunksTable,
  kbChunkEntitiesTable,
  kbGraphEdgesTable,
  kbGraphNodesTable,
} from "@workspace/db";
import { inArray, ilike, or, eq, and, sql } from "drizzle-orm";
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

const EDGE_WEIGHT_MULTIPLIERS: Record<string, number> = {
  RELATED_TO: 1.5,
  REQUIRES: 1.2,
  APPLIES_TO: 1.1,
  INCLUDES: 1.0,
  SUPERSEDES: 1.0,
  EXEMPTS: 1.0,
  LINKED_TO: 0.8,
  // PART_OF is direction-aware — multiplier depends on whether the destination
  // is a hub parent (many children) or a specific parent (few children).
  // See getPartOfMultiplier() for the logic.
};

/**
 * PART_OF direction-aware multiplier.
 *
 * In the KB graph, every PART_OF edge is stored child→parent (fromNode IS PART
 * OF toNode). But "child→parent" hops have different values depending on how
 * broad the destination parent is:
 *
 *   toPartOfInDegree HIGH  → toNode is a hub parent (many things are part of it,
 *     e.g. "employment act" with 57 children) — reaching it adds noise.
 *     Multiplier: 0.5
 *
 *   toPartOfInDegree LOW   → toNode is a specific parent (few children,
 *     e.g. "government-paid paternity leave" with 2-3 children) — a targeted
 *     upward hop that is still useful.
 *     Multiplier: 0.8
 *
 * HUB_THRESHOLD = 5: anything with 5+ nodes as PART_OF children is treated as
 * a hub parent. Validated against the actual KB:
 *   employment act=57, work injury compensation=39, medical benefits=14,
 *   government-paid paternity leave=2 → correct split.
 */
const PART_OF_HUB_THRESHOLD = 5;

function getPartOfMultiplier(toPartOfInDegree: number): number {
  return toPartOfInDegree >= PART_OF_HUB_THRESHOLD ? 0.5 : 0.8;
}

function getEdgeMultiplier(relationship: string): number {
  return EDGE_WEIGHT_MULTIPLIERS[relationship] ?? 1.0;
}

const STOP_WORDS = new Set([
  "what", "are", "the", "is", "in", "of", "and", "or", "for", "to", "a", "an",
  "that", "this", "i", "my", "me", "as", "do", "can", "how", "when", "where",
  "who", "which", "with", "have", "has", "had", "be", "been", "being", "was",
  "were", "will", "would", "could", "should", "may", "might", "shall", "must",
  "need", "want", "if", "at", "by", "from", "on", "up", "out", "about", "into",
  "than", "then", "but", "so", "yet", "not", "no", "nor", "its", "it", "he",
  "she", "we", "you", "they", "their", "our", "your", "his", "her", "all", "any",
  "some", "also", "just", "like", "get", "got", "take", "give", "know", "say",
  "tell", "ask", "use", "see", "try", "put", "let", "go", "come", "make", "new",
  "old", "own", "day", "way", "even", "same", "such", "here", "there", "now",
  "still", "after", "before", "under", "over", "while", "during", "between",
]);

function extractQueryTerms(rawQuery: string, preprocessEntities: string[] = []): string[] {
  const terms: string[] = [];

  // Primary source: LLM-extracted entities are the most accurate.
  // They're multi-word regulatory phrases like "paternity leave", "gross rate of pay".
  for (const entity of preprocessEntities) {
    const cleaned = entity.toLowerCase().replace(/[-–]/g, " ").replace(/[^\w\s]/g, " ").trim();
    if (cleaned.length > 2) terms.push(cleaned);

    // Also add bigrams from long entities (e.g. "government paid paternity leave" → "paternity leave")
    const entityWords = cleaned.split(/\s+/).filter((w) => !STOP_WORDS.has(w) && w.length > 2);
    if (entityWords.length > 2) {
      for (let i = 0; i < entityWords.length - 1; i++) {
        terms.push(`${entityWords[i]} ${entityWords[i + 1]}`);
      }
    }
  }

  // Secondary source: multi-word n-grams from the raw query.
  // We deliberately skip single words here — generic words like "leave" or "work"
  // would match hundreds of nodes and add noise. Multi-word phrases are specific.
  const rawWords = rawQuery
    .toLowerCase()
    .replace(/[^\w\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOP_WORDS.has(w));

  for (let i = 0; i < rawWords.length - 1; i++) {
    terms.push(`${rawWords[i]} ${rawWords[i + 1]}`);
  }

  for (let i = 0; i < rawWords.length - 2; i++) {
    terms.push(`${rawWords[i]} ${rawWords[i + 1]} ${rawWords[i + 2]}`);
  }

  // Allow single words only if they are very long (>8 chars) — highly specific domain terms
  // like "retrenchment", "hospitalisation", "re-employment" that can't appear in bigrams.
  for (const w of rawWords) {
    if (w.length > 8) terms.push(w);
  }

  return [...new Set(terms)].filter((t) => t.trim().length > 3).slice(0, 40);
}

export async function lookupQueryNodes(
  rawQuery: string,
  preprocessEntities: string[] = []
): Promise<number[]> {
  const terms = extractQueryTerms(rawQuery, preprocessEntities);
  if (terms.length === 0) return [];

  const conditions = terms.map((t) => ilike(kbGraphNodesTable.name, `%${t}%`));
  if (conditions.length === 0) return [];

  const whereClause = conditions.length === 1 ? conditions[0] : or(...conditions);

  const rows = await db
    .select({ id: kbGraphNodesTable.id })
    .from(kbGraphNodesTable)
    .where(whereClause)
    .limit(30);

  return [...new Set(rows.map((r) => r.id))];
}

export async function graphExpand(
  seedChunkIds: number[],
  excludeChunkIds: number[],
  maxResults = 10,
  directSeedNodeIds: number[] = []
): Promise<GraphExpandResult> {
  const emptyTrace: GraphTrace = {
    seedNodes: [],
    neighborNodes: [],
    edges: [],
    expandedChunkCount: 0,
  };

  if (seedChunkIds.length === 0 && directSeedNodeIds.length === 0) {
    return { chunks: [], trace: emptyTrace };
  }

  let chunkDerivedNodeIds: number[] = [];
  if (seedChunkIds.length > 0) {
    const entityLinks = await db
      .select({ nodeId: kbChunkEntitiesTable.nodeId })
      .from(kbChunkEntitiesTable)
      .where(inArray(kbChunkEntitiesTable.chunkId, seedChunkIds));
    chunkDerivedNodeIds = entityLinks.map((e) => e.nodeId);
  }

  const allSeedNodeIds = [...new Set([...chunkDerivedNodeIds, ...directSeedNodeIds])];
  if (allSeedNodeIds.length === 0) return { chunks: [], trace: emptyTrace };

  const directSeedNodeIdSet = new Set(directSeedNodeIds);
  const querySeededNodeCount = directSeedNodeIds.filter(
    (id) => !chunkDerivedNodeIds.includes(id)
  ).length;

  const [edges, rawSeedNodeRows] = await Promise.all([
    db
      .select({
        fromNodeId: kbGraphEdgesTable.fromNodeId,
        toNodeId: kbGraphEdgesTable.toNodeId,
        relationship: kbGraphEdgesTable.relationship,
        weight: kbGraphEdgesTable.weight,
      })
      .from(kbGraphEdgesTable)
      .where(inArray(kbGraphEdgesTable.fromNodeId, allSeedNodeIds)),
    db
      .select({
        id: kbGraphNodesTable.id,
        name: kbGraphNodesTable.name,
        type: kbGraphNodesTable.type,
      })
      .from(kbGraphNodesTable)
      .where(inArray(kbGraphNodesTable.id, allSeedNodeIds)),
  ]);

  // Sort seed nodes so query-matched nodes appear first in the trace display.
  // This ensures the most relevant (specific topic) nodes are visible in the top 15
  // even when they have higher IDs than the chunk-derived general hub nodes.
  const seedNodeRows = [
    ...rawSeedNodeRows.filter((n) => directSeedNodeIdSet.has(n.id)),
    ...rawSeedNodeRows.filter((n) => !directSeedNodeIdSet.has(n.id)),
  ];

  const relatedNodeIds = [
    ...new Set(
      edges.map((e) => e.toNodeId).filter((id) => !allSeedNodeIds.includes(id))
    ),
  ];

  if (relatedNodeIds.length === 0) {
    return {
      chunks: [],
      trace: {
        seedNodes: seedNodeRows.slice(0, 15),
        neighborNodes: [],
        edges: [],
        expandedChunkCount: 0,
        querySeededNodeCount,
      },
    };
  }

  // For PART_OF edges, compute the in-degree of each destination node (how many
  // KB nodes are "part of" it). High in-degree = broad hub parent (e.g. "employment
  // act" with 57 children) — traversal to it gets multiplier 0.5 to suppress noise.
  // Low in-degree = specific parent (e.g. "government-paid paternity leave" with 2
  // children) — traversal gets 0.8 as a useful targeted parent hop.
  const partOfTargetIds = [
    ...new Set(
      edges.filter((e) => e.relationship === "PART_OF").map((e) => e.toNodeId)
    ),
  ];

  const partOfInDegree = new Map<number, number>();
  if (partOfTargetIds.length > 0) {
    const inDegreeRows = await db
      .select({
        toNodeId: kbGraphEdgesTable.toNodeId,
        count: sql<number>`count(*)::int`,
      })
      .from(kbGraphEdgesTable)
      .where(
        and(
          eq(kbGraphEdgesTable.relationship, "PART_OF"),
          inArray(kbGraphEdgesTable.toNodeId, partOfTargetIds)
        )
      )
      .groupBy(kbGraphEdgesTable.toNodeId);

    for (const row of inDegreeRows) {
      partOfInDegree.set(row.toNodeId, row.count);
    }
  }

  const edgeWeightByNode = new Map<number, number>();
  for (const edge of edges) {
    const multiplier =
      edge.relationship === "PART_OF"
        ? getPartOfMultiplier(partOfInDegree.get(edge.toNodeId) ?? 0)
        : getEdgeMultiplier(edge.relationship);
    const adjustedWeight = edge.weight * multiplier;
    const existing = edgeWeightByNode.get(edge.toNodeId) ?? 0;
    edgeWeightByNode.set(edge.toNodeId, Math.max(existing, adjustedWeight));
  }

  const sortedRelatedNodeIds = [...relatedNodeIds].sort(
    (a, b) => (edgeWeightByNode.get(b) ?? 0) - (edgeWeightByNode.get(a) ?? 0)
  );
  const topRelatedNodeIds = sortedRelatedNodeIds.slice(0, 50);

  const allExclude = [...new Set([...excludeChunkIds, ...seedChunkIds])];

  const [expandedLinks, neighborNodeRows] = await Promise.all([
    db
      .select({ chunkId: kbChunkEntitiesTable.chunkId, nodeId: kbChunkEntitiesTable.nodeId })
      .from(kbChunkEntitiesTable)
      .where(inArray(kbChunkEntitiesTable.nodeId, topRelatedNodeIds)),
    db
      .select({
        id: kbGraphNodesTable.id,
        name: kbGraphNodesTable.name,
        type: kbGraphNodesTable.type,
      })
      .from(kbGraphNodesTable)
      .where(inArray(kbGraphNodesTable.id, topRelatedNodeIds)),
  ]);

  const chunkWeightMap = new Map<number, number>();
  for (const link of expandedLinks) {
    const w = edgeWeightByNode.get(link.nodeId) ?? 1.0;
    const existing = chunkWeightMap.get(link.chunkId) ?? 0;
    chunkWeightMap.set(link.chunkId, Math.max(existing, w));
  }

  const expandedChunkIds = [...chunkWeightMap.entries()]
    .filter(([id]) => !allExclude.includes(id))
    .sort(([, wa], [, wb]) => wb - wa)
    .map(([id]) => id);

  const sortedEdges = [...edges].sort((a, b) => {
    const wa =
      a.weight *
      (a.relationship === "PART_OF"
        ? getPartOfMultiplier(partOfInDegree.get(a.toNodeId) ?? 0)
        : getEdgeMultiplier(a.relationship));
    const wb =
      b.weight *
      (b.relationship === "PART_OF"
        ? getPartOfMultiplier(partOfInDegree.get(b.toNodeId) ?? 0)
        : getEdgeMultiplier(b.relationship));
    return wb - wa;
  });

  if (expandedChunkIds.length === 0) {
    return {
      chunks: [],
      trace: {
        seedNodes: seedNodeRows.slice(0, 15),
        neighborNodes: neighborNodeRows.slice(0, 15),
        edges: buildEdgeTrace(sortedEdges, seedNodeRows, neighborNodeRows, 20),
        expandedChunkCount: 0,
        querySeededNodeCount,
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

  const chunkById = new Map(chunks.map((c) => [c.id, c]));
  const finalChunks = expandedChunkIds
    .slice(0, maxResults)
    .map((id) => chunkById.get(id))
    .filter((c): c is NonNullable<typeof c> => c !== undefined)
    .map((c) => ({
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
      edges: buildEdgeTrace(sortedEdges, seedNodeRows, neighborNodeRows, 20),
      expandedChunkCount: finalChunks.length,
      querySeededNodeCount,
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
