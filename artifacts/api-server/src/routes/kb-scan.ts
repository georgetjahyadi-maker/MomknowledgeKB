import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { kbDocumentsTable } from "@workspace/db";
import { scanUrl } from "../ingestion/crawl.js";
import { assertSafeUrl, SsrfError } from "../ingestion/ssrf-guard.js";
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
  } catch (err) {
    req.log.error({ err }, "Failed to scan URL");
    sendEvent({ type: "error", message: "Failed to scan URL" });
  } finally {
    res.end();
  }
});

export default router;
