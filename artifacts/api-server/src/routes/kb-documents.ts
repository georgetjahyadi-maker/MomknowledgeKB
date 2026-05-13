import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphEdgesTable,
} from "@workspace/db";
import { eq, ilike, and, sql, count, desc, or } from "drizzle-orm";
import { adminAuth } from "../middleware/adminAuth.js";

const router: IRouter = Router();

router.get("/kb/documents", adminAuth, async (req, res) => {
  const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10));
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "20"), 10)));
  const offset = (page - 1) * limit;
  const type = req.query.type as string | undefined;
  const q = req.query.q as string | undefined;

  try {
    const conditions = [];

    if (type) {
      conditions.push(eq(kbDocumentsTable.type, type));
    }

    if (q) {
      conditions.push(
        or(
          ilike(kbDocumentsTable.title, `%${q}%`),
          ilike(kbDocumentsTable.url, `%${q}%`)
        )
      );
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [totalResult] = await db
      .select({ total: count() })
      .from(kbDocumentsTable)
      .where(whereClause);

    const total = totalResult?.total ?? 0;

    const docs = await db
      .select({
        id: kbDocumentsTable.id,
        url: kbDocumentsTable.url,
        title: kbDocumentsTable.title,
        type: kbDocumentsTable.type,
        pageCount: kbDocumentsTable.pageCount,
        lastCrawledAt: kbDocumentsTable.lastCrawledAt,
        createdAt: kbDocumentsTable.createdAt,
        chunkCount: sql<number>`(
          SELECT COUNT(*)::int FROM kb_chunks WHERE document_id = ${kbDocumentsTable.id}
        )`,
      })
      .from(kbDocumentsTable)
      .where(whereClause)
      .orderBy(desc(kbDocumentsTable.createdAt))
      .limit(limit)
      .offset(offset);

    res.json({
      data: docs,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err) {
    req.log.error({ err }, "Failed to list KB documents");
    res.status(500).json({ error: "Failed to list documents" });
  }
});

router.delete("/kb/documents/:id", adminAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid document ID" });
    return;
  }

  try {
    const existing = await db
      .select({ id: kbDocumentsTable.id })
      .from(kbDocumentsTable)
      .where(eq(kbDocumentsTable.id, id))
      .limit(1);

    if (existing.length === 0) {
      res.status(404).json({ error: "Document not found" });
      return;
    }

    await db
      .delete(kbGraphEdgesTable)
      .where(eq(kbGraphEdgesTable.sourceDocumentId, id));

    await db.delete(kbDocumentsTable).where(eq(kbDocumentsTable.id, id));

    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to delete KB document");
    res.status(500).json({ error: "Failed to delete document" });
  }
});

export default router;
