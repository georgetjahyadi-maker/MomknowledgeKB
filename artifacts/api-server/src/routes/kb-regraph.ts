import { Router, type IRouter } from "express";
import {
  runRegraph,
  tryAcquireIngestionLock,
  releaseIngestionLock,
  assertIngestionLockHealthy,
  withIngestionClient,
} from "../ingestion/ingestion-service.js";
import { acquireLockForRequest } from "../lib/database-errors.js";
import { adminAuth } from "../middleware/adminAuth.js";

const router: IRouter = Router();

router.post("/kb/regraph", adminAuth, async (req, res) => {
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
      () => runRegraph(sendEvent));
  } catch (err: unknown) {
    req.log.error({ err }, "Re-graph failed");
    sendEvent({ type: "failed", message: "Re-graph failed unexpectedly" });
  } finally {
    await releaseIngestionLock(lockClient);
    res.end();
  }
});

export default router;
