import { embedQuery } from "./query-embedder.js";
import { keywordSearch } from "./keyword-retrieval.js";
import { vectorSearch } from "./vector-retrieval.js";
import { graphExpand } from "./graph-expansion.js";
import { rerank } from "./reranker.js";
import { RetrievedChunk, QuerySource, RetrievalResult } from "./types.js";

export { synthesizeAnswer, synthesizeAnswerStream, extractSources } from "./synthesizer.js";
export type { ConversationTurn } from "./synthesizer.js";
export type { RetrievedChunk, QuerySource, RetrievalResult };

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

  const [queryEmbedding, keywordResults] = await Promise.all([
    embedQuery(query),
    keywordSearch(query, keywordTopK),
  ]);

  const vectorResults = await vectorSearch(queryEmbedding, vectorTopK);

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

  const graphResults = await graphExpand(seedChunkIds, allFoundIds, graphMaxResults);

  const chunks = rerank(keywordResults, vectorResults, graphResults, finalTopN);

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

  return { chunks, sources };
}
