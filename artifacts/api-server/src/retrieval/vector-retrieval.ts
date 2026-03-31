import { db } from "@workspace/db";
import { sql } from "drizzle-orm";

export interface VectorResult {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
  vectorScore: number;
  rank: number;
}

export async function vectorSearch(queryEmbedding: number[], topK = 20): Promise<VectorResult[]> {
  const queryVectorStr = `[${queryEmbedding.join(",")}]`;

  const rows = await db.execute<{
    id: number;
    document_id: number;
    url: string | null;
    content: string;
    section_heading: string | null;
    vector_score: number;
  }>(
    sql`
      SELECT id, document_id, url, content, section_heading,
        1 - (embedding <=> ${queryVectorStr}::vector) AS vector_score
      FROM kb_chunks
      WHERE embedding IS NOT NULL
      ORDER BY embedding <=> ${queryVectorStr}::vector
      LIMIT ${topK}
    `
  );

  return rows.rows.map((row, idx) => ({
    id: Number(row.id),
    documentId: Number(row.document_id),
    url: row.url ?? "",
    content: row.content,
    sectionHeading: row.section_heading,
    vectorScore: Number(row.vector_score),
    rank: idx + 1,
  }));
}
