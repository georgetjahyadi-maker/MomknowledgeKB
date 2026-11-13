import { db } from "@workspace/db";
import { kbChunksTable } from "@workspace/db";
import { sql } from "drizzle-orm";
import { queryTerms } from "./relevance.js";

export interface KeywordResult {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
  bm25Score: number;
  rank: number;
}

// Common English stop words that add no retrieval signal
const STOP_WORDS = new Set([
  "this","that","with","from","have","been","were","they","their","your","will",
  "what","when","where","which","would","could","should","about","there","these",
  "those","than","then","into","onto","upon","after","before","under","over",
  "some","such","more","most","also","like","just","only","very","well","even",
  "here","each","many","both","back","want","need","make","come","know","give",
  "find","tell","show","much","does","going","being","doing","having","given",
  "made","said","let","put","the","and","for","are","but","not","you","all",
  "can","had","was","one","we","he","she","be","at","by","to","if","in","of",
  "a","i","is","it","no","or","an","my","so","do","us","as","up","on","out",
  "me","his","her","its","our","him","who","how","take","get","use","ask",
]);

/**
 * Extract the most informative content words from a natural-language query,
 * capped at `max` terms. Used to build an OR fallback when AND returns nothing.
 */
function extractContentTerms(query: string, max = 7): string[] {
  return query
    .toLowerCase()
    .replace(/[^a-z\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 3 && !STOP_WORDS.has(w))
    .slice(0, max);
}

async function runBm25(
  tsQueryText: string,
  queryFn: "plainto_tsquery" | "websearch_to_tsquery",
  topK: number
): Promise<KeywordResult[]> {
  const queryExpr =
    queryFn === "websearch_to_tsquery"
      ? sql`websearch_to_tsquery('english', ${tsQueryText})`
      : sql`plainto_tsquery('english', ${tsQueryText})`;

  const rows = await db
    .select({
      id: kbChunksTable.id,
      documentId: kbChunksTable.documentId,
      url: kbChunksTable.url,
      content: kbChunksTable.content,
      sectionHeading: kbChunksTable.sectionHeading,
      score: sql<number>`ts_rank(${kbChunksTable.searchVector}, ${queryExpr})`.as("score"),
    })
    .from(kbChunksTable)
    .where(sql`${kbChunksTable.searchVector} @@ ${queryExpr} AND ${kbChunksTable.searchVector} IS NOT NULL`)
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

export async function keywordSearch(query: string, topK = 20): Promise<KeywordResult[]> {
  if (!query.trim()) return [];

  const sanitized = queryTerms(query).join(" ");
  if (!sanitized) return [];

  // Phase 1: strict AND query (plainto_tsquery) — fast, precise
  const andResults = await runBm25(sanitized, "plainto_tsquery", topK);
  if (andResults.length > 0) return andResults;

  // Phase 2: OR fallback — when the full AND finds nothing, broaden to any
  // matching content term. This rescues long conversational queries where no
  // single chunk contains every word (e.g. "my wife is expecting our first child
  // what leave can I as a father take") but chunks DO contain "father", "leave",
  // "eligibility" etc.
  const contentTerms = extractContentTerms(sanitized);
  if (contentTerms.length === 0) return [];

  const orQuery = contentTerms.join(" OR ");
  return runBm25(orQuery, "websearch_to_tsquery", topK);
}
