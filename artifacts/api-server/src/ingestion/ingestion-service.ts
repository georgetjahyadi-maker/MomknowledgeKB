import { logEvent, safeSourceUrl, safeError, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import crypto from "crypto";
import pg from "pg";
import { db as defaultDb, pool as defaultPool } from "@workspace/db";
import { AsyncLocalStorage } from "node:async_hooks";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbChunkEntitiesTable,
  kbIngestionRunsTable,
  kbSourceUrlsTable,
} from "@workspace/db";
import { eq, sql } from "drizzle-orm";
import { crawlPage, downloadPdf, isPdfUrl } from "./crawl.js";
import { extractPdfText } from "./pdf-extractor.js";
import { extractTextViaVision } from "./vision-extractor.js";
import { chunkText } from "./chunker.js";
import { generateEmbedding } from "./embedder.js";
import { extractEntities } from "./entity-extractor.js";
import mammoth from "mammoth";
import { logger } from "../lib/logger.js";

// A durable worker uses its lock-owning connection for EVERY content write.
// After that connection is lost, an old worker cannot write via another pool
// connection while a replacement worker has acquired the advisory lock.
const ingestionScope = new AsyncLocalStorage<{ db: typeof defaultDb; client: pg.PoolClient; check: () => void }>();
const pool = new Proxy(defaultPool, {
  get(target, property) {
    const scope = ingestionScope.getStore();
    if (scope && property === "query") {
      scope.check();
      return scope.client.query.bind(scope.client);
    }
    return Reflect.get(target, property);
  },
});
const db = new Proxy(defaultDb, {
  get(target, property) {
    const scope = ingestionScope.getStore();
    scope?.check();
    return Reflect.get(scope?.db ?? target, property);
  },
});

export function withIngestionClient<T>(
  client: pg.PoolClient,
  check: () => void,
  work: () => Promise<T>,
): Promise<T> {
  return ingestionScope.run({
    db: drizzle(client) as unknown as typeof defaultDb,
    client,
    check,
  }, work);
}

export type IngestionEventType =
  | "start"
  | "downloading"
  | "extracting"
  | "chunking"
  | "embedding"
  | "graphing"
  | "done"
  | "failed"
  | "complete";

export interface IngestionEvent {
  type: IngestionEventType;
  url: string;
  message?: string;
  docId?: number;
  chunkCount?: number;
  totalUrls?: number;
  processedUrls?: number;
}

export type RegraphEventType =
  | "start"
  | "merging"
  | "graphing"
  | "cross_pass"
  | "done"
  | "failed"
  | "complete";

export interface RegraphEvent {
  type: RegraphEventType;
  message?: string;
  processed?: number;
  total?: number;
}

const INGESTION_ADVISORY_LOCK_KEY = BigInt(1_111_111_111);
const lockConnectionErrors = new WeakMap<pg.PoolClient, Error>();
const lockErrorListeners = new WeakMap<pg.PoolClient, (error: Error) => void>();

export async function isIngestionRunning(): Promise<boolean> {
  const client = await pool.connect();
  try {
    const res = await client.query(
      `SELECT pg_try_advisory_lock($1) AS acquired`,
      [INGESTION_ADVISORY_LOCK_KEY.toString()]
    );
    const acquired = (res.rows[0] as { acquired: boolean }).acquired;
    if (acquired) {
      await client.query(`SELECT pg_advisory_unlock($1)`, [INGESTION_ADVISORY_LOCK_KEY.toString()]);
    }
    return !acquired;
  } finally {
    client.release();
  }
}

