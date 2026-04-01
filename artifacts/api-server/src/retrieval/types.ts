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

export interface GraphTraceNode {
  id: number;
  name: string;
  type: string;
}

export interface GraphTraceEdge {
  from: string;
  relationship: string;
  to: string;
  weight: number;
}

export interface GraphTrace {
  seedNodes: GraphTraceNode[];
  neighborNodes: GraphTraceNode[];
  edges: GraphTraceEdge[];
  expandedChunkCount: number;
  querySeededNodeCount?: number;
}

export interface RetrievalStats {
  timings: RetrievalTimings;
  counts: {
    keyword: number;
    vector: number;
    graph: number;
    final: number;
    expandedQueryCount?: number;
    querySeededNodeCount?: number;
  };
  topScore: number;
  graphTrace?: GraphTrace;
}

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  sources: QuerySource[];
  stats: RetrievalStats;
}
