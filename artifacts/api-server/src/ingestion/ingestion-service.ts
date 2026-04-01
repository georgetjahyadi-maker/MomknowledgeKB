import crypto from "crypto";
import pg from "pg";
import { db, pool } from "@workspace/db";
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

const INGESTION_ADVISORY_LOCK_KEY = BigInt(1_111_111_111);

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
  try {
    const res = await client.query(
      `SELECT pg_try_advisory_lock($1) AS acquired`,
      [INGESTION_ADVISORY_LOCK_KEY.toString()]
    );
    const acquired = (res.rows[0] as { acquired: boolean }).acquired;
    if (!acquired) {
      client.release();
      return null;
    }
    return client;
  } catch (err) {
    client.release();
    throw err;
  }
}

export async function releaseIngestionLock(client: pg.PoolClient): Promise<void> {
  try {
    await client.query(`SELECT pg_advisory_unlock($1)`, [INGESTION_ADVISORY_LOCK_KEY.toString()]);
  } finally {
    client.release();
  }
}

async function storeDocument(
  url: string,
  title: string,
  type: "page" | "pdf",
  rawContent: string,
  pageCount?: number
): Promise<number> {
  const contentHash = crypto.createHash("sha256").update(rawContent).digest("hex");

  const existing = await db
    .select({ id: kbDocumentsTable.id })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.url, url))
    .limit(1);

  if (existing.length > 0) {
    const docId = existing[0].id;
    await db
      .update(kbDocumentsTable)
      .set({
        title,
        type,
        contentHash,
        rawContent,
        pageCount,
        lastCrawledAt: new Date(),
        updatedAt: new Date(),
      })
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

async function storeEntityGraph(
  docId: number,
  content: string
): Promise<void> {
  const result = await extractEntities(content, docId);
  if (result.entities.length === 0) return;

  const nodeIdMap = new Map<string, number>();

  for (const entity of result.entities) {
    const existing = await db
      .select({ id: kbGraphNodesTable.id })
      .from(kbGraphNodesTable)
      .where(eq(kbGraphNodesTable.name, entity.name))
      .limit(1);

    let nodeId: number;
    if (existing.length > 0) {
      nodeId = existing[0].id;
    } else {
      const [node] = await db
        .insert(kbGraphNodesTable)
        .values({
          name: entity.name,
          type: entity.type,
          description: entity.description,
        })
        .returning({ id: kbGraphNodesTable.id });
      nodeId = node.id;
    }
    nodeIdMap.set(entity.name, nodeId);
  }

  for (const rel of result.relationships) {
    const fromId = nodeIdMap.get(rel.subject);
    const toId = nodeIdMap.get(rel.object);
    if (!fromId || !toId) continue;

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

  const docChunks = await db
    .select({ id: kbChunksTable.id })
    .from(kbChunksTable)
    .where(eq(kbChunksTable.documentId, docId));

  for (const chunk of docChunks) {
    for (const [, nodeId] of nodeIdMap) {
      await db
        .insert(kbChunkEntitiesTable)
        .values({ chunkId: chunk.id, nodeId })
        .onConflictDoNothing();
    }
  }
}

async function ingestSingleUrl(
  url: string,
  onEvent: (event: IngestionEvent) => void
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
      const docId = await storeDocument(url, title, "pdf", text, pageCount);

      onEvent({ type: "embedding", url });
      const chunkCount = await storeChunksAndEmbeddings(docId, url, text);

      onEvent({ type: "graphing", url });
      await storeEntityGraph(docId, text);

      onEvent({ type: "done", url, docId, chunkCount });
      return true;
    } else {
      const parsedUrl = new URL(url);
      const result = await crawlPage(url, parsedUrl.hostname);
      if (!result) {
        onEvent({ type: "failed", url, message: "Failed to fetch page" });
        return false;
      }

      if (result.page.content.length < 100) {
        onEvent({ type: "failed", url, message: "Page content too short" });
        return false;
      }

      onEvent({ type: "chunking", url });
      const docId = await storeDocument(url, result.page.title, "page", result.page.content);

      onEvent({ type: "embedding", url });
      const chunkCount = await storeChunksAndEmbeddings(docId, url, result.page.content);

      onEvent({ type: "graphing", url });
      await storeEntityGraph(docId, result.page.content);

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
  onEvent: (event: IngestionEvent) => void
): Promise<void> {
  const [inserted] = await db
    .insert(kbIngestionRunsTable)
    .values({ status: "running", docsCrawled: 0, docsIngested: 0, chunksCreated: 0 })
    .returning({ id: kbIngestionRunsTable.id });

  const runId = inserted.id;

  onEvent({ type: "start", url: "", totalUrls: urls.length });

  let docsIngested = 0;
  let chunksCreated = 0;

  try {
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      onEvent({ type: "downloading", url, processedUrls: i, totalUrls: urls.length });

      const success = await ingestSingleUrl(url, (evt) => {
        if (evt.type === "done" && evt.chunkCount !== undefined) {
          chunksCreated += evt.chunkCount;
          docsIngested++;
        }
        onEvent({ ...evt, processedUrls: i + 1, totalUrls: urls.length });
      });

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

    await updateSourceUrlLastScanned(urls);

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
