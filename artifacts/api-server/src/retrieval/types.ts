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

export interface RetrievalResult {
  chunks: RetrievedChunk[];
  sources: QuerySource[];
}
