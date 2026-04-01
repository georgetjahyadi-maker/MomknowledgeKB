import { embedQuery } from "./query-embedder.js";
import { keywordSearch, type KeywordResult } from "./keyword-retrieval.js";
import { vectorSearch } from "./vector-retrieval.js";
import { graphExpand, lookupQueryNodes } from "./graph-expansion.js";
import { rerank } from "./reranker.js";
import { preprocessQuery } from "./query-preprocessor.js";
import { RetrievedChunk, QuerySource, RetrievalResult, RetrievalStats } from "./types.js";

export { synthesizeAnswer, synthesizeAnswerStream, extractSources } from "./synthesizer.js";
export type { ConversationTurn } from "./synthesizer.js";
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
  return [...best.values()]
    .sort((a, b) => b.bm25Score - a.bm25Score)
    .map((r, idx) => ({ ...r, rank: idx + 1 }));
}

export async function retrieve(
  query: string,
  options: {
    keywordTopK?: number;
    vectorTopK?: number;
    graphMaxResults?: number;
    finalTopN?: number;
  } = {}
): Promise<RetrievalResult> {
  const {
    keywordTopK = 20,
    vectorTopK = 20,
    graphMaxResults = 10,
    finalTopN = 10,
  } = options;

  const totalStart = performance.now();

  // Fire preprocessQuery immediately so it runs in parallel with Phase 0+1.
  // It extracts regulatory entities from the query which we use to seed the
  // graph directly, bypassing the BM25 bottleneck.
  const preprocessStartMs = performance.now();
  const preprocessPromise = preprocessQuery(query, 2500);

  // Phase 0: embed + keyword in parallel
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

  // Collect preprocessResult with a fixed 1500ms absolute deadline from retrieve()
  // start. This ensures preprocessQuery (typically 800-1200ms with Haiku) always
  // wins the race when Phase 0+1 is fast, instead of using a relative timer that
  // can fire at the same moment Haiku resolves. The 1500ms cap keeps worst-case
  // retrieval bounded. Falls back to raw n-gram matching if Haiku is too slow.
  // Either way the preprocessPromise remains alive for the BM25 fallback path.
  const absoluteGraceMs = Math.max(0, 1500 - (performance.now() - totalStart));
  const preprocessResultForSeed = await Promise.race([
    preprocessPromise,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), absoluteGraceMs)),
  ]);
  const preprocessMs = Math.round(performance.now() - preprocessStartMs);

  // Phase 1.5: BM25 fallback — only if keyword search returned nothing.
  // Awaits the full preprocessResult (the promise is shared, so if it already
  // resolved above it's instant; otherwise we wait here in the failure path
  // where latency is less critical).
  let keywordResults = originalKeywordResults;
  let expandedQueryCount = 0;

  if (originalKeywordResults.length === 0) {
    const preprocessResult = await preprocessPromise;
    if (preprocessResult && preprocessResult.queries.length > 0) {
      expandedQueryCount = preprocessResult.queries.length;
      const expandedKwResults = await Promise.all(
        preprocessResult.queries.map((q) => keywordSearch(q, Math.ceil(keywordTopK / 2)))
      );
      keywordResults = mergeKeywordResults(expandedKwResults);
    }
  }

  // Phase 2: graph expansion + rerank

  // Chunk-based seeds from top BM25 + vector results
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

  // Query-driven seeds: look up graph nodes matching the query entities directly.
  // This ensures topic-specific nodes (e.g. "paternity leave") are always in the
  // seed set even if BM25/vector surfaced general overview documents as top results.
  // Uses LLM entities if they arrived within the grace window, raw n-grams otherwise.
  const directSeedNodeIds = await lookupQueryNodes(
    query,
    preprocessResultForSeed?.entities ?? []
  );

  const graphStart = performance.now();
  const { chunks: graphResults, trace: graphTrace } = await graphExpand(
    seedChunkIds,
    allFoundIds,
    graphMaxResults,
    directSeedNodeIds
  );
  const graphMs = Math.round(performance.now() - graphStart);

  const rerankStart = performance.now();
  const chunks = rerank(keywordResults, vectorResults, graphResults, finalTopN);
  const rerankMs = Math.round(performance.now() - rerankStart);

  const totalRetrievalMs = Math.round(performance.now() - totalStart);

  const seen = new Set<string>();
  const sources: QuerySource[] = chunks
    .filter((c) => {
      if (seen.has(c.url)) return false;
      seen.add(c.url);
      return true;
    })
    .slice(0, 6)
    .map((c) => ({
      url: c.url,
      excerpt: c.content.substring(0, 200).replace(/\s+/g, " ").trim() + "…",
      score: Math.round(c.finalScore * 1000) / 1000,
      sectionHeading: c.sectionHeading,
    }));

  const querySeededNodeCount = directSeedNodeIds.length;

  const stats: RetrievalStats = {
    timings: {
      preprocessMs,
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
      ...(querySeededNodeCount > 0 ? { querySeededNodeCount } : {}),
    },
    topScore: chunks.length > 0 ? Math.round(chunks[0].finalScore * 1000) / 1000 : 0,
    graphTrace,
  };

  return { chunks, sources, stats };
}