export async function tryAcquireIngestionLock(): Promise<pg.PoolClient | null> {
  const client = await pool.connect();
  const onError = (error: Error) => {
    lockConnectionErrors.set(client, error);
    logger.error({ databaseError: error.message }, "Ingestion lock connection failed");
  };
  client.on("error", onError);
  lockErrorListeners.set(client, onError);
  try {
    const res = await client.query(
      `SELECT pg_try_advisory_lock($1) AS acquired`,
      [INGESTION_ADVISORY_LOCK_KEY.toString()]
    );
    const acquired = (res.rows[0] as { acquired: boolean }).acquired;
    if (!acquired) {
      client.removeListener("error", onError);
      lockErrorListeners.delete(client);
      client.release();
      return null;
    }
    return client;
  } catch (err) {
    client.removeListener("error", onError);
    lockErrorListeners.delete(client);
    client.release(true);
    throw err;
  }
}

export function assertIngestionLockHealthy(client: pg.PoolClient): void {
  if (lockConnectionErrors.has(client)) {
    throw new Error("Ingestion stopped because its database lock connection was lost");
  }
}

export async function releaseIngestionLock(client: pg.PoolClient): Promise<void> {
  let destroy = lockConnectionErrors.has(client);
  try {
    if (!destroy) {
      await client.query(`SELECT pg_advisory_unlock($1)`, [INGESTION_ADVISORY_LOCK_KEY.toString()]);
    }
  } catch (error) {
    destroy = true;
    logger.error(
      { databaseError: error instanceof Error ? error.message : "Unknown connection failure" },
      "Failed to release ingestion lock; destroying its database connection",
    );
  } finally {
    const listener = lockErrorListeners.get(client);
    if (listener) client.removeListener("error", listener);
    lockErrorListeners.delete(client);
    lockConnectionErrors.delete(client);
    client.release(destroy);
  }
}

async function getOrCreateNode(name: string, type: string, description: string): Promise<number> {
  const canonical = name.toLowerCase().trim();
  if (!canonical) throw new Error("Empty entity name");

  const existing = await db
    .select({ id: kbGraphNodesTable.id })
    .from(kbGraphNodesTable)
    .where(eq(kbGraphNodesTable.name, canonical))
    .limit(1);

  if (existing.length > 0) return existing[0].id;

  const [inserted] = await db
    .insert(kbGraphNodesTable)
    .values({ name: canonical, type, description })
    .returning({ id: kbGraphNodesTable.id });
  return inserted.id;
}

export async function detectSourceId(url: string): Promise<number | null> {
  try {
    const docParsed = new URL(url);
    const sources = await db
      .select({ id: kbSourceUrlsTable.id, url: kbSourceUrlsTable.url })
      .from(kbSourceUrlsTable);

    const sameHost = sources.filter((s) => {
      try { return new URL(s.url).host === docParsed.host; } catch { return false; }
    });

    if (sameHost.length === 0) return null;

    if (sameHost.length === 1) return sameHost[0].id;

    const pathMatches = sameHost
      .filter((s) => {
        try { return docParsed.pathname.startsWith(new URL(s.url).pathname); } catch { return false; }
      })
      .sort((a, b) => new URL(b.url).pathname.length - new URL(a.url).pathname.length);

    return pathMatches.length > 0 ? pathMatches[0].id : null;
  } catch {
    return null;
  }
}

async function storeDocument(
  url: string,
  title: string,
  type: "page" | "pdf",
  rawContent: string,
  pageCount?: number,
  sourceId?: number | null
): Promise<number> {
  const contentHash = crypto.createHash("sha256").update(rawContent).digest("hex");
  const resolvedSourceId = sourceId !== undefined ? sourceId : await detectSourceId(url);

  const existing = await db
    .select({ id: kbDocumentsTable.id, sourceId: kbDocumentsTable.sourceId })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.url, url))
    .limit(1);

  if (existing.length > 0) {
    const docId = existing[0].id;
    const updateFields: Record<string, unknown> = {
      title,
      type,
      contentHash,
      rawContent,
      pageCount,
      lastCrawledAt: new Date(),
      updatedAt: new Date(),
    };
    if (resolvedSourceId != null) updateFields.sourceId = resolvedSourceId;

    await db
      .update(kbDocumentsTable)
      .set(updateFields)
      .where(eq(kbDocumentsTable.id, docId));
    await db.delete(kbChunksTable).where(eq(kbChunksTable.documentId, docId));
    return docId;
  }

  const [doc] = await db
    .insert(kbDocumentsTable)
    .values({
      url,
      title,
      type,
      contentHash,
      rawContent,
      pageCount,
      sourceId: resolvedSourceId ?? undefined,
      lastCrawledAt: new Date(),
    })
    .returning({ id: kbDocumentsTable.id });

  return doc.id;
}

