export interface RetrievedChunk {
  id: number;
  documentId: number;
  url: string;
  content: string;
  sectionHeading: string | null;
  bm25Rank?: number;
  vectorRank?: number;
  isGraphExpanded: boolean;
  finalScore: number;
}

export interface QuerySource {
  url: string;
  excerpt: string;
  score: number;
  sectionHeading?: string | null;
}

export interface RetrievalTimings {
  preprocessMs?: number;
  embedAndKeywordMs: number;
  vectorMs: number;
  graphMs: number;
  rerankMs: number;
  totalRetrievalMs: number;
}

export interface RetrievalStats {
  timings: RetrievalTimings;
  counts: {
    keyword: number;
    vector: number;
    graph: number;
    final: number;
    expandedQueryCount?: number;
  };
  topScore: number;
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  sources: QuerySource[];
  stats: RetrievalStats;
}
