import { logEvent } from "@workspace/integrations-anthropic-ai/log-context";
import { embedQuery } from "./query-embedder.js";
import { keywordSearch, type KeywordResult } from "./keyword-retrieval.js";
import { vectorSearch } from "./vector-retrieval.js";
import { graphExpand } from "./graph-expansion.js";
import { rerank } from "./reranker.js";
import { preprocessQuery } from "./query-preprocessor.js";
import { RetrievedChunk, QuerySource, RetrievalResult, RetrievalStats } from "./types.js";

export { synthesizeAnswer, synthesizeAnswerStream, extractSources, extractPassages } from "./synthesizer.js";
export type { Passage } from "./synthesizer.js";
export type { ConversationTurn } from "./synthesizer.js";
export { assessAnswerability } from "./answerability.js";
export { NO_MATCH_ANSWER } from "./answerability-helpers.js";
export type { RetrievedChunk, QuerySource, RetrievalResult, RetrievalStats };

function mergeKeywordResults(resultSets: KeywordResult[][]): KeywordResult[] {
  const best = new Map<number, KeywordResult>();
  for (const results of resultSets) {
    for (const r of results) {
      const existing = best.get(r.id);
      if (!existing || r.bm25Score > existing.bm25Score) {
        best.set(r.id, r);
      }
    }
  }
  // Reassign rank after merge so the reranker's RRF scoring is correct
  return [...best.values()]
    .sort((a, b) => b.bm25Score - a.bm25Score)
    .map((r, idx) => ({ ...r, rank: idx + 1 }));
}

export interface RetrieveOptions {
  keywordTopK?: number;
  vectorTopK?: number;
  graphMaxResults?: number;
  finalTopN?: number;
  allowQueryExpansion?: boolean;
}

export async function retrieve(
  query: string,
  options: RetrieveOptions = {}
): Promise<RetrievalResult> {
  const {
    keywordTopK = 20,
    vectorTopK = 20,
    graphMaxResults = 10,
    finalTopN = 6,
    allowQueryExpansion = true,
  } = options;

  const totalStart = performance.now();

  // Phase 0: embed + keyword in parallel — always fast (~300ms)
  const phase0Start = performance.now();
  const [queryEmbedding, originalKeywordResults] = await Promise.all([
    embedQuery(query),
    keywordSearch(query, keywordTopK),
  ]);
  const embedAndKeywordMs = Math.round(performance.now() - phase0Start);

  // Phase 1: vector search
  const vectorStart = performance.now();
  const vectorResults = await vectorSearch(queryEmbedding, vectorTopK);
  const vectorMs = Math.round(performance.now() - vectorStart);

  // Phase 1.5: Conditional query expansion.
  // Only triggered when BM25 returns nothing — this is a clear sign of a
  // vocabulary gap between the user's conversational language and the KB's
  // regulatory terminology. Haiku translates the scenario into 3 MOM-specific
  // search strings and re-runs BM25 for each. The extra latency only occurs
  // in the failure path where the user would otherwise get "insufficient info".
  let keywordResults = originalKeywordResults;
  let preprocessMs: number | undefined;
  let expandedQueryCount = 0;

  if (allowQueryExpansion && originalKeywordResults.length === 0) {
    const preprocessStart = performance.now();
    const preprocessResult = await preprocessQuery(query, 5000);
    preprocessMs = Math.round(performance.now() - preprocessStart);

    if (preprocessResult && preprocessResult.queries.length > 0) {
      expandedQueryCount = preprocessResult.queries.length;
      const expandedKwResults = await Promise.all(
        preprocessResult.queries.map((q) => keywordSearch(q, Math.ceil(keywordTopK / 2)))
      );
      keywordResults = mergeKeywordResults(expandedKwResults);
    }
  }

  // Phase 2: graph expansion + rerank
  const seedChunkIds = [
    ...new Set([
      ...keywordResults.slice(0, 8).map((r) => r.id),
      ...vectorResults.slice(0, 8).map((r) => r.id),
    ]),
  ];

  const allFoundIds = [
    ...keywordResults.map((r) => r.id),
    ...vectorResults.map((r) => r.id),
  ];

  const graphStart = performance.now();
  const { chunks: graphResults, trace: graphTrace } = await graphExpand(seedChunkIds, allFoundIds, graphMaxResults);
  const graphMs = Math.round(performance.now() - graphStart);

  const rerankStart = performance.now();
  const chunks = rerank(keywordResults, vectorResults, graphResults, finalTopN, query);
  const rerankMs = Math.round(performance.now() - rerankStart);

  const totalRetrievalMs = Math.round(performance.now() - totalStart);

  const sourceLimit = Math.max(1, finalTopN);
  const seen = new Set<string>();
  const sources: QuerySource[] = chunks
    .filter((c) => {
      if (seen.has(c.url)) return false;
      seen.add(c.url);
      return true;
    })
    .slice(0, sourceLimit)
    .map((c) => ({
      url: c.url,
      excerpt: c.content.substring(0, 200).replace(/\s+/g, " ").trim() + "…",
      score: Math.round(c.finalScore * 1000) / 1000,
      sectionHeading: c.sectionHeading,
    }));

  const stats: RetrievalStats = {
    timings: {
      ...(preprocessMs !== undefined ? { preprocessMs } : {}),
      embedAndKeywordMs,
      vectorMs,
      graphMs,
      rerankMs,
      totalRetrievalMs,
    },
    counts: {
      keyword: keywordResults.length,
      vector: vectorResults.length,
      graph: graphResults.length,
      final: chunks.length,
      ...(expandedQueryCount > 0 ? { expandedQueryCount } : {}),
    },
    topScore: chunks.length > 0 ? Math.round(chunks[0].finalScore * 1000) / 1000 : 0,
    graphTrace,
  };

  logEvent("info", "kb.retrieval.finished", { timings: stats.timings, counts: stats.counts });
  return { chunks, sources, stats };
}
