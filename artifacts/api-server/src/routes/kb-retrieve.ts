import { Router, type IRouter } from "express";
import { z } from "zod/v4";
import {
  retrieve,
  type QuerySource,
  type RetrievalStats,
  type RetrievedChunk,
} from "../retrieval/index.js";
import { adminAuth } from "../middleware/adminAuth.js";
import {
  isKbRateLimitError,
  kbRetryAfterSeconds,
  runKbRequest,
} from "../lib/kb-request-queue.js";

const router: IRouter = Router();

const RetrieveBodySchema = z.object({
  question: z.string().trim().min(1).max(2000),
  topK: z.number().int().min(1).max(20).optional(),
});

export interface RetrievedPassage {
  rank: number;
  id: number;
  documentId: number;
  url: string;
  sectionHeading: string | null;
  content: string;
  score: number;
  bm25Rank?: number;
  vectorRank?: number;
  isGraphExpanded: boolean;
}

export interface KbRetrieveResponse {
  passages: RetrievedPassage[];
  sources: QuerySource[];
  retrievedChunks: number;
  stats: RetrievalStats;
}

function formatPassages(chunks: RetrievedChunk[]): RetrievedPassage[] {
  return chunks.map((chunk, index) => ({
    rank: index + 1,
    id: chunk.id,
    documentId: chunk.documentId,
    url: chunk.url,
    sectionHeading: chunk.sectionHeading,
    content: chunk.content,
    score: Math.round(chunk.finalScore * 1000) / 1000,
    ...(chunk.bm25Rank !== undefined ? { bm25Rank: chunk.bm25Rank } : {}),
    ...(chunk.vectorRank !== undefined ? { vectorRank: chunk.vectorRank } : {}),
    isGraphExpanded: chunk.isGraphExpanded,
  }));
}

router.post("/kb/retrieve", adminAuth, async (req, res) => {
  const parsed = RetrieveBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }

  const { question, topK } = parsed.data;
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once("close", onClose);

  try {
    await runKbRequest(async () => {
      // Retrieval-only: allow local query embeddings for semantic search,
      // but never invoke a generative model (no query expansion, synthesis, or answerability).
      const { chunks, sources, stats } = await retrieve(question, {
        ...(topK !== undefined ? { finalTopN: topK } : {}),
        allowQueryExpansion: false,
      });
      controller.signal.throwIfAborted();

      const body: KbRetrieveResponse = {
        passages: formatPassages(chunks),
        sources,
        retrievedChunks: chunks.length,
        stats,
      };
      res.json(body);
    }, controller.signal);
  } catch (err) {
    if (controller.signal.aborted) return;
    req.log.error({ err }, "Retrieval failed");
    if (isKbRateLimitError(err)) {
      res.setHeader("Retry-After", kbRetryAfterSeconds(err));
      res.status(429).json({ error: "The knowledge base is busy. Please try again shortly." });
    } else {
      res.status(500).json({ error: "Failed to retrieve passages" });
    }
  } finally {
    res.off("close", onClose);
  }
});

export default router;
