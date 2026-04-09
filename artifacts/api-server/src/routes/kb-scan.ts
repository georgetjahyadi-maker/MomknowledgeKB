import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { kbDocumentsTable, kbScanResultsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { scanUrl } from "../ingestion/crawl.js";
import { assertSafeUrl, SsrfError } from "../ingestion/ssrf-guard.js";
import { detectSourceId } from "../ingestion/ingestion-service.js";
import { z } from "zod";

const router: IRouter = Router();

const scanUrlSchema = z.object({
  url: z.string().url(),
  depth: z.number().int().min(0).max(10).optional().default(2),
});

router.post("/kb/scan-url", async (req, res) => {
  const parsed = scanUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.flatten() });
    return;
  }

  try {
    await assertSafeUrl(parsed.data.url);
  } catch (err) {
    if (err instanceof SsrfError) {
      res.status(400).json({ error: err.message });
      return;
    }
    throw err;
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
    const allDocs = await db
      .select({ url: kbDocumentsTable.url })
      .from(kbDocumentsTable);

    const ingestedUrls = new Set(allDocs.map((d) => d.url));

    const resources = await scanUrl(
      parsed.data.url,
      parsed.data.depth,
      ingestedUrls,
      (resource) => {
        sendEvent({ type: "found", resource });
      }
    );

    sendEvent({ type: "complete", resources });

    // Persist scan results in the background (don't block the response)
    persistScanResults(parsed.data.url, resources).catch((err) => {
      console.warn("[WARN] Failed to persist scan results:", err instanceof Error ? err.message : String(err));
    });
  } catch (err) {
    req.log.error({ err }, "Failed to scan URL");
    sendEvent({ type: "error", message: "Failed to scan URL" });
  } finally {
    res.end();
  }
});

async function persistScanResults(
  scannedUrl: string,
  resources: Array<{ url: string; type: string; title?: string; contentLength?: number }>
): Promise<void> {
  const sourceId = await detectSourceId(scannedUrl);

  // Replace previous scan results for this root URL
  await db.delete(kbScanResultsTable).where(eq(kbScanResultsTable.scannedUrl, scannedUrl));

  if (resources.length === 0) return;

  const now = new Date();
  await db.insert(kbScanResultsTable).values(
    resources.map((r) => ({
      scannedUrl,
      url: r.url,
      title: r.title ?? null,
      resourceType: r.type,
      contentLength: r.contentLength ?? null,
      sourceId: sourceId ?? null,
      scannedAt: now,
    }))
  );
}

export default router;
