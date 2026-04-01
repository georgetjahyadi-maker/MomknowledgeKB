import { Router, type IRouter, type Request, type Response } from "express";
import { z } from "zod/v4";
import axios from "axios";
import * as cheerio from "cheerio";
import crypto from "crypto";
import { db } from "@workspace/db";
import {
  kbSourcesTable,
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbChunkEntitiesTable,
  kbIngestionRunsTable,
} from "@workspace/db";
import { eq, ilike, or, sql, count, desc, and } from "drizzle-orm";
import { chunkText } from "../ingestion/chunker.js";
import { generateEmbedding } from "../ingestion/embedder.js";
import { extractEntitiesForDocument } from "../ingestion/entity-extractor.js";

const router: IRouter = Router();

const HTTP_HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; KnowledgeBaseBot/1.0; +https://replit.com)",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.5",
};

function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function extractTextContent($: cheerio.CheerioAPI): string {
  $(
    "script, style, nav, header, footer, .breadcrumb, .pagination, [class*='nav'], [class*='menu'], [class*='sidebar'], [id*='nav'], [id*='menu'], [id*='sidebar'], [id*='header'], [id*='footer']"
  ).remove();
  const mainContent = $(
    "main, article, .main-content, #main-content, [role='main'], .content-body, .page-content"
  ).first();
  const target = mainContent.length ? mainContent : $("body");
  return target
    .text()
    .replace(/\s+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeUrl(url: string, baseUrl: string): string | null {
  try {
    const parsed = new URL(url, baseUrl);
    parsed.hash = "";
    parsed.search = "";
    return parsed.href;
  } catch {
    return null;
  }
}

function isPdfUrl(url: string): boolean {
  return url.toLowerCase().endsWith(".pdf") || url.toLowerCase().includes(".pdf?");
}

function isSameHost(url: string, baseUrl: string): boolean {
  try {
    return new URL(url).hostname === new URL(baseUrl).hostname;
  } catch {
    return false;
  }
}

function isUnderBasePath(url: string, baseUrl: string): boolean {
  try {
    const u = new URL(url);
    const b = new URL(baseUrl);
    return u.hostname === b.hostname && u.pathname.startsWith(b.pathname);
  } catch {
    return false;
  }
}

interface ScannedItem {
  url: string;
  title: string;
  type: "page" | "pdf";
  sizeBytes: number | null;
  alreadyInKb: boolean;
}

async function scanUrl(baseUrl: string, depth: number): Promise<ScannedItem[]> {
  const visited = new Set<string>();
  const queue: Array<{ url: string; depth: number }> = [{ url: baseUrl, depth: 0 }];
  const results: ScannedItem[] = [];

  while (queue.length > 0) {
    const item = queue.shift()!;
    const { url, depth: currentDepth } = item;

    if (visited.has(url)) continue;
    visited.add(url);

    try {
      await new Promise((r) => setTimeout(r, 200));

      if (isPdfUrl(url)) {
        const existing = await db
          .select({ id: kbDocumentsTable.id })
          .from(kbDocumentsTable)
          .where(eq(kbDocumentsTable.url, url))
          .limit(1);

        const headRes = await axios.head(url, {
          headers: HTTP_HEADERS,
          timeout: 8000,
          validateStatus: (s) => s < 400,
        }).catch(() => null);

        const sizeBytes = headRes
          ? parseInt(headRes.headers["content-length"] ?? "0", 10) || null
          : null;

        results.push({
          url,
          title: url.split("/").pop() ?? url,
          type: "pdf",
          sizeBytes,
          alreadyInKb: existing.length > 0,
        });
        continue;
      }

      const response = await axios.get(url, {
        headers: HTTP_HEADERS,
        timeout: 12000,
        maxRedirects: 5,
        validateStatus: (s) => s < 400,
      });

      const contentType = (response.headers["content-type"] ?? "") as string;
      if (!contentType.includes("text/html")) continue;

      const $ = cheerio.load(response.data as string);
      const title =
        $("h1").first().text().trim() || $("title").text().trim() || url;
      const content = extractTextContent($);

      const existing = await db
        .select({ id: kbDocumentsTable.id })
        .from(kbDocumentsTable)
        .where(eq(kbDocumentsTable.url, url))
        .limit(1);

      results.push({
        url,
        title,
        type: "page",
        sizeBytes: content.length,
        alreadyInKb: existing.length > 0,
      });

      if (currentDepth < depth) {
        $("a[href]").each((_, el) => {
          const href = $(el).attr("href");
          if (!href) return;
          const full = normalizeUrl(href, url);
          if (!full) return;
          if (!isSameHost(full, baseUrl)) return;
          if (!isPdfUrl(full) && !isUnderBasePath(full, baseUrl)) return;
          if (!visited.has(full)) {
            queue.push({ url: full, depth: currentDepth + 1 });
          }
        });
      }
    } catch {
      // skip failed URLs
    }
  }

  return results;
}

async function ingestDocument(
  url: string,
  type: "page" | "pdf",
  onProgress: (stage: string) => void
): Promise<{ chunksCreated: number }> {
  onProgress("downloading");

  let content = "";
  let title = url;
  let pageCount: number | undefined;

  if (type === "pdf") {
    const response = await axios.get(url, {
      headers: HTTP_HEADERS,
      responseType: "arraybuffer",
      timeout: 30000,
    });
    const buffer = Buffer.from(response.data as ArrayBuffer);

    onProgress("extracting");
    const pdfParse = (await import("pdf-parse")).default;
    const data = await pdfParse(buffer);
    content = data.text.replace(/\s+/g, " ").trim();
    title = data.info?.Title || url.split("/").pop() || url;
    pageCount = data.numpages;
  } else {
    const response = await axios.get(url, {
      headers: HTTP_HEADERS,
      timeout: 15000,
      maxRedirects: 5,
      validateStatus: (s) => s < 400,
    });

    onProgress("extracting");
    const $ = cheerio.load(response.data as string);
    title = $("h1").first().text().trim() || $("title").text().trim() || url;
    content = extractTextContent($);
  }

  if (!content || content.trim().length < 50) {
    throw new Error("Insufficient content extracted");
  }

  const contentHash = hashContent(content);

  const existing = await db
    .select({ id: kbDocumentsTable.id, contentHash: kbDocumentsTable.contentHash })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.url, url))
    .limit(1);

  let documentId: number;

  if (existing.length > 0) {
    await db
      .delete(kbGraphEdgesTable)
      .where(eq(kbGraphEdgesTable.sourceDocumentId, existing[0].id));
    await db
      .delete(kbChunksTable)
      .where(eq(kbChunksTable.documentId, existing[0].id));
    await db
      .update(kbDocumentsTable)
      .set({
        title,
        rawContent: content,
        contentHash,
        lastCrawledAt: new Date(),
        pageCount: pageCount ?? null,
        updatedAt: new Date(),
      })
      .where(eq(kbDocumentsTable.id, existing[0].id));
    documentId = existing[0].id;
  } else {
    const [inserted] = await db
      .insert(kbDocumentsTable)
      .values({
        url,
        title,
        type,
        rawContent: content,
        contentHash,
        lastCrawledAt: new Date(),
        pageCount: pageCount ?? null,
      })
      .returning({ id: kbDocumentsTable.id });
    documentId = inserted.id;
  }

  onProgress("chunking");
  const chunks = chunkText(content).filter((c) => c.content.trim().length > 0);

  onProgress("embedding");
  const chunkIds: number[] = [];
  for (const chunk of chunks) {
    const embedding = await generateEmbedding(chunk.content);
    const [inserted] = await db
      .insert(kbChunksTable)
      .values({
        documentId,
        content: chunk.content,
        embedding,
        chunkIndex: chunk.chunkIndex,
        sectionHeading: chunk.sectionHeading ?? null,
        url,
      })
      .returning({ id: kbChunksTable.id });
    chunkIds.push(inserted.id);
  }

  onProgress("graphing");
  try {
    await extractEntitiesForDocument(documentId, content, url, chunkIds);
  } catch {
    // graph extraction is best-effort
  }

  return { chunksCreated: chunks.length };
}

