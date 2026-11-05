import { Router, type IRouter } from "express";
import { z } from "zod/v4";
import { retrieve, synthesizeAnswer, assessAnswerability, NO_MATCH_ANSWER } from "../retrieval/index.js";
import { SUPPORTED_MODELS, DEFAULT_MODEL } from "../retrieval/synthesizer.js";
import {
  createNoMatchQueryResponse,
  createQueryResponse,
} from "../retrieval/answerability-helpers.js";
import { adminAuth } from "../middleware/adminAuth.js";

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

  try {
    const { chunks } = await retrieve(question);

    if (chunks.length === 0) {
      res.json(createNoMatchQueryResponse(0));
      return;
    }

    const supportingChunks = await assessAnswerability(question, chunks, [], model);
    if (!supportingChunks) {
      res.json(createNoMatchQueryResponse(chunks.length));
      return;
    }

    const { answer, sources } = await synthesizeAnswer(question, supportingChunks, [], model);
    if (answer.trim() === NO_MATCH_ANSWER) {
      res.json(createNoMatchQueryResponse(chunks.length));
      return;
    }

    res.json(createQueryResponse(answer, sources, chunks.length));
  } catch (err) {
    req.log.error({ err }, "Query failed");
    res.status(500).json({ error: "Failed to process query" });
  }
});

export default router;
