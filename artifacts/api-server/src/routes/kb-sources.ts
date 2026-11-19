import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { kbSourceUrlsTable, kbDocumentsTable, kbScanResultsTable } from "@workspace/db";
import { eq, or, and, like, isNull, count, sql, desc, max } from "drizzle-orm";
import {
  runIngestion,
  tryAcquireIngestionLock,
  releaseIngestionLock,
  assertIngestionLockHealthy,
  withIngestionClient,
} from "../ingestion/ingestion-service.js";
import { acquireLockForRequest } from "../lib/database-errors.js";
import { assertSafeUrl, SsrfError } from "../ingestion/ssrf-guard.js";
import { adminAuth } from "../middleware/adminAuth.js";
import { z } from "zod";

const router: IRouter = Router();

const createSourceSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  defaultDepth: z.number().int().min(0).max(10).optional().default(2),
});

const updateSourceSchema = z.object({
  name: z.string().min(1).optional(),
  url: z.string().url().optional(),
  defaultDepth: z.number().int().min(0).max(10).optional(),
});

function sourcePrefixCondition(sourceId: number, sourceUrl: string) {
  const prefix = sourceUrl.endsWith("/") ? sourceUrl : sourceUrl + "/";
  return or(
    eq(kbDocumentsTable.sourceId, sourceId),
    and(
      isNull(kbDocumentsTable.sourceId),
      or(eq(kbDocumentsTable.url, sourceUrl), like(kbDocumentsTable.url, prefix + "%"))
    )
  );
}

router.get("/kb/sources", adminAuth, async (req, res) => {
  try {
    const sources = await db
      .select()
      .from(kbSourceUrlsTable)
      .orderBy(kbSourceUrlsTable.createdAt);
    res.json(sources);
  } catch (err) {
    req.log.error({ err }, "Failed to list KB sources");
    res.status(500).json({ error: "Failed to list sources" });
  }
});

