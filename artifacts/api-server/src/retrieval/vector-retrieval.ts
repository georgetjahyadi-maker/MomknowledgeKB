import { db } from "@workspace/db";
import { kbChunksTable } from "@workspace/db";
import { isNotNull } from "drizzle-orm";

export interface VectorResult {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
  vectorScore: number;
  rank: number;
}

function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

export async function vectorSearch(queryEmbedding: number[], topK = 20): Promise<VectorResult[]> {
  const chunks = await db
    .select({
      id: kbChunksTable.id,
      documentId: kbChunksTable.documentId,
      url: kbChunksTable.url,
      content: kbChunksTable.content,
      sectionHeading: kbChunksTable.sectionHeading,
      embedding: kbChunksTable.embedding,
    })
    .from(kbChunksTable)
    .where(isNotNull(kbChunksTable.embedding));

  const scored = chunks
    .map((c) => ({
      id: c.id,
      documentId: c.documentId,
      url: c.url ?? "",
      content: c.content,
      sectionHeading: c.sectionHeading,
      vectorScore: cosineSimilarity(queryEmbedding, c.embedding as number[]),
    }))
    .sort((a, b) => b.vectorScore - a.vectorScore)
    .slice(0, topK);

  return scored.map((c, idx) => ({ ...c, rank: idx + 1 }));
}