async function storeChunksAndEmbeddings(
  docId: number,
  docUrl: string,
  content: string
): Promise<number> {
  const chunks = chunkText(content);
  if (chunks.length === 0) return 0;

  for (const chunk of chunks) {
    const embedding = await generateEmbedding(chunk.content);
    await db.insert(kbChunksTable).values({
      documentId: docId,
      content: chunk.content,
      embedding,
      chunkIndex: chunk.chunkIndex,
      sectionHeading: chunk.sectionHeading,
      url: docUrl,
    });
  }

  return chunks.length;
}

export async function storeEntityGraphForDoc(docId: number): Promise<void> {
  const docChunks = await db
    .select({ id: kbChunksTable.id, content: kbChunksTable.content })
    .from(kbChunksTable)
    .where(eq(kbChunksTable.documentId, docId));

  for (const chunk of docChunks) {
    const result = await extractEntities(chunk.content, docId);
    if (result.entities.length === 0) continue;

    const nodeIdMap = new Map<string, number>();

    for (const entity of result.entities) {
      try {
        const nodeId = await getOrCreateNode(entity.name, entity.type, entity.description ?? "");
        nodeIdMap.set(entity.name, nodeId);
      } catch {
        continue;
      }
    }

    for (const rel of result.relationships) {
      const fromId = nodeIdMap.get(rel.subject);
      const toId = nodeIdMap.get(rel.object);
      if (!fromId || !toId || fromId === toId) continue;

      await db
        .insert(kbGraphEdgesTable)
        .values({
          fromNodeId: fromId,
          toNodeId: toId,
          relationship: rel.predicate,
          sourceDocumentId: docId,
        })
        .onConflictDoNothing();
    }

    for (const [, nodeId] of nodeIdMap) {
      await db
        .insert(kbChunkEntitiesTable)
        .values({ chunkId: chunk.id, nodeId })
        .onConflictDoNothing();
    }
  }
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0, normA = 0, normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

async function runCrossDocumentRelationshipPass(): Promise<void> {
  const linkedNodes = await db
    .selectDistinct({
      id: kbGraphNodesTable.id,
      name: kbGraphNodesTable.name,
      type: kbGraphNodesTable.type,
      description: kbGraphNodesTable.description,
    })
    .from(kbGraphNodesTable)
    .innerJoin(kbChunkEntitiesTable, eq(kbChunkEntitiesTable.nodeId, kbGraphNodesTable.id));

  if (linkedNodes.length < 2) return;

  const embeddings: Array<{ id: number; type: string; vec: number[] }> = [];
  for (const node of linkedNodes) {
    try {
      const text = node.description
        ? `${node.name}: ${node.description}`
        : node.name;
      const vec = await generateEmbedding(text);
      embeddings.push({ id: node.id, type: node.type, vec });
    } catch {
      continue;
    }
  }

  const SIMILARITY_THRESHOLD = 0.88;
  const MAX_RELATED_PER_NODE = 5;
  const relatedCountMap = new Map<number, number>();

  for (let i = 0; i < embeddings.length; i++) {
    const a = embeddings[i];
    const aCount = relatedCountMap.get(a.id) ?? 0;
    if (aCount >= MAX_RELATED_PER_NODE) continue;

    for (let j = i + 1; j < embeddings.length; j++) {
      const b = embeddings[j];
      if (a.type !== b.type) continue;

      const bCount = relatedCountMap.get(b.id) ?? 0;
      if (bCount >= MAX_RELATED_PER_NODE) continue;

      const sim = cosineSimilarity(a.vec, b.vec);
      if (sim >= SIMILARITY_THRESHOLD) {
        await db
          .insert(kbGraphEdgesTable)
          .values({
            fromNodeId: a.id,
            toNodeId: b.id,
            relationship: "RELATED_TO",
            weight: sim,
          })
          .onConflictDoNothing();

        await db
          .insert(kbGraphEdgesTable)
          .values({
            fromNodeId: b.id,
            toNodeId: a.id,
            relationship: "RELATED_TO",
            weight: sim,
          })
          .onConflictDoNothing();

        relatedCountMap.set(a.id, (relatedCountMap.get(a.id) ?? 0) + 1);
        relatedCountMap.set(b.id, (relatedCountMap.get(b.id) ?? 0) + 1);

        if ((relatedCountMap.get(a.id) ?? 0) >= MAX_RELATED_PER_NODE) break;
      }
    }
  }
}

async function mergeCanonicalNodes(): Promise<void> {
  const duplicatesResult = await pool.query<{ canonical_name: string; node_ids: number[] }>(`
    SELECT LOWER(name) AS canonical_name, array_agg(id ORDER BY id) AS node_ids
    FROM kb_graph_nodes
    GROUP BY LOWER(name)
    HAVING COUNT(*) > 1
  `);

  for (const row of duplicatesResult.rows) {
    const [canonicalId, ...dupeIds] = row.node_ids;
    if (dupeIds.length === 0) continue;

    await pool.query(
      `UPDATE kb_graph_nodes SET name = LOWER(name) WHERE id = $1`,
      [canonicalId]
    );

    // Transfer kb_chunk_entities: delete rows that would duplicate the canonical (chunk_id, node_id) PK,
    // then re-point remaining rows to the canonical node.
    await pool.query(
      `DELETE FROM kb_chunk_entities
       WHERE node_id = ANY($1)
         AND chunk_id IN (
           SELECT chunk_id FROM kb_chunk_entities WHERE node_id = $2
         )`,
      [dupeIds, canonicalId]
    );
    await pool.query(
      `UPDATE kb_chunk_entities SET node_id = $1 WHERE node_id = ANY($2)`,
      [canonicalId, dupeIds]
    );

    // Transfer kb_graph_edges from_node_id:
    // Delete edges that would create duplicates with the canonical node, then update the rest.
    await pool.query(
      `DELETE FROM kb_graph_edges e
       WHERE e.from_node_id = ANY($1)
         AND EXISTS (
           SELECT 1 FROM kb_graph_edges e2
           WHERE e2.from_node_id = $2
             AND e2.to_node_id = e.to_node_id
             AND e2.relationship = e.relationship
         )`,
      [dupeIds, canonicalId]
    );
    await pool.query(
      `UPDATE kb_graph_edges SET from_node_id = $1 WHERE from_node_id = ANY($2)`,
      [canonicalId, dupeIds]
    );

    // Transfer kb_graph_edges to_node_id:
    await pool.query(
      `DELETE FROM kb_graph_edges e
       WHERE e.to_node_id = ANY($1)
         AND EXISTS (
           SELECT 1 FROM kb_graph_edges e2
           WHERE e2.to_node_id = $2
             AND e2.from_node_id = e.from_node_id
             AND e2.relationship = e.relationship
         )`,
      [dupeIds, canonicalId]
    );
    await pool.query(
      `UPDATE kb_graph_edges SET to_node_id = $1 WHERE to_node_id = ANY($2)`,
      [canonicalId, dupeIds]
    );

    await pool.query(
      `DELETE FROM kb_graph_nodes WHERE id = ANY($1)`,
      [dupeIds]
    );
  }

  // Normalise remaining nodes whose names contain uppercase characters.
  await pool.query(`UPDATE kb_graph_nodes SET name = LOWER(name) WHERE name != LOWER(name)`);
}

export async function runRegraph(onEvent: (event: RegraphEvent) => void): Promise<void> {
  onEvent({ type: "start", message: "Starting re-graph process" });

  try {
    onEvent({ type: "merging", message: "Merging duplicate entity nodes and normalising names" });
    await mergeCanonicalNodes();

    onEvent({ type: "merging", message: "Clearing existing graph links" });
    await db.delete(kbChunkEntitiesTable);
    await db.delete(kbGraphEdgesTable);

    const docs = await db
      .select({ id: kbDocumentsTable.id, url: kbDocumentsTable.url, rawContent: kbDocumentsTable.rawContent })
      .from(kbDocumentsTable);

    const total = docs.length;
    onEvent({ type: "graphing", message: `Re-graphing ${total} documents (per-chunk extraction)`, processed: 0, total });

    for (let i = 0; i < docs.length; i++) {
      const doc = docs[i];
      if (!doc.rawContent) {
        onEvent({ type: "graphing", message: `Skipped (no stored content): ${doc.url}`, processed: i + 1, total });
        continue;
      }

      try {
        // If a document somehow lost its chunks (e.g. partial failure), rebuild them
        // from stored rawContent before running entity extraction.
        const chunkCount = await db
          .select({ count: sql<number>`COUNT(*)` })
          .from(kbChunksTable)
          .where(eq(kbChunksTable.documentId, doc.id))
          .then((rows) => Number(rows[0]?.count ?? 0));

        if (chunkCount === 0 && doc.rawContent) {
          onEvent({ type: "graphing", message: `Re-chunking (no chunks): ${doc.url}`, processed: i + 1, total });
          await storeChunksAndEmbeddings(doc.id, doc.url, doc.rawContent);
        }

        await storeEntityGraphForDoc(doc.id);
        onEvent({ type: "graphing", message: doc.url, processed: i + 1, total });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        onEvent({ type: "graphing", message: `Failed: ${doc.url} — ${msg}`, processed: i + 1, total });
      }
    }

    onEvent({ type: "cross_pass", message: "Running cross-document relationship pass (embedding-based clustering)" });
    await runCrossDocumentRelationshipPass();

    onEvent({ type: "complete", message: "Re-graph complete", processed: total, total });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onEvent({ type: "failed", message: msg });
    throw err;
  }
}

export async function ingestSingleUrl(
  url: string,
  onEvent: (event: IngestionEvent) => void,
  sourceId?: number | null,
  buildGraph = true,
): Promise<boolean> {
  try {
    onEvent({ type: "downloading", url });

    if (isPdfUrl(url)) {
      const buffer = await downloadPdf(url);
      if (!buffer) {
        onEvent({ type: "failed", url, message: "Failed to download PDF" });
        return false;
      }

      onEvent({ type: "extracting", url });

      let text: string | null = null;
      let pageCount: number | undefined;

      const pdfResult = await extractPdfText(buffer);
      if (pdfResult && pdfResult.text.length >= 100) {
        text = pdfResult.text;
        pageCount = pdfResult.pageCount;
      } else {
        logEvent("info", "ingestion.pdf.ocr_fallback", { sourceUrl: safeSourceUrl(url) });
        const visionResult = await extractTextViaVision(buffer, url);
        if (visionResult) {
          text = visionResult.text;
          pageCount = visionResult.pageCount;
        }
      }

      if (!text || text.length < 100) {
        onEvent({ type: "failed", url, message: "Could not extract text from PDF" });
        return false;
      }

      const title = url.split("/").pop() ?? url;

      onEvent({ type: "chunking", url });
      const docId = await storeDocument(url, title, "pdf", text, pageCount, sourceId);

      onEvent({ type: "embedding", url });
      const chunkCount = await storeChunksAndEmbeddings(docId, url, text);

      if (buildGraph) {
        onEvent({ type: "graphing", url });
        await storeEntityGraphForDoc(docId);
      }

      onEvent({ type: "done", url, docId, chunkCount });
      return true;
    } else {
      const parsedUrl = new URL(url);
      let crawlFailure = "Failed to fetch page";
      const result = await crawlPage(url, parsedUrl.hostname, undefined, message => { crawlFailure = message; });
      if (!result) {
        onEvent({ type: "failed", url, message: crawlFailure });
        return false;
      }

      if (result.page.content.length < 100) {
        onEvent({ type: "failed", url, message: "Page content too short" });
        return false;
      }

      onEvent({ type: "chunking", url });
      const docId = await storeDocument(url, result.page.title, "page", result.page.content, undefined, sourceId);

      onEvent({ type: "embedding", url });
      const chunkCount = await storeChunksAndEmbeddings(docId, url, result.page.content);

      if (buildGraph) {
        onEvent({ type: "graphing", url });
        await storeEntityGraphForDoc(docId);
      }

      onEvent({ type: "done", url, docId, chunkCount });
      return true;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    onEvent({ type: "failed", url, message: msg });
    return false;
  }
}

export async function runIngestion(
  urls: string[],
  onEvent: (event: IngestionEvent) => void,
  sourceId?: number | null
): Promise<void> {
  const [inserted] = await db
    .insert(kbIngestionRunsTable)
    .values({ status: "running", docsCrawled: 0, docsIngested: 0, chunksCreated: 0 })
    .returning({ id: kbIngestionRunsTable.id });

  const runId = inserted.id;
  const started = performance.now();
  logEvent("info", "ingestion.run.started", { runId, sourceId, urlCount: urls.length });

  onEvent({ type: "start", url: "", totalUrls: urls.length });

  let docsIngested = 0;
  let chunksCreated = 0;

  try {
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      onEvent({ type: "downloading", url, processedUrls: i, totalUrls: urls.length });

      const itemStarted = performance.now();
      const sourceUrl = safeSourceUrl(url);
      let phase: string = "downloading";
      const success = await withLogContext({ runId, sourceId, sourceUrl }, () => ingestSingleUrl(url, (evt) => {
        if (evt.type !== "failed" && evt.type !== "done") phase = evt.type;
        if (evt.type === "done" && evt.chunkCount !== undefined) {
          chunksCreated += evt.chunkCount;
          docsIngested++;
        }
        onEvent({ ...evt, processedUrls: i + 1, totalUrls: urls.length });
      }, sourceId));
      logEvent(success ? "info" : "warn", "ingestion.item.finished", { runId, sourceId, sourceUrl, phase, outcome: success ? "success" : "failed", durationMs: Math.round(performance.now() - itemStarted) });

      if (success) {
        await db
          .update(kbIngestionRunsTable)
          .set({
            docsCrawled: i + 1,
            docsIngested,
            chunksCreated,
          })
          .where(eq(kbIngestionRunsTable.id, runId));
      }
    }

    // Run cross-document relationship pass for the whole batch once all docs are processed.
    // Do not report success while graph work is still running or if it fails.
    await runCrossDocumentRelationshipPass();

    await updateSourceUrlLastScanned(urls);
    await db
      .update(kbIngestionRunsTable)
      .set({
        status: "completed",
        completedAt: new Date(),
        docsCrawled: urls.length,
        docsIngested,
        chunksCreated,
      })
      .where(eq(kbIngestionRunsTable.id, runId));

    logEvent("info", "ingestion.run.finished", { runId, sourceId, docsIngested, chunksCreated, failed: urls.length - docsIngested, durationMs: Math.round(performance.now() - started) });
    onEvent({ type: "complete", url: "", processedUrls: urls.length, totalUrls: urls.length });
  } catch (err) {
    await db
      .update(kbIngestionRunsTable)
      .set({ status: "failed", completedAt: new Date() })
      .where(eq(kbIngestionRunsTable.id, runId));
    throw err;
  }
}

async function updateSourceUrlLastScanned(urls: string[]): Promise<void> {
  const allSources = await db.select().from(kbSourceUrlsTable);
  for (const source of allSources) {
    const matches = urls.some((url) => url.startsWith(source.url));
    if (matches) {
      await db
        .update(kbSourceUrlsTable)
        .set({ lastScannedAt: new Date(), updatedAt: new Date() })
        .where(eq(kbSourceUrlsTable.id, source.id));
    }
  }
}

export interface UploadedFile {
  originalname: string;
  mimetype: string;
  buffer: Buffer;
}

async function extractTextFromUpload(
  file: UploadedFile
): Promise<{ text: string; type: "pdf" | "page"; pageCount?: number } | null> {
  const { mimetype, buffer, originalname } = file;

  if (
    mimetype === "application/pdf" ||
    originalname.toLowerCase().endsWith(".pdf")
  ) {
    const result = await extractPdfText(buffer);
    if (!result || result.text.length < 50) {
      const visionResult = await extractTextViaVision(buffer, originalname);
      if (!visionResult || visionResult.text.length < 50) return null;
      return { text: visionResult.text, type: "pdf", pageCount: visionResult.pageCount };
    }
    return { text: result.text, type: "pdf", pageCount: result.pageCount };
  }

  if (
    mimetype === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
    originalname.toLowerCase().endsWith(".docx")
  ) {
    try {
      const result = await mammoth.extractRawText({ buffer });
      const text = result.value.replace(/\s+/g, " ").trim();
      if (text.length < 50) return null;
      return { text, type: "page" };
    } catch {
      return null;
    }
  }

  if (
    mimetype === "text/plain" ||
    originalname.toLowerCase().endsWith(".txt")
  ) {
    const text = buffer.toString("utf-8").replace(/\r\n/g, "\n").trim();
    if (text.length < 50) return null;
    return { text, type: "page" };
  }

  return null;
}

export async function ingestUploadedFiles(
  files: UploadedFile[],
  onEvent: (event: IngestionEvent) => void
): Promise<void> {
  onEvent({ type: "start", url: "", totalUrls: files.length });

  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    const uuid = crypto.randomUUID();
    const sanitizedName = file.originalname.replace(/[^a-zA-Z0-9._-]/g, "_");
    const syntheticUrl = `upload://${uuid}/${sanitizedName}`;

    onEvent({ type: "extracting", url: syntheticUrl, processedUrls: i, totalUrls: files.length });

    try {
      const extracted = await extractTextFromUpload(file);
      if (!extracted) {
        onEvent({
          type: "failed",
          url: syntheticUrl,
          message: "Could not extract text from file",
          processedUrls: i + 1,
          totalUrls: files.length,
        });
        continue;
      }

      onEvent({ type: "chunking", url: syntheticUrl, processedUrls: i, totalUrls: files.length });
      const docId = await storeDocument(
        syntheticUrl,
        file.originalname,
        extracted.type,
        extracted.text,
        extracted.pageCount,
        null
      );

      onEvent({ type: "embedding", url: syntheticUrl, processedUrls: i, totalUrls: files.length });
      const chunkCount = await storeChunksAndEmbeddings(docId, syntheticUrl, extracted.text);

      onEvent({ type: "graphing", url: syntheticUrl, processedUrls: i, totalUrls: files.length });
      await storeEntityGraphForDoc(docId);

      onEvent({ type: "done", url: syntheticUrl, docId, chunkCount, processedUrls: i + 1, totalUrls: files.length });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onEvent({ type: "failed", url: syntheticUrl, message: msg, processedUrls: i + 1, totalUrls: files.length });
    }
  }

  try {
    await runCrossDocumentRelationshipPass();
  } catch (err) {
    logEvent("warn", "ingestion.upload.graph_failed", safeError(err));
  }

  onEvent({ type: "complete", url: "", processedUrls: files.length, totalUrls: files.length });
}
