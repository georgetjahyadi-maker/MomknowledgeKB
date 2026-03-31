import { db } from "@workspace/db";
import { kbChunksTable } from "@workspace/db";
import { sql, isNotNull } from "drizzle-orm";

export interface KeywordResult {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
  bm25Score: number;
  rank: number;
}

export async function keywordSearch(query: string, topK = 20): Promise<KeywordResult[]> {
  if (!query.trim()) return [];

  const sanitized = query.replace(/[^a-zA-Z0-9 '-]/g, " ").trim();
  if (!sanitized) return [];

  const rows = await db
    .select({
      id: kbChunksTable.id,
      documentId: kbChunksTable.documentId,
      url: kbChunksTable.url,
      content: kbChunksTable.content,
      sectionHeading: kbChunksTable.sectionHeading,
      score: sql<number>`ts_rank(${kbChunksTable.searchVector}, plainto_tsquery('english', ${sanitized}))`.as("score"),
    })
    .from(kbChunksTable)
    .where(
      sql`${kbChunksTable.searchVector} @@ plainto_tsquery('english', ${sanitized})
          AND ${kbChunksTable.searchVector} IS NOT NULL`
    )
    .orderBy(sql`score DESC`)
    .limit(topK);

  return rows.map((r, idx) => ({
    id: r.id,
    documentId: r.documentId,
    url: r.url ?? "",
    content: r.content,
    sectionHeading: r.sectionHeading,
    bm25Score: r.score,
    rank: idx + 1,
  }));
}
