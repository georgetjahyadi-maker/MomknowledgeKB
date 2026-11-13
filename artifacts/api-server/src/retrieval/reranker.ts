import type { RetrievedChunk } from "./types.js";
import type { KeywordResult } from "./keyword-retrieval.js";
import type { VectorResult } from "./vector-retrieval.js";
import type { GraphExpandedChunk } from "./graph-expansion.js";
import { nearDuplicate, relevance } from "./relevance.js";

const RRF_K = 60;

function rrfScore(rank: number): number {
  return 1 / (RRF_K + rank);
}

export function rerank(
  keywordResults: KeywordResult[],
  vectorResults: VectorResult[],
  graphResults: GraphExpandedChunk[],
  topN = 10,
  query = "",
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

  for (const r of graphResults) {
    const graphBonus = rrfScore(1) * Math.min(0.25, Math.max(0, r.graphWeight));
    const existing = scoreMap.get(r.id);
    if (existing) {
      existing.graphBonus = graphBonus;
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
        graphBonus,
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
      finalScore: entry.rrfKeyword + entry.rrfVector + entry.graphBonus +
        rrfScore(1) * relevance(query, entry),
    }))
    .sort((a, b) => b.finalScore - a.finalScore || a.id - b.id);

  const selected: RetrievedChunk[] = [];
  for (const chunk of ranked) {
    if (selected.length >= topN) break;
    if (!selected.some(other => nearDuplicate(other.content, chunk.content))) {
      selected.push(chunk);
    }
  }
  return selected;
}
