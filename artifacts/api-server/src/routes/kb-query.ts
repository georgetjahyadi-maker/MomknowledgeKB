import { Router, type IRouter } from "express";
import { z } from "zod/v4";
import { retrieve, synthesizeAnswer } from "../retrieval/index.js";
import { SUPPORTED_MODELS, DEFAULT_MODEL } from "../retrieval/synthesizer.js";

const router: IRouter = Router();

const QueryBodySchema = z.object({
  question: z.string().min(1).max(2000),
  model: z.enum(SUPPORTED_MODELS).optional(),
});

function validateApiKey(
  req: Parameters<Parameters<typeof router.post>[1]>[0],
  res: Parameters<Parameters<typeof router.post>[1]>[1]
): boolean {
  const expectedKey = process.env["KB_QUERY_API_KEY"];
  if (!expectedKey) {
    res.status(500).json({ error: "API key not configured on server" });
    return false;
  }

  const authHeader = req.headers["authorization"];
  const headerKey = req.headers["x-api-key"] as string | undefined;

  let providedKey: string | undefined;
  if (authHeader && authHeader.startsWith("Bearer ")) {
    providedKey = authHeader.slice(7);
  } else if (headerKey) {
    providedKey = headerKey;
  }

  if (!providedKey || providedKey !== expectedKey) {
    res.status(401).json({ error: "Unauthorized: valid API key required" });
    return false;
  }

  return true;
}

router.post("/kb/query", async (req, res) => {
  if (!validateApiKey(req, res)) return;

  const parsed = QueryBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }

  const { question, model = DEFAULT_MODEL } = parsed.data;

  try {
    const { chunks } = await retrieve(question);

    if (chunks.length === 0) {
      res.json({
        answer:
          "I don't have sufficient information in the knowledge base to answer this question. The knowledge base may not have been ingested yet, or this topic may not be covered.",
        sources: [],
        retrievedChunks: 0,
      });
      return;
    }

    const { answer, sources } = await synthesizeAnswer(question, chunks, [], model);

    res.json({
      answer,
      sources,
      retrievedChunks: chunks.length,
    });
  } catch (err) {
    req.log.error({ err }, "Query failed");
    res.status(500).json({ error: "Failed to process query" });
  }
});

export default router;
