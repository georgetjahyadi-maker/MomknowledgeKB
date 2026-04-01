import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { kbSourceUrlsTable } from "@workspace/db";
import { eq } from "drizzle-orm";
import { z } from "zod";

const router: IRouter = Router();

const createSourceSchema = z.object({
  name: z.string().min(1),
  url: z.string().url(),
  defaultDepth: z.number().int().min(0).max(10).optional().default(2),
});

const updateSourceSchema = z.object({
  name: z.string().min(1).optional(),
  url: z.string().url().optional(),
  defaultDepth: z.number().int().min(0).max(10).optional(),
});

router.get("/kb/sources", async (req, res) => {
  try {
    const sources = await db
      .select()
      .from(kbSourceUrlsTable)
      .orderBy(kbSourceUrlsTable.createdAt);
    res.json(sources);
  } catch (err) {
    req.log.error({ err }, "Failed to list KB sources");
    res.status(500).json({ error: "Failed to list sources" });
  }
});

router.post("/kb/sources", async (req, res) => {
  const parsed = createSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.flatten() });
    return;
  }

  try {
    const [source] = await db
      .insert(kbSourceUrlsTable)
      .values({
        name: parsed.data.name,
        url: parsed.data.url,
        defaultDepth: parsed.data.defaultDepth,
      })
      .returning();
    res.status(201).json(source);
  } catch (err: unknown) {
    const pgError = err as { code?: string };
    if (pgError.code === "23505") {
      res.status(409).json({ error: "A source with this URL already exists" });
      return;
    }
    req.log.error({ err }, "Failed to create KB source");
    res.status(500).json({ error: "Failed to create source" });
  }
});

router.patch("/kb/sources/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  const parsed = updateSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request body", details: parsed.error.flatten() });
    return;
  }

  try {
    const existing = await db
      .select({ id: kbSourceUrlsTable.id })
      .from(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .limit(1);

    if (existing.length === 0) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.url !== undefined) updates.url = parsed.data.url;
    if (parsed.data.defaultDepth !== undefined) updates.defaultDepth = parsed.data.defaultDepth;

    const [updated] = await db
      .update(kbSourceUrlsTable)
      .set(updates)
      .where(eq(kbSourceUrlsTable.id, id))
      .returning();

    res.json(updated);
  } catch (err: unknown) {
    const pgError = err as { code?: string };
    if (pgError.code === "23505") {
      res.status(409).json({ error: "A source with this URL already exists" });
      return;
    }
    req.log.error({ err }, "Failed to update KB source");
    res.status(500).json({ error: "Failed to update source" });
  }
});

router.delete("/kb/sources/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  try {
    const result = await db
      .delete(kbSourceUrlsTable)
      .where(eq(kbSourceUrlsTable.id, id))
      .returning({ id: kbSourceUrlsTable.id });

    if (result.length === 0) {
      res.status(404).json({ error: "Source not found" });
      return;
    }

    res.status(204).send();
  } catch (err) {
    req.log.error({ err }, "Failed to delete KB source");
    res.status(500).json({ error: "Failed to delete source" });
  }
});

export default router;