const AddSourceSchema = z.object({
  name: z.string().min(1).max(200),
  baseUrl: z.string().url(),
  scanDepth: z.number().int().min(1).max(3).default(2),
});

router.get("/kb/sources", async (req, res) => {
  try {
    const sources = await db
      .select()
      .from(kbSourcesTable)
      .orderBy(desc(kbSourcesTable.createdAt));

    const sourcesWithCounts = await Promise.all(
      sources.map(async (source) => {
        const [docCount] = await db
          .select({ count: count() })
          .from(kbDocumentsTable)
          .where(ilike(kbDocumentsTable.url, `${source.baseUrl}%`));
        return {
          ...source,
          docCount: docCount.count,
        };
      })
    );

    res.json(sourcesWithCounts);
  } catch (err) {
    req.log.error({ err }, "Failed to list sources");
    res.status(500).json({ error: "Failed to retrieve sources" });
  }
});

router.post("/kb/sources", async (req, res) => {
  const parsed = AddSourceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }

  try {
    const [source] = await db
      .insert(kbSourcesTable)
      .values({
        name: parsed.data.name,
        baseUrl: parsed.data.baseUrl,
        scanDepth: parsed.data.scanDepth,
      })
      .returning();
    res.status(201).json(source);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "";
    if (msg.includes("unique") || msg.includes("duplicate")) {
      res.status(409).json({ error: "A source with that base URL already exists" });
    } else {
      req.log.error({ err }, "Failed to create source");
      res.status(500).json({ error: "Failed to create source" });
    }
  }
});

router.delete("/kb/sources/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid source ID" });
    return;
  }

  try {
    await db.delete(kbSourcesTable).where(eq(kbSourcesTable.id, id));
    res.status(204).end();
  } catch (err) {
    req.log.error({ err }, "Failed to delete source");
    res.status(500).json({ error: "Failed to delete source" });
  }
});

