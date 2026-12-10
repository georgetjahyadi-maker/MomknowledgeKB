import { logCliRun, logStage } from "@workspace/integrations-anthropic-ai/log-context";
import crypto from "crypto";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbChunkEntitiesTable,
  kbIngestionRunsTable,
} from "@workspace/db";
import { eq, inArray, sql, and, isNull } from "drizzle-orm";
import { crawlPages, downloadPdf } from "./crawl.js";
import { extractPdfText } from "./pdf-extractor.js";
import { chunkText } from "./chunker.js";
import { generateEmbedding } from "./embedder.js";
import { extractEntitiesFromDocuments } from "./entity-extractor.js";

function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function normalizeEntityName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

interface UpsertedDoc {
  id: number;
  content: string;
  url: string;
  isNew: boolean;
}

function parseLastCrawledAt(httpLastModified?: string): Date {
  if (httpLastModified) {
    const parsed = new Date(httpLastModified);
    if (!isNaN(parsed.getTime())) return parsed;
  }
  return new Date();
}

async function upsertDocument(
  url: string,
  title: string,
  content: string,
  type: string,
  httpLastModified?: string,
  pageCount?: number
): Promise<{ id: number; isNew: boolean } | null> {
  if (!content || content.trim().length < 100) return null;

  const contentHash = hashContent(content);
  const lastCrawledAt = parseLastCrawledAt(httpLastModified);

  const existing = await db
    .select({ id: kbDocumentsTable.id, contentHash: kbDocumentsTable.contentHash })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.url, url))
    .limit(1);

  if (existing.length > 0) {
    if (existing[0].contentHash === contentHash) {
      await db
        .update(kbDocumentsTable)
        .set({ lastCrawledAt, updatedAt: new Date() })
        .where(eq(kbDocumentsTable.id, existing[0].id));
      return { id: existing[0].id, isNew: false };
    }

    await db
      .update(kbDocumentsTable)
      .set({ title, rawContent: content, contentHash, lastCrawledAt, pageCount, updatedAt: new Date() })
      .where(eq(kbDocumentsTable.id, existing[0].id));

    await db.delete(kbGraphEdgesTable)
      .where(eq(kbGraphEdgesTable.sourceDocumentId, existing[0].id));
    await db.delete(kbChunksTable)
      .where(eq(kbChunksTable.documentId, existing[0].id));

    return { id: existing[0].id, isNew: true };
  }

  const [inserted] = await db
    .insert(kbDocumentsTable)
    .values({ url, title, type, rawContent: content, contentHash, lastCrawledAt, pageCount })
    .returning({ id: kbDocumentsTable.id });

  return { id: inserted.id, isNew: true };
}

async function processChunks(documentId: number, content: string, url: string): Promise<number[]> {
  const chunks = chunkText(content);
  if (chunks.length === 0) return [];

  console.log(`    Generating embeddings for ${chunks.length} chunks...`);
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

  return chunkIds;
}

async function mergeGraphNodes(
  nodes: Array<{ name: string; type: string; description: string }>
): Promise<Map<string, number>> {
  const nodeMap = new Map<string, number>();

  for (const node of nodes) {
    const existing = await db
      .select({ id: kbGraphNodesTable.id })
      .from(kbGraphNodesTable)
      .where(eq(kbGraphNodesTable.name, node.name))
      .limit(1);

    if (existing.length > 0) {
      nodeMap.set(node.name, existing[0].id);
    } else {
      const [inserted] = await db
        .insert(kbGraphNodesTable)
        .values({ name: node.name, type: node.type, description: node.description })
        .returning({ id: kbGraphNodesTable.id });
      nodeMap.set(node.name, inserted.id);
    }
  }

  return nodeMap;
}

async function insertEdgesForDocument(
  edges: Array<{ fromNodeId: number; toNodeId: number; relationship: string }>,
  sourceDocumentId: number
): Promise<void> {
  for (const edge of edges) {
    const existing = await db
      .select({ id: kbGraphEdgesTable.id })
      .from(kbGraphEdgesTable)
      .where(
        and(
          eq(kbGraphEdgesTable.fromNodeId, edge.fromNodeId),
          eq(kbGraphEdgesTable.toNodeId, edge.toNodeId),
          eq(kbGraphEdgesTable.relationship, edge.relationship),
          eq(kbGraphEdgesTable.sourceDocumentId, sourceDocumentId)
        )
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(kbGraphEdgesTable).values({ ...edge, sourceDocumentId });
    }
  }
}