router.get("/kb/sources/:id", adminAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  try {
    const [source] = await db
      .select()
      .from(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .limit(1);

    if (!source) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    const [stats] = await db
      .select({
        total: count(),
        pageCount: sql<number>`COUNT(*) FILTER (WHERE type = 'page')::int`,
        pdfCount: sql<number>`COUNT(*) FILTER (WHERE type = 'pdf')::int`,
        lastIngestedAt: sql<string | null>`MAX(last_crawled_at)`,
      })
      .from(kbDocumentsTable)
      .where(sourcePrefixCondition(source.id, source.url));

    res.json({
      ...source,
      docCount: stats?.total ?? 0,
      pageCount: stats?.pageCount ?? 0,
      pdfCount: stats?.pdfCount ?? 0,
      lastIngestedAt: stats?.lastIngestedAt ?? null,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to get KB source");
    res.status(500).json({ error: "Failed to get source" });
  }
});

router.get("/kb/sources/:id/documents", adminAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  const page = Math.max(1, parseInt(String(req.query.page ?? "1"), 10));
  const limit = Math.min(100, Math.max(1, parseInt(String(req.query.limit ?? "20"), 10)));
  const offset = (page - 1) * limit;

  try {
    const [source] = await db
      .select({ id: kbSourceUrlsTable.id, url: kbSourceUrlsTable.url })
      .from(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .limit(1);

    if (!source) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    const condition = sourcePrefixCondition(source.id, source.url);

    const [totalResult] = await db
      .select({ total: count() })
      .from(kbDocumentsTable)
      .where(condition);

    const total = totalResult?.total ?? 0;

    const docs = await db
      .select({
        id: kbDocumentsTable.id,
        url: kbDocumentsTable.url,
        title: kbDocumentsTable.title,
        type: kbDocumentsTable.type,
        lastCrawledAt: kbDocumentsTable.lastCrawledAt,
        createdAt: kbDocumentsTable.createdAt,
        chunkCount: sql<number>`(
          SELECT COUNT(*)::int FROM kb_chunks WHERE document_id = ${kbDocumentsTable.id}
        )`,
      })
      .from(kbDocumentsTable)
      .where(condition)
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
    req.log.error({ err }, "Failed to list source documents");
    res.status(500).json({ error: "Failed to list source documents" });
  }
});

router.get("/kb/sources/:id/pending", adminAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  try {
    const [source] = await db
      .select({ id: kbSourceUrlsTable.id, url: kbSourceUrlsTable.url })
      .from(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .limit(1);

    if (!source) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    const [latestRow] = await db
      .select({ maxScannedAt: max(kbScanResultsTable.scannedAt) })
      .from(kbScanResultsTable)
      .where(eq(kbScanResultsTable.sourceId, id));

    if (!latestRow?.maxScannedAt) {
      res.json({ scannedAt: null, total: 0, pendingCount: 0, resources: [] });
      return;
    }

    const scanResults = await db
      .select()
      .from(kbScanResultsTable)
      .where(
        and(
          eq(kbScanResultsTable.sourceId, id),
          eq(kbScanResultsTable.scannedAt, latestRow.maxScannedAt)
        )
      );

    const ingestedDocs = await db
      .select({ url: kbDocumentsTable.url })
      .from(kbDocumentsTable);
    const ingestedSet = new Set(ingestedDocs.map((d) => d.url));

    const resources = scanResults.map((r) => ({
      url: r.url,
      type: r.resourceType as "page" | "pdf" | "docx",
      title: r.title ?? undefined,
      contentLength: r.contentLength ?? undefined,
      alreadyIngested: ingestedSet.has(r.url),
    }));

    const pendingCount = resources.filter((r) => !r.alreadyIngested && r.type !== "docx").length;

    res.json({ scannedAt: latestRow.maxScannedAt, total: resources.length, pendingCount, resources });
  } catch (err) {
    req.log.error({ err }, "Failed to get pending scan results");
    res.status(500).json({ error: "Failed to get pending scan results" });
  }
});

router.post("/kb/sources/:id/reingest", adminAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  try {
    const [source] = await db
      .select()
      .from(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .limit(1);

    if (!source) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    const docs = await db
      .select({ url: kbDocumentsTable.url })
      .from(kbDocumentsTable)
      .where(sourcePrefixCondition(source.id, source.url))
      .orderBy(kbDocumentsTable.url);

    if (docs.length === 0) {
      res.status(400).json({ error: "No documents linked to this source" });
      return;
    }

    try {
      await assertSafeUrl(source.url);
    } catch (err) {
      if (err instanceof SsrfError) {
        res.status(400).json({ error: err.message });
        return;
      }
      throw err;
    }

    const urls = docs.map((d) => d.url);

    const lockClient = await acquireLockForRequest(tryAcquireIngestionLock, res, req.log);
    if (!lockClient) {
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const sendEvent = (data: object) => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
      await withIngestionClient(lockClient, () => assertIngestionLockHealthy(lockClient),
        () => runIngestion(urls, sendEvent, source.id));
    } catch (err: unknown) {
      req.log.error({ err }, "Re-ingestion failed");
      sendEvent({ type: "error", message: "Re-ingestion failed unexpectedly" });
    } finally {
      await releaseIngestionLock(lockClient);
      res.end();
    }
  } catch (err) {
    req.log.error({ err }, "Failed to start re-ingestion");
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to start re-ingestion" });
    }
  }
});

router.post("/kb/sources", adminAuth, async (req, res) => {
  const parsed = createSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.flatten() });
    return;
  }

  try {
    const [source] = await db
      .insert(kbSourceUrlsTable)
      .values({
        name: parsed.data.name,
        url: parsed.data.url,
        defaultDepth: parsed.data.defaultDepth,
      })
      .returning();
    res.status(201).json(source);
  } catch (err: unknown) {
    const pgError = err as { code?: string };
    if (pgError.code === "23505") {
      res.status(409).json({ error: "A source with this URL already exists" });
      return;
    }
    req.log.error({ err }, "Failed to create KB source");
    res.status(500).json({ error: "Failed to create source" });
  }
});

router.patch("/kb/sources/:id", adminAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  const parsed = updateSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.flatten() });
    return;
  }

  try {
    const existing = await db
      .select({ id: kbSourceUrlsTable.id })
      .from(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .limit(1);

    if (existing.length === 0) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.url !== undefined) updates.url = parsed.data.url;
    if (parsed.data.defaultDepth !== undefined) updates.defaultDepth = parsed.data.defaultDepth;

    const [updated] = await db
      .update(kbSourceUrlsTable)
      .set(updates)
      .where(eq(kbSourceUrlsTable.id, id))
      .returning();

    res.json(updated);
  } catch (err: unknown) {
    const pgError = err as { code?: string };
    if (pgError.code === "23505") {
      res.status(409).json({ error: "A source with this URL already exists" });
      return;
    }
    req.log.error({ err }, "Failed to update KB source");
    res.status(500).json({ error: "Failed to update source" });
  }
});

router.delete("/kb/sources/:id", adminAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  try {
    const result = await db
      .delete(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .returning({ id: kbSourceUrlsTable.id });

    if (result.length === 0) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to delete KB source");
    res.status(500).json({ error: "Failed to delete source" });
  }
});

export async function seedDefaultSources(): Promise<void> {
  await db
    .insert(kbSourceUrlsTable)
    .values({
      name: "MOM Employment Practices",
      url: "https://www.mom.gov.sg/employment-practices",
      defaultDepth: 2,
    })
    .onConflictDoNothing();
}

export default router;
