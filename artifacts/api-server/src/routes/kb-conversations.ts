import { Router, type IRouter } from "express";
import { z } from "zod/v4";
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
} from "../retrieval/index.js";
import { SUPPORTED_MODELS, DEFAULT_MODEL, type SupportedModel } from "../retrieval/synthesizer.js";
import { rateLimiter } from "../middleware/rateLimiter.js";

const router: IRouter = Router();

const MessageBodySchema = z.object({
  message: z.string().min(1).max(4000),
  model: z.enum(SUPPORTED_MODELS).optional(),
});

router.post(
  "/kb/conversations",
  rateLimiter(10, 60_000),
  async (req, res) => {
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
  }
);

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
  rateLimiter(30, 60_000),
  async (req, res) => {
    const { id } = req.params;

    const parsed = MessageBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
      return;
    }

    const conversation = await db
      .select({ id: kbConversationsTable.id })
      .from(kbConversationsTable)
      .where(eq(kbConversationsTable.id, id))
      .limit(1);

    if (conversation.length === 0) {
      res.status(404).json({ error: "Conversation not found" });
      return;
    }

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
      .limit(13);

    const history: ConversationTurn[] = recentMessages
      .reverse()
      .slice(0, -1)
      .map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const sendEvent = (data: Record<string, unknown>) => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const { chunks, stats } = await retrieve(message);

      if (chunks.length === 0) {
        const noContextAnswer =
          "I don't have sufficient information in the knowledge base to answer this question. The knowledge base may not have been ingested yet, or this topic may not be covered.";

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
          type: "done",
          answer: noContextAnswer,
          sources: [],
          passages: [],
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

      sendEvent({ type: "retrieval_done", stats });

      let fullAnswer = "";
      const llmStart = performance.now();

      for await (const delta of synthesizeAnswerStream(message, chunks, history, model as SupportedModel)) {
        fullAnswer += delta;
        sendEvent({ type: "delta", text: delta });
      }

      const llmMs = Math.round(performance.now() - llmStart);
      const sources = extractSources(chunks);
      const passages = extractPassages(chunks);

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
        perfStats: {
          retrieval: stats,
          llmMs,
          totalMs: stats.timings.totalRetrievalMs + llmMs,
          model,
        },
      });
      res.end();
    } catch (err) {
      req.log.error({ err }, "Conversation message failed");
      sendEvent({ type: "error", message: "Failed to generate response" });
      res.end();
    }
  }
);

export default router;
