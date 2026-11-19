import { Router, type IRouter } from "express";
import { z } from "zod/v4";
import { setTimeout as delay } from "node:timers/promises";
import { db } from "@workspace/db";
import {
  kbConversationsTable,
  kbMessagesTable,
  type MessageSource,
  type MessagePassage,
} from "@workspace/db";
import { eq, asc, desc } from "drizzle-orm";
import {
  retrieve,
  synthesizeAnswerStream,
  extractSources,
  extractPassages,
  type ConversationTurn,
  type Passage,
  type RetrievedChunk,
} from "../retrieval/index.js";
import {
  AnswerStreamGuard,
  createNoMatchCompletionEvent,
  NO_MATCH_ANSWER,
} from "../retrieval/answerability-helpers.js";
import {
  SUPPORTED_MODELS,
  DEFAULT_MODEL,
  type SupportedModel,
} from "../retrieval/synthesizer.js";
import { rateLimiter } from "../middleware/rateLimiter.js";
import {
  isKbRateLimitError,
  kbRetryAfterSeconds,
  runKbRequest,
} from "../lib/kb-request-queue.js";

const router: IRouter = Router();

const MAX_RATE_LIMIT_RETRIES = 4;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const HISTORY_TURN_LIMIT = 3;
const HISTORY_FETCH_LIMIT = HISTORY_TURN_LIMIT * 2 + 1;

function isRateLimitError(
  err: unknown,
): err is { status: number; headers?: Headers | Record<string, string> } {
  return (
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    (err as { status: unknown }).status === 429
  );
}

function getRetryAfterMs(
  err: { headers?: Headers | Record<string, string> },
  attempt: number,
): number {
  const headers = err.headers;
  const retryAfter = headers instanceof Headers
    ? headers.get("retry-after")
    : headers?.["retry-after"];
  if (retryAfter?.trim()) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1_000;
    const retryAt = Date.parse(retryAfter);
    if (Number.isNaN(seconds) && Number.isFinite(retryAt)) {
      return Math.max(0, retryAt - Date.now());
    }
  }
  return Math.min(
    BASE_BACKOFF_MS * 2 ** attempt + Math.random() * 500,
    MAX_BACKOFF_MS,
  );
}

async function streamWithRetry(
  message: string,
  supportingChunks: RetrievedChunk[],
  history: ConversationTurn[],
  model: SupportedModel,
  onDelta: (delta: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_RATE_LIMIT_RETRIES; attempt++) {
    signal?.throwIfAborted();
    let receivedDelta = false;
    try {
      for await (const delta of synthesizeAnswerStream(
        message,
        supportingChunks,
        history,
        model,
      )) {
        // Restarting after any text would corrupt the guard and duplicate output.
        if (delta.length > 0) receivedDelta = true;
        onDelta(delta);
      }
      return;
    } catch (err) {
      if (
        !isRateLimitError(err) ||
        receivedDelta ||
        attempt === MAX_RATE_LIMIT_RETRIES - 1
      ) {
        throw err;
      }
      // Keep the shared request slot while backing off, limiting retry pressure.
      await delay(getRetryAfterMs(err, attempt), undefined, { signal });
    }
  }
}

const MessageBodySchema = z.object({
  message: z.string().min(1).max(4000),
  model: z.enum(SUPPORTED_MODELS).optional(),
});

router.post("/kb/conversations", rateLimiter(100, 60_000), async (req, res) => {
  try {
    const [conversation] = await db
      .insert(kbConversationsTable)
      .values({})
      .returning();

    res.status(201).json({
      id: conversation.id,
      createdAt: conversation.createdAt,
    });
  } catch (err) {
    req.log.error({ err }, "Failed to create conversation");
    res.status(500).json({ error: "Failed to create conversation" });
  }
});

router.get("/kb/conversations/:id/messages", async (req, res) => {
  const { id } = req.params;

  const conversation = await db
    .select({ id: kbConversationsTable.id })
    .from(kbConversationsTable)
    .where(eq(kbConversationsTable.id, id))
    .limit(1);

  if (conversation.length === 0) {
    res.status(404).json({ error: "Conversation not found" });
    return;
  }

  const messages = await db
    .select()
    .from(kbMessagesTable)
    .where(eq(kbMessagesTable.conversationId, id))
    .orderBy(asc(kbMessagesTable.createdAt));

  res.json({ messages });
});