async function loadAllKnownNodes(): Promise<Map<string, number>> {
  const allNodes = await db
    .select({ id: kbGraphNodesTable.id, name: kbGraphNodesTable.name })
    .from(kbGraphNodesTable);

  const nodeMap = new Map<string, number>();
  for (const node of allNodes) {
    nodeMap.set(node.name, node.id);
  }
  return nodeMap;
}

async function linkChunksToEntities(
  chunks: Array<{ id: number; content: string }>,
  allNodeMap: Map<string, number>
): Promise<void> {
  if (allNodeMap.size === 0) return;

  const nodeEntries = Array.from(allNodeMap.entries());

  for (const chunk of chunks) {
    const normalizedContent = normalizeEntityName(chunk.content);
    const matchedNodeIds: number[] = [];

    for (const [name, nodeId] of nodeEntries) {
      const normalizedName = normalizeEntityName(name);
      if (normalizedName.length >= 3 && normalizedContent.includes(normalizedName)) {
        matchedNodeIds.push(nodeId);
      }
    }

    for (const nodeId of matchedNodeIds) {
      const existing = await db
        .select({ chunkId: kbChunkEntitiesTable.chunkId })
        .from(kbChunkEntitiesTable)
        .where(
          and(
            eq(kbChunkEntitiesTable.chunkId, chunk.id),
            eq(kbChunkEntitiesTable.nodeId, nodeId)
          )
        )
        .limit(1);

      if (existing.length === 0) {
        await db.insert(kbChunkEntitiesTable).values({ chunkId: chunk.id, nodeId });
      }
    }
  }
}

