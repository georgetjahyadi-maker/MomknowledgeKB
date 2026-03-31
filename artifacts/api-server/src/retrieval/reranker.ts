import { RetrievedChunk } from "./types.js";
import { KeywordResult } from "./keyword-retrieval.js";
import { VectorResult } from "./vector-retrieval.js";
import { GraphExpandedChunk } from "./graph-expansion.js";

const RRF_K = 60;

function rrfScore(rank: number): number {
  return 1 / (RRF_K + rank);
}

export function rerank(
  keywordResults: KeywordResult[],
  vectorResults: VectorResult[],
  graphResults: GraphExpandedChunk[],
  topN = 10
): RetrievedChunk[] {
  const scoreMap = new Map<number, {
    id: number;
    documentId: number;
    url: string;
    content: string;
    sectionHeading: string | null;
    rrfKeyword: number;
    rrfVector: number;
    graphBonus: number;
    bm25Rank?: number;
    vectorRank?: number;
    isGraphExpanded: boolean;
  }>();

  for (const r of keywordResults) {
    scoreMap.set(r.id, {
      id: r.id,
      documentId: r.documentId,
      url: r.url,
      content: r.content,
      sectionHeading: r.sectionHeading,
      rrfKeyword: rrfScore(r.rank),
      rrfVector: 0,
      graphBonus: 0,
      bm25Rank: r.rank,
      isGraphExpanded: false,
    });
  }

  for (const r of vectorResults) {
    const existing = scoreMap.get(r.id);
    if (existing) {
      existing.rrfVector = rrfScore(r.rank);
      existing.vectorRank = r.rank;
    } else {
      scoreMap.set(r.id, {
        id: r.id,
        documentId: r.documentId,
        url: r.url,
        content: r.content,
        sectionHeading: r.sectionHeading,
        rrfKeyword: 0,
        rrfVector: rrfScore(r.rank),
        graphBonus: 0,
        vectorRank: r.rank,
        isGraphExpanded: false,
      });
    }
  }

  const graphRank = 1;
  for (const r of graphResults) {
    const existing = scoreMap.get(r.id);
    if (existing) {
      existing.graphBonus = rrfScore(graphRank);
      existing.isGraphExpanded = true;
    } else {
      scoreMap.set(r.id, {
        id: r.id,
        documentId: r.documentId,
        url: r.url,
        content: r.content,
        sectionHeading: r.sectionHeading,
        rrfKeyword: 0,
        rrfVector: 0,
        graphBonus: rrfScore(graphRank),
        isGraphExpanded: true,
      });
    }
  }

  const ranked = Array.from(scoreMap.values())
    .map((entry) => ({
      id: entry.id,
      documentId: entry.documentId,
      url: entry.url,
      content: entry.content,
      sectionHeading: entry.sectionHeading,
      bm25Rank: entry.bm25Rank,
      vectorRank: entry.vectorRank,
      isGraphExpanded: entry.isGraphExpanded,
      finalScore: entry.rrfKeyword + entry.rrfVector + entry.graphBonus,
    }))
    .sort((a, b) => b.finalScore - a.finalScore)
    .slice(0, topN);

  return ranked;
}
