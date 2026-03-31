import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbIngestionRunsTable,
} from "@workspace/db";
import { sql, max, desc, eq } from "drizzle-orm";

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

    const [lastRun] = await db
      .select({
        completedAt: kbIngestionRunsTable.completedAt,
        status: kbIngestionRunsTable.status,
      })
      .from(kbIngestionRunsTable)
      .where(eq(kbIngestionRunsTable.status, "completed"))
      .orderBy(desc(kbIngestionRunsTable.completedAt))
      .limit(1);

    const [runningRun] = await db
      .select({ id: kbIngestionRunsTable.id })
      .from(kbIngestionRunsTable)
      .where(eq(kbIngestionRunsTable.status, "running"))
      .limit(1);

    let status: string;
    if (runningRun) {
      status = "ingesting";
    } else if (docResult.count > 0) {
      status = "ready";
    } else {
      status = "empty";
    }

    res.json({
      documentCount: docResult.count,
      chunkCount: chunkResult.count,
      graphNodeCount: nodeResult.count,
      graphEdgeCount: edgeResult.count,
      lastIngestedAt: lastRun?.completedAt ?? null,
      status,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get KB status");
    res.status(500).json({ error: "Failed to retrieve knowledge base status" });
  }
});

export default router;
