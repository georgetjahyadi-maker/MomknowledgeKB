import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
} from "@workspace/db";
import { sql, max } from "drizzle-orm";

const router: IRouter = Router();

router.get("/kb/status", async (req, res) => {
  try {
    const [docResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(kbDocumentsTable);

    const [chunkResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(kbChunksTable);

    const [nodeResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(kbGraphNodesTable);

    const [edgeResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(kbGraphEdgesTable);

    const [lastCrawledResult] = await db
      .select({ lastCrawledAt: max(kbDocumentsTable.lastCrawledAt) })
      .from(kbDocumentsTable);

    res.json({
      documentCount: docResult.count,
      chunkCount: chunkResult.count,
      graphNodeCount: nodeResult.count,
      graphEdgeCount: edgeResult.count,
      lastCrawledAt: lastCrawledResult.lastCrawledAt ?? null,
      status: docResult.count > 0 ? "ready" : "empty",
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get KB status");
    res.status(500).json({ error: "Failed to retrieve knowledge base status" });
  }
});

export default router;
