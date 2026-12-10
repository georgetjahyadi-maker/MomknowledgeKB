import { safeError } from "@workspace/integrations-anthropic-ai/log-context";
import { Router, type IRouter } from "express";
import { z } from "zod/v4";
import { retrieve, synthesizeAnswer, NO_MATCH_ANSWER } from "../retrieval/index.js";
import { SUPPORTED_MODELS, DEFAULT_MODEL } from "../retrieval/synthesizer.js";
import {
  createNoMatchQueryResponse,
  createQueryResponse,
} from "../retrieval/answerability-helpers.js";
import { adminAuth } from "../middleware/adminAuth.js";
import {
  isKbRateLimitError,
  kbRetryAfterSeconds,
  runKbRequest,
} from "../lib/kb-request-queue.js";
import {
  KB_QUERY_DEADLINE_MS,
  extractSafeQuotaHeaders,
  runWithAnthropicRetry,
} from "../lib/anthropic-quota.js";

const router: IRouter = Router();

const QueryBodySchema = z.object({
  question: z.string().min(1).max(2000),
  model: z.enum(SUPPORTED_MODELS).optional(),
});

router.post("/kb/query", adminAuth, async (req, res) => {
  const parsed = QueryBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }

  const { question, model = DEFAULT_MODEL } = parsed.data;
  const controller = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) controller.abort();
  };
  res.once("close", onClose);

  try {
    await runKbRequest(async () => {
      const deadlineAt = Date.now() + KB_QUERY_DEADLINE_MS;
      const { chunks } = await retrieve(question);
      controller.signal.throwIfAborted();

      if (chunks.length === 0) {
        res.json(createNoMatchQueryResponse(0));
        return;
      }

      // The answer model assesses evidence without a separate classifier call.
      const { answer, sources } = await runWithAnthropicRetry(
        ({ timeoutMs, signal }) =>
          synthesizeAnswer(question, chunks, [], model, undefined, {
            timeoutMs,
            signal,
          }),
        {
          model,
          operation: "kb.query.synthesize",
          deadlineAt,
          signal: controller.signal,
          log: req.log,
        },
      );
      controller.signal.throwIfAborted();
      if (answer.trim() === NO_MATCH_ANSWER) {
        res.json(createNoMatchQueryResponse(chunks.length));
        return;
      }

      res.json(createQueryResponse(answer, sources, chunks.length));
    }, controller.signal);
  } catch (err) {
    if (controller.signal.aborted) return;
    if (isKbRateLimitError(err)) {
      const retryAfterSeconds = kbRetryAfterSeconds(err);
      const quotaHeaders = extractSafeQuotaHeaders(err.headers);
      req.log.error(
        { status: 429, model, retryAfterSeconds, quotaHeaders },
        "Query failed",
      );
      res.setHeader("Retry-After", retryAfterSeconds);
      res.status(429).json({ error: "The knowledge base is busy. Please try again shortly." });
    } else {
      req.log.error(safeError(err), "Query failed");
      res.status(500).json({ error: "Failed to process query" });
    }
  } finally {
    res.off("close", onClose);
  }
});

export default router;
