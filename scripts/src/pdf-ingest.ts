import { logCliRun, logStage } from "@workspace/integrations-anthropic-ai/log-context";
import crypto from "crypto";
import axios from "axios";
import * as cheerio from "cheerio";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbChunkEntitiesTable,
} from "@workspace/db";
import { eq, inArray, and, isNull } from "drizzle-orm";
import { downloadPdf, normalizeUrl, isPdfUrl } from "./crawl.js";
import { extractPdfText } from "./pdf-extractor.js";
import { chunkText } from "./chunker.js";
import { generateEmbedding } from "./embedder.js";
import { extractEntitiesFromDocuments } from "./entity-extractor.js";

const CRAWL_DELAY_MS = 300;

const HEADERS = {
  "User-Agent": "Mozilla/5.0 (compatible; KnowledgeBaseBot/1.0; +https://replit.com)",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.5",
};

function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function normalizeEntityName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

function derivePdfTitle(url: string, pageTitle?: string): string {
  const filename = url.split("/").pop() ?? "";
  const stem = filename
    .replace(/\.pdf$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\d{4}\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (stem.length > 5) return stem;
  return pageTitle ? `PDF from ${pageTitle}` : "PDF Document";
}

async function fetchPdfLinksFromPage(
  pageUrl: string
): Promise<string[]> {
  try {
    await new Promise((r) => setTimeout(r, CRAWL_DELAY_MS));
    const response = await axios.get(pageUrl, {
      headers: HEADERS,
      timeout: 15000,
      maxRedirects: 5,
      validateStatus: (s) => s < 400,
    });
    const contentType = response.headers["content-type"] ?? "";
    if (!contentType.includes("text/html")) return [];

    const $ = cheerio.load(response.data as string);
    const pdfs: string[] = [];

    $("a[href]").each((_, el) => {
      const href = $(el).attr("href");
      if (!href) return;
      const full = normalizeUrl(href, pageUrl);
      if (full && isPdfUrl(full)) {
        pdfs.push(full);
      }
    });

    return [...new Set(pdfs)];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`  [WARN] Failed to fetch page ${pageUrl}: ${msg}`);
    return [];
  }
}

