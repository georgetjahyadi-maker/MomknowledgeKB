import { embedQuery } from "./query-embedder.js";
import { keywordSearch } from "./keyword-retrieval.js";
import { vectorSearch } from "./vector-retrieval.js";
import { graphExpand } from "./graph-expansion.js";
import { rerank } from "./reranker.js";
import { RetrievedChunk, QuerySource, RetrievalResult, RetrievalStats } from "./types.js";

export { synthesizeAnswer, synthesizeAnswerStream, extractSources } from "./synthesizer.js";
export type { ConversationTurn } from "./synthesizer.js";
export type { RetrievedChunk, QuerySource, RetrievalResult, RetrievalStats };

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

  const phase1Start = performance.now();
  const [queryEmbedding, keywordResults] = await Promise.all([
    embedQuery(query),
    keywordSearch(query, keywordTopK),
  ]);
  const embedAndKeywordMs = Math.round(performance.now() - phase1Start);

  const vectorStart = performance.now();
  const vectorResults = await vectorSearch(queryEmbedding, vectorTopK);
  const vectorMs = Math.round(performance.now() - vectorStart);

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
  const graphResults = await graphExpand(seedChunkIds, allFoundIds, graphMaxResults);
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

  const stats: RetrievalStats = {
    timings: {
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
    },
    topScore: chunks.length > 0 ? Math.round(chunks[0].finalScore * 1000) / 1000 : 0,
  };

  return { chunks, sources, stats };
}