const ScanUrlSchema = z.object({
  url: z.string().url(),
  depth: z.number().int().min(1).max(3).default(2),
});

router.post("/kb/scan-url", async (req: Request, res: Response) => {
  const parsed = ScanUrlSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }

  try {
    const items = await scanUrl(parsed.data.url, parsed.data.depth);
    res.json({ items });
  } catch (err) {
    req.log.error({ err }, "Scan failed");
    res.status(500).json({ error: "Failed to scan URL" });
  }
});

const IngestSchema = z.object({
  urls: z.array(z.object({ url: z.string().url(), type: z.enum(["page", "pdf"]) })).min(1),
  sourceId: z.number().int().optional(),
});

router.post("/kb/ingest", async (req: Request, res: Response) => {
  const parsed = IngestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid request", details: parsed.error.issues });
    return;
  }

  const { urls, sourceId } = parsed.data;

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  function send(data: Record<string, unknown>) {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  const [run] = await db
    .insert(kbIngestionRunsTable)
    .values({ status: "running" })
    .returning({ id: kbIngestionRunsTable.id });

  let docsIngested = 0;
  let chunksCreated = 0;
  const total = urls.length;

  send({ type: "start", total });

  for (let i = 0; i < urls.length; i++) {
    const { url, type } = urls[i];
    send({ type: "doc_start", index: i, url, docType: type });

    try {
      const { chunksCreated: docChunks } = await ingestDocument(url, type, (stage) => {
        send({ type: "doc_progress", index: i, url, stage });
      });

      docsIngested++;
      chunksCreated += docChunks;
      send({ type: "doc_done", index: i, url, chunksCreated: docChunks, progress: (i + 1) / total });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Unknown error";
      send({ type: "doc_error", index: i, url, error: msg, progress: (i + 1) / total });
    }
  }

  await db
    .update(kbIngestionRunsTable)
    .set({
      status: "completed",
      completedAt: new Date(),
      docsCrawled: total,
      docsIngested,
      chunksCreated,
    })
    .where(eq(kbIngestionRunsTable.id, run.id));

  if (sourceId) {
    await db
      .update(kbSourcesTable)
      .set({ lastScannedAt: new Date(), updatedAt: new Date() })
      .where(eq(kbSourcesTable.id, sourceId));
  }

  send({ type: "complete", docsIngested, chunksCreated, total });
  res.end();
});

const DocumentsQuerySchema = z.object({
  search: z.string().optional(),
  type: z.enum(["all", "page", "pdf"]).optional().default("all"),
  page: z.coerce.number().int().min(1).optional().default(1),
  limit: z.coerce.number().int().min(1).max(100).optional().default(20),
});

router.get("/kb/documents", async (req, res) => {
  const parsed = DocumentsQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid query", details: parsed.error.issues });
    return;
  }

  const { search, type, page, limit } = parsed.data;
  const offset = (page - 1) * limit;

  try {
    const conditions = [];
    if (search) {
      conditions.push(
        or(
          ilike(kbDocumentsTable.title, `%${search}%`),
          ilike(kbDocumentsTable.url, `%${search}%`)
        )
      );
    }
    if (type !== "all") {
      conditions.push(eq(kbDocumentsTable.type, type));
    }

    const whereClause = conditions.length > 0 ? and(...conditions) : undefined;

    const [totalResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(kbDocumentsTable)
      .where(whereClause);

    const docs = await db
      .select({
        id: kbDocumentsTable.id,
        url: kbDocumentsTable.url,
        title: kbDocumentsTable.title,
        type: kbDocumentsTable.type,
        lastCrawledAt: kbDocumentsTable.lastCrawledAt,
        createdAt: kbDocumentsTable.createdAt,
      })
      .from(kbDocumentsTable)
      .where(whereClause)
      .orderBy(desc(kbDocumentsTable.createdAt))
      .limit(limit)
      .offset(offset);

    const docsWithChunks = await Promise.all(
      docs.map(async (doc) => {
        const [chunkCount] = await db
          .select({ count: count() })
          .from(kbChunksTable)
          .where(eq(kbChunksTable.documentId, doc.id));
        return { ...doc, chunkCount: chunkCount.count };
      })
    );

    res.json({
      docs: docsWithChunks,
      total: totalResult.count,
      page,
      limit,
      totalPages: Math.ceil(totalResult.count / limit),
    });
  } catch (err) {
    req.log.error({ err }, "Failed to list documents");
    res.status(500).json({ error: "Failed to retrieve documents" });
  }
});

router.delete("/kb/documents/:id", async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (isNaN(id)) {
    res.status(400).json({ error: "Invalid document ID" });
    return;
  }

  try {
    await db.delete(kbDocumentsTable).where(eq(kbDocumentsTable.id, id));
    res.status(204).end();
  } catch (err) {
    req.log.error({ err }, "Failed to delete document");
    res.status(500).json({ error: "Failed to delete document" });
  }
});

export default router;