async function upsertPdfDocument(
  url: string,
  title: string,
  content: string,
  pageCount: number
): Promise<{ id: number; isNew: boolean } | null> {
  if (!content || content.trim().length < 100) return null;

  const contentHash = hashContent(content);

  const existing = await db
    .select({ id: kbDocumentsTable.id, contentHash: kbDocumentsTable.contentHash })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.url, url))
    .limit(1);

  if (existing.length > 0) {
    if (existing[0].contentHash === contentHash) {
      await db
        .update(kbDocumentsTable)
        .set({ lastCrawledAt: new Date(), updatedAt: new Date() })
        .where(eq(kbDocumentsTable.id, existing[0].id));
      return { id: existing[0].id, isNew: false };
    }

    await db
      .update(kbDocumentsTable)
      .set({ title, rawContent: content, contentHash, pageCount, lastCrawledAt: new Date(), updatedAt: new Date() })
      .where(eq(kbDocumentsTable.id, existing[0].id));

    await db.delete(kbGraphEdgesTable).where(eq(kbGraphEdgesTable.sourceDocumentId, existing[0].id));
    await db.delete(kbChunksTable).where(eq(kbChunksTable.documentId, existing[0].id));

    return { id: existing[0].id, isNew: true };
  }

  const [inserted] = await db
    .insert(kbDocumentsTable)
    .values({
      url,
      title,
      type: "pdf",
      rawContent: content,
      contentHash,
      pageCount,
      lastCrawledAt: new Date(),
    })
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
  console.log("=== MOM PDF Ingestion Pipeline ===");
  console.log(`Started at: ${new Date().toISOString()}`);
  console.log("");

  // Step 1: Load all known page URLs from the database
  console.log("Step 1: Loading stored HTML pages from database...");
  const storedPages = await db
    .select({ url: kbDocumentsTable.url, title: kbDocumentsTable.title })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.type, "page"));

  console.log(`  Found ${storedPages.length} HTML pages to scan for PDF links`);

  // Step 2: Load already-ingested PDF URLs to avoid re-processing
  const existingPdfs = await db
    .select({ url: kbDocumentsTable.url })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.type, "pdf"));

  const existingPdfUrls = new Set(existingPdfs.map((p) => p.url));
  console.log(`  Already ingested: ${existingPdfUrls.size} PDFs`);
  console.log("");

  // Step 3: Scan each page for PDF links
  console.log("Step 2: Scanning pages for PDF links...");
  const pdfToSourcePage = new Map<string, string>();

  for (let i = 0; i < storedPages.length; i++) {
    const page = storedPages[i];
    if (!page.url) continue;
    process.stdout.write(`  [${i + 1}/${storedPages.length}] ${page.url.substring(0, 80)}\r`);

    const pdfLinks = await fetchPdfLinksFromPage(page.url);
    for (const pdfUrl of pdfLinks) {
      if (!pdfToSourcePage.has(pdfUrl)) {
        pdfToSourcePage.set(pdfUrl, page.url);
      }
    }
  }

  process.stdout.write("\n");
  const allFoundPdfUrls = Array.from(pdfToSourcePage.keys());
  console.log(`  Found ${allFoundPdfUrls.length} unique PDF links across all pages`);

  const newPdfUrls = allFoundPdfUrls.filter((url) => !existingPdfUrls.has(url));
  const skippedAlready = allFoundPdfUrls.length - newPdfUrls.length;
  console.log(`  New (not yet ingested): ${newPdfUrls.length}`);
  console.log(`  Skipped (already ingested): ${skippedAlready}`);

  if (newPdfUrls.length === 0) {
    console.log("\nNo new PDFs to ingest. Done.");
    process.exit(0);
  }

  // Step 4: Download, extract, and ingest each new PDF
  console.log("\nStep 3: Downloading and processing PDFs...");

  interface ProcessedPdf {
    id: number;
    content: string;
    url: string;
  }

  const ingestedDocs: ProcessedPdf[] = [];
  let failCount = 0;
  let skipCount = 0;

  for (let i = 0; i < newPdfUrls.length; i++) {
    const pdfUrl = newPdfUrls[i];
    const sourcePageUrl = pdfToSourcePage.get(pdfUrl)!;
    const sourcePage = storedPages.find((p) => p.url === sourcePageUrl);

    console.log(`  [${i + 1}/${newPdfUrls.length}] ${pdfUrl}`);
    console.log(`    Source page: ${sourcePageUrl}`);

    const buffer = await downloadPdf(pdfUrl);
    if (!buffer) {
      console.warn(`    [WARN] Download failed — skipping`);
      failCount++;
      continue;
    }

    const extracted = await extractPdfText(buffer);
    if (!extracted || extracted.text.trim().length < 100) {
      console.warn(`    [WARN] Extraction failed or content too short — skipping`);
      failCount++;
      continue;
    }

    const title = derivePdfTitle(pdfUrl, sourcePage?.title ?? undefined);
    console.log(`    Title: ${title}`);
    console.log(`    Pages: ${extracted.pageCount}, Text: ${extracted.text.length} chars`);

    const result = await upsertPdfDocument(pdfUrl, title, extracted.text, extracted.pageCount);
    if (!result) {
      console.warn(`    [WARN] Upsert returned null (content too short) — skipping`);
      failCount++;
      continue;
    }

    if (!result.isNew) {
      console.log(`    [SKIP] Already up to date`);
      skipCount++;
      continue;
    }

    ingestedDocs.push({ id: result.id, content: extracted.text, url: pdfUrl });
    console.log(`    [NEW] doc id=${result.id}`);
  }

  console.log(`\n  Downloaded: ${ingestedDocs.length} new, ${skipCount} unchanged, ${failCount} failed`);

  // Recovery: also pick up any PDFs that were saved to the DB but never chunked
  // (e.g. from a previous run that was interrupted before the embedding step)
  const unchunkedPdfs = await db
    .selectDistinct({
      id: kbDocumentsTable.id,
      content: kbDocumentsTable.rawContent,
      url: kbDocumentsTable.url,
    })
    .from(kbDocumentsTable)
    .leftJoin(kbChunksTable, eq(kbChunksTable.documentId, kbDocumentsTable.id))
    .where(and(eq(kbDocumentsTable.type, "pdf"), isNull(kbChunksTable.id)));

  const unchunkedRecovered = unchunkedPdfs
    .filter((d) => d.content && !ingestedDocs.find((nd) => nd.id === d.id))
    .map((d) => ({ id: d.id, content: d.content!, url: d.url! }));

  const recoveredCount = unchunkedRecovered.length;
  if (recoveredCount > 0) {
    console.log(`\nRecovery: found ${recoveredCount} PDFs saved but not yet embedded — adding to processing queue.`);
    ingestedDocs.push(...unchunkedRecovered);
  }

  if (ingestedDocs.length === 0) {
    console.log("\nNo new PDF content to embed. Done.");
    process.exit(0);
  }

  // Step 5: Chunk and embed
  console.log("\nStep 4: Chunking and embedding PDF content...");
  const docChunksMap = new Map<number, Array<{ id: number; content: string }>>();
  let totalChunksCreated = 0;

  for (const doc of ingestedDocs) {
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

  // Step 6: Entity extraction
  console.log("\nStep 5: Extracting entities and relationships from PDFs...");
  const extractionResults = await logStage("graph.extract", () => extractEntitiesFromDocuments(ingestedDocs), { documents: ingestedDocs.length });

  // Step 7: Build knowledge graph
  console.log("\nStep 6: Building knowledge graph...");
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

  // Step 8: Link chunks to all known entities
  console.log("\nStep 7: Linking chunks to known entities...");
  const allNodeMap = await loadAllKnownNodes();
  console.log(`  Loaded ${allNodeMap.size} total nodes`);

  for (const [docId, chunks] of docChunksMap) {
    if (chunks.length > 0) {
      await linkChunksToEntities(chunks, allNodeMap);
      console.log(`  Linked chunks for doc ${docId}`);
    }
  }

  const newlyIngested = ingestedDocs.length - recoveredCount;
  console.log("\n=== PDF Ingestion Complete ===");
  console.log(`PDFs discovered:        ${allFoundPdfUrls.length} (across ${storedPages.length} pages)`);
  console.log(`PDFs newly ingested:    ${newlyIngested}`);
  console.log(`PDFs recovered (embed): ${recoveredCount}`);
  console.log(`PDFs skipped (current): ${skippedAlready + skipCount}`);
  console.log(`PDFs failed:            ${failCount}`);
  console.log(`Chunks created:         ${totalChunksCreated}`);
  console.log(`Finished: ${new Date().toISOString()}`);
  process.exit(0);
}

logCliRun("scripts.pdf-ingest", main).catch((err) => {
  console.error("PDF ingestion failed:", err);
  process.exit(1);
});
