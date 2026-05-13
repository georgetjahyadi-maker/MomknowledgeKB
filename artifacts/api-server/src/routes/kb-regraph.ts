import { Router, type IRouter } from "express";
import {
  runRegraph,
  tryAcquireIngestionLock,
  releaseIngestionLock,
} from "../ingestion/ingestion-service.js";
import { adminAuth } from "../middleware/adminAuth.js";

const router: IRouter = Router();

router.post("/kb/regraph", adminAuth, async (req, res) => {
  const lockClient = await tryAcquireIngestionLock();
  if (!lockClient) {
    res.status(409).json({ error: "An ingestion or re-graph job is already running" });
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
    await runRegraph((event) => {
      sendEvent(event);
    });
  } catch (err: unknown) {
    req.log.error({ err }, "Re-graph failed");
    sendEvent({ type: "failed", message: "Re-graph failed unexpectedly" });
  } finally {
    await releaseIngestionLock(lockClient);
    res.end();
  }
});

export default router;