async function main() {
  console.log("=== MOM Knowledge Base Ingestion Pipeline ===");
  console.log(`Started at: ${new Date().toISOString()}`);
  console.log("");

  const [runRecord] = await db
    .insert(kbIngestionRunsTable)
    .values({ status: "running" })
    .returning({ id: kbIngestionRunsTable.id });
  const runId = runRecord.id;

  try {
    const upsertedDocs: UpsertedDoc[] = [];
    let skipCount = 0;
    let totalDocsCrawled = 0;
    const allPdfUrls: string[] = [];

    console.log("Step 1: Crawling MOM Employment Practices pages...");
    const pdfUrls = await crawlPages(
      async (page) => {
        totalDocsCrawled++;
        const result = await upsertDocument(page.url, page.title, page.content, "page", page.lastModified);
        if (!result) return;
        if (result.isNew) {
          upsertedDocs.push({ id: result.id, content: page.content, url: page.url, isNew: true });
          console.log(`  [NEW] ${page.url} (${page.title})`);
        } else {
          skipCount++;
          console.log(`  [SKIP] ${page.url} (unchanged)`);
        }
      },
      (current, total, url) => {
        if (current % 5 === 0 || current === 0) {
          console.log(`  Progress: ${current}/${total} — ${url.substring(0, 80)}`);
        }
      }
    );
    allPdfUrls.push(...pdfUrls);

    console.log(`\nCrawled: ${upsertedDocs.filter((d) => d.isNew).length} new/updated pages, ${skipCount} skipped`);

    console.log("\nStep 2: Processing PDFs...");
    for (const pdfUrl of allPdfUrls) {
      console.log(`  Downloading: ${pdfUrl}`);
      totalDocsCrawled++;
      const buffer = await downloadPdf(pdfUrl);
      if (!buffer) continue;

      const extracted = await extractPdfText(buffer);
      if (!extracted) continue;

      const pdfTitle = pdfUrl.split("/").pop()?.replace(".pdf", "") ?? "PDF Document";
      const result = await upsertDocument(pdfUrl, pdfTitle, extracted.text, "pdf", undefined, extracted.pageCount);
      if (!result) continue;

      if (result.isNew) {
        upsertedDocs.push({ id: result.id, content: extracted.text, url: pdfUrl, isNew: true });
        console.log(`  [NEW] ${pdfUrl} (${extracted.pageCount} pages)`);
      } else {
        console.log(`  [SKIP] ${pdfUrl} (unchanged)`);
      }
    }

    const newDocs = upsertedDocs.filter((d) => d.isNew);

    // Also pick up any saved documents that were never chunked (e.g. from an interrupted run)
    const unchunkedDocs = await db
      .selectDistinct({
        id: kbDocumentsTable.id,
        content: kbDocumentsTable.rawContent,
        url: kbDocumentsTable.url,
      })
      .from(kbDocumentsTable)
      .leftJoin(kbChunksTable, eq(kbChunksTable.documentId, kbDocumentsTable.id))
      .where(isNull(kbChunksTable.id));

    const unchunkedNew = unchunkedDocs
      .filter((d) => d.content && !newDocs.find((nd) => nd.id === d.id))
      .map((d) => ({ id: d.id, content: d.content!, url: d.url!, isNew: true }));

    if (unchunkedNew.length > 0) {
      console.log(`\nFound ${unchunkedNew.length} previously-saved documents with no chunks — will process them.`);
      newDocs.push(...unchunkedNew);
    }

    console.log(`\nTotal documents to process: ${newDocs.length}`);

    if (newDocs.length === 0) {
      await db
        .update(kbIngestionRunsTable)
        .set({
          completedAt: new Date(),
          docsCrawled: totalDocsCrawled,
          docsIngested: 0,
          chunksCreated: 0,
          status: "completed",
        })
        .where(eq(kbIngestionRunsTable.id, runId));
      console.log("\nNo new documents to process. Ingestion complete.");
      process.exit(0);
    }

    console.log("\nStep 3: Generating embeddings and chunking...");
    const docChunksMap = new Map<number, Array<{ id: number; content: string }>>();
    let totalChunksCreated = 0;

    for (const doc of newDocs) {
      console.log(`  Processing: ${doc.url}`);
      const chunkIds = await processChunks(doc.id, doc.content, doc.url);
      if (chunkIds.length > 0) {
        const chunks = await db
          .select({ id: kbChunksTable.id, content: kbChunksTable.content })
          .from(kbChunksTable)
          .where(inArray(kbChunksTable.id, chunkIds));
        docChunksMap.set(doc.id, chunks);
        totalChunksCreated += chunkIds.length;
        console.log(`    Created ${chunkIds.length} chunks`);
      }
    }

    console.log("\nStep 4: Extracting entities and relationships...");
    const extractionResults = await logStage("graph.extract", () => extractEntitiesFromDocuments(newDocs), { documents: newDocs.length });

    console.log("\nStep 5: Building knowledge graph...");
    const currentRunNodeMap = new Map<string, number>();

    for (const [docId, extraction] of extractionResults) {
      if (extraction.entities.length === 0) continue;

      const nodeMap = await mergeGraphNodes(extraction.entities);
      for (const [name, id] of nodeMap) {
        currentRunNodeMap.set(name, id);
      }

      const edges = extraction.relationships
        .map((r) => {
          const fromId = nodeMap.get(r.subject);
          const toId = nodeMap.get(r.object);
          if (!fromId || !toId) return null;
          return { fromNodeId: fromId, toNodeId: toId, relationship: r.predicate };
        })
        .filter((e): e is NonNullable<typeof e> => e !== null);

      await insertEdgesForDocument(edges, docId);
      console.log(`  Doc ${docId}: ${nodeMap.size} nodes, ${edges.length} edges`);
    }

    console.log("\nStep 6: Linking chunks to entities (all known entities)...");
    const allNodeMap = await loadAllKnownNodes();
    console.log(`  Loaded ${allNodeMap.size} total nodes from knowledge graph`);

    for (const [docId, chunks] of docChunksMap) {
      if (chunks.length > 0 && allNodeMap.size > 0) {
        await linkChunksToEntities(chunks, allNodeMap);
        console.log(`  Linked chunks for doc ${docId}`);
      }
    }

    const [docCount] = await db.select({ count: sql<number>`count(*)` }).from(kbDocumentsTable);
    const [chunkCount] = await db.select({ count: sql<number>`count(*)` }).from(kbChunksTable);
    const [nodeCount] = await db.select({ count: sql<number>`count(*)` }).from(kbGraphNodesTable);
    const [edgeCount] = await db.select({ count: sql<number>`count(*)` }).from(kbGraphEdgesTable);

    await db
      .update(kbIngestionRunsTable)
      .set({
        completedAt: new Date(),
        docsCrawled: totalDocsCrawled,
        docsIngested: newDocs.length,
        chunksCreated: totalChunksCreated,
        status: "completed",
      })
      .where(eq(kbIngestionRunsTable.id, runId));

    console.log("\n=== Ingestion Complete ===");
    console.log(`Documents: ${docCount.count}`);
    console.log(`Chunks:    ${chunkCount.count}`);
    console.log(`Nodes:     ${nodeCount.count}`);
    console.log(`Edges:     ${edgeCount.count}`);
    console.log(`Finished:  ${new Date().toISOString()}`);
    process.exit(0);
  } catch (err) {
    await db
      .update(kbIngestionRunsTable)
      .set({ completedAt: new Date(), status: "failed" })
      .where(eq(kbIngestionRunsTable.id, runId));
    throw err;
  }
}

logCliRun("scripts.ingest", main).catch((err) => {
  console.error("Ingestion failed:", err);
  process.exit(1);
});