router.post(
  "/kb/conversations/:id/messages",
  rateLimiter(100, 60_000),
  async (req, res) => {
    const rawId = req.params.id;
    const id = Array.isArray(rawId) ? rawId[0] : rawId;

    const parsed = MessageBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res
        .status(400)
        .json({ error: "Invalid request", details: parsed.error.issues });
      return;
    }

    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.once("close", onClose);
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    const sendEvent = (data: Record<string, unknown>) => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      }
    };
    const startStream = () => {
      if (res.headersSent) return;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders();
      heartbeat = setInterval(() => {
        if (!res.destroyed && !res.writableEnded) res.write(": keep-alive\n\n");
      }, 15_000);
      heartbeat.unref();
    };

    try {
      // Cheap existence check before opening a stream or accepting queued work.
      const conversation = await db
        .select({ id: kbConversationsTable.id })
        .from(kbConversationsTable)
        .where(eq(kbConversationsTable.id, id))
        .limit(1);

      controller.signal.throwIfAborted();
      if (conversation.length === 0) {
        res.status(404).json({ error: "Conversation not found" });
        return;
      }

      await runKbRequest(async () => {
        controller.signal.throwIfAborted();
        const { message, model = DEFAULT_MODEL } = parsed.data;

        await db.insert(kbMessagesTable).values({
          conversationId: id,
          role: "user",
          content: message,
        });

        const recentMessages = await db
          .select()
          .from(kbMessagesTable)
          .where(eq(kbMessagesTable.conversationId, id))
          .orderBy(desc(kbMessagesTable.createdAt))
          .limit(HISTORY_FETCH_LIMIT);

        const history: ConversationTurn[] = recentMessages
          .reverse()
          .slice(0, -1)
          .map((m) => ({
            role: m.role as "user" | "assistant",
            content: m.content,
          }));

        startStream();

      const { chunks, stats } = await retrieve(message);
      controller.signal.throwIfAborted();

      if (chunks.length === 0) {
        const noContextAnswer = NO_MATCH_ANSWER;

        await db.insert(kbMessagesTable).values({
          conversationId: id,
          role: "assistant",
          content: noContextAnswer,
          sources: [],
          passages: [],
        });

        await db
          .update(kbConversationsTable)
          .set({ updatedAt: new Date() })
          .where(eq(kbConversationsTable.id, id));

        sendEvent({ type: "delta", text: noContextAnswer });
        sendEvent({
          ...createNoMatchCompletionEvent(),
          perfStats: {
            retrieval: stats,
            llmMs: 0,
            totalMs: stats.timings.totalRetrievalMs,
            model,
          },
        });
        res.end();
        return;
      }

      // Live chat generates plain text directly from retrieved KB passages.
      // The synthesizer enforces grounding/no-match without a JSON classifier gate.
      const supportingChunks = chunks;

      sendEvent({ type: "retrieval_done", stats });

      const llmStart = performance.now();
      const streamGuard = new AnswerStreamGuard((text) =>
        sendEvent({ type: "delta", text }),
      );

      await streamWithRetry(
        message,
        supportingChunks,
        history,
        model as SupportedModel,
        (delta) => {
          controller.signal.throwIfAborted();
          streamGuard.push(delta);
        },
        controller.signal,
      );

      controller.signal.throwIfAborted();
      const guardedAnswer = streamGuard.finish();
      const fullAnswer = guardedAnswer.answer;
      const llmMs = Math.round(performance.now() - llmStart);
      const sources = guardedAnswer.noMatch
        ? []
        : extractSources(supportingChunks);
      const passages = guardedAnswer.noMatch
        ? []
        : extractPassages(supportingChunks);

      await db.insert(kbMessagesTable).values({
        conversationId: id,
        role: "assistant",
        content: fullAnswer,
        sources: sources as MessageSource[],
        passages: passages as MessagePassage[],
      });

      await db
        .update(kbConversationsTable)
        .set({ updatedAt: new Date() })
        .where(eq(kbConversationsTable.id, id));

      sendEvent({
        type: "done",
        answer: fullAnswer,
        sources,
        passages,
        ...(guardedAnswer.noMatch ? { status: "no match" } : {}),
        perfStats: {
          retrieval: stats,
          llmMs,
          totalMs: stats.timings.totalRetrievalMs + llmMs,
          model,
        },
      });
      res.end();
      }, controller.signal, () => {
        startStream();
        sendEvent({ type: "queued", message: "Waiting for an available knowledge-base slot." });
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      req.log.error({ err }, "Conversation message failed");
      const throttled = isKbRateLimitError(err);
      const status = throttled ? 429 : 500;
      const message = throttled
        ? "The knowledge base is busy. Please try again shortly."
        : "Sorry, I could not process you request due to technical error.";
      if (res.headersSent) {
        sendEvent({
          type: "error", message, status,
          ...(throttled ? { retryAfterSeconds: kbRetryAfterSeconds(err) } : {}),
        });
        res.end();
      } else {
        if (throttled) res.setHeader("Retry-After", kbRetryAfterSeconds(err));
        res.status(status).json({ error: message });
      }
    } finally {
      if (heartbeat) clearInterval(heartbeat);
      res.off("close", onClose);
    }
  },
);

export default router;
