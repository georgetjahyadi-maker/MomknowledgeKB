import { Router, type IRouter } from "express";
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

const ingestSchema = z.object({
  urls: z.array(z.string().url()).min(1),
  sourceId: z.number().int().positive().optional(),
});

router.post("/kb/ingest", adminAuth, async (req, res) => {
  const parsed = ingestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.flatten() });
    return;
  }

  const { urls, sourceId } = parsed.data;

  for (const url of urls) {
    try {
      await assertSafeUrl(url);
    } catch (err) {
      if (err instanceof SsrfError) {
        res.status(400).json({ error: `Blocked URL: ${err.message}` });
        return;
      }
      throw err;
    }
  }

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
      () => runIngestion(urls, sendEvent, sourceId));
  } catch (err: unknown) {
    req.log.error({ err }, "Ingestion failed");
    sendEvent({ type: "error", message: "Ingestion failed unexpectedly" });
  } finally {
    await releaseIngestionLock(lockClient);
    res.end();
  }
});

export default router;
