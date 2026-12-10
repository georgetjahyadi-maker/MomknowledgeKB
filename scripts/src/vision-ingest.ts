import { logCliRun, logStage } from "@workspace/integrations-anthropic-ai/log-context";
import crypto from "crypto";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbChunkEntitiesTable,
} from "@workspace/db";
import { eq, and, count } from "drizzle-orm";
import { downloadPdf } from "./crawl.js";
import { extractTextViaVision } from "./vision-extractor.js";
import { chunkText } from "./chunker.js";
import { generateEmbedding } from "./embedder.js";
import { extractEntitiesFromDocuments } from "./entity-extractor.js";

const IMAGE_ONLY_PDFS: Array<{ url: string; sourcePageUrl: string }> = [
  {
    url: "https://www.mom.gov.sg/-/media/mom/documents/employment-practices/hr/building-a-stronger-hr-industry.pdf",
    sourcePageUrl:
      "https://www.mom.gov.sg/employment-practices/hr-industry-transformation-advisory-panel",
  },
  {
    url: "https://www.mom.gov.sg/-/media/mom/documents/employment-practices/employers-guide-prevent-ot-pay-disputes-or-claims.pdf",
    sourcePageUrl:
      "https://www.mom.gov.sg/employment-practices/hours-of-work-overtime-and-rest-days",
  },
  {
    url: "https://www.mom.gov.sg/-/media/mom/documents/speeches/2018/1120-infographic-changes-to-the-employment-act-that-you-should-know.pdf",
    sourcePageUrl:
      "https://www.mom.gov.sg/employment-practices/employment-act/amendments-to-the-act",
  },
];

function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function normalizeEntityName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

function derivePdfTitle(url: string): string {
  return url
    .split("/")
    .pop()!
    .replace(/\.pdf$/i, "")
    .replace(/[-_]+/g, " ")
    .replace(/\b\d{4}\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

async function getChunkCount(documentId: number): Promise<number> {
  const [result] = await db
    .select({ n: count(kbChunksTable.id) })
    .from(kbChunksTable)
    .where(eq(kbChunksTable.documentId, documentId));
  return result?.n ?? 0;
}

async function upsertPdfDocument(
  url: string,
  title: string,
  content: string,
  pageCount: number
): Promise<{ id: number; isNew: boolean } | null> {
  if (!content || content.trim().length < 50) return null;

  const contentHash = hashContent(content);

  const existing = await db
    .select({ id: kbDocumentsTable.id, rawContent: kbDocumentsTable.rawContent })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.url, url))
    .limit(1);

  if (existing.length > 0) {
    const existingDoc = existing[0];
    const hasContent = existingDoc.rawContent && existingDoc.rawContent.trim().length > 50;

    if (hasContent) {
      const chunkCount = await getChunkCount(existingDoc.id);
      if (chunkCount > 0) {
        console.log(`    [SKIP] Already ingested with content and ${chunkCount} chunk(s) — skipping`);
        return { id: existingDoc.id, isNew: false };
      }
      console.log(`    [RESUME] Has content but 0 chunks — will re-create chunks`);
    }

    await db
      .update(kbDocumentsTable)
      .set({ title, rawContent: content, contentHash, pageCount, lastCrawledAt: new Date(), updatedAt: new Date() })
      .where(eq(kbDocumentsTable.id, existingDoc.id));

    await db.delete(kbGraphEdgesTable).where(eq(kbGraphEdgesTable.sourceDocumentId, existingDoc.id));
    await db.delete(kbChunksTable).where(eq(kbChunksTable.documentId, existingDoc.id));

    return { id: existingDoc.id, isNew: true };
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
  console.log("=== Vision-Based PDF Ingestion ===");
  console.log(`Processing ${IMAGE_ONLY_PDFS.length} image-only PDFs via Claude Vision API`);
  console.log(`Started at: ${new Date().toISOString()}\n`);

  interface ProcessedDoc {
    id: number;
    content: string;
    url: string;
  }

  const ingestedDocs: ProcessedDoc[] = [];
  const docChunksMap = new Map<number, Array<{ id: number; content: string }>>();

  for (let i = 0; i < IMAGE_ONLY_PDFS.length; i++) {
    const { url, sourcePageUrl } = IMAGE_ONLY_PDFS[i];
    const filename = url.split("/").pop()!;
    console.log(`[${i + 1}/${IMAGE_ONLY_PDFS.length}] ${filename}`);
    console.log(`  Source: ${sourcePageUrl}`);

    const existingDoc = await db
      .select({ id: kbDocumentsTable.id, rawContent: kbDocumentsTable.rawContent })
      .from(kbDocumentsTable)
      .where(eq(kbDocumentsTable.url, url))
      .limit(1);

    if (existingDoc.length > 0 && existingDoc[0].rawContent && existingDoc[0].rawContent.trim().length > 50) {
      const chunkCount = await getChunkCount(existingDoc[0].id);
      if (chunkCount > 0) {
        console.log(`  [SKIP] Already fully ingested (doc id=${existingDoc[0].id}, ${chunkCount} chunks) — skipping download\n`);
        continue;
      }
      console.log(`  [RESUME] Has content but missing chunks — will re-process`);
    }

    console.log(`  Downloading...`);
    const buffer = await downloadPdf(url);
    if (!buffer) {
      console.warn(`  [FAIL] Download failed — skipping`);
      continue;
    }
    console.log(`  Downloaded: ${buffer.length} bytes`);

    console.log(`  Extracting text via Claude Vision...`);
    const extracted = await extractTextViaVision(buffer, url);
    if (!extracted) {
      console.warn(`  [FAIL] Vision extraction returned no content — skipping`);
      continue;
    }

    console.log(`  Extracted: ${extracted.text.length} chars across ${extracted.pageCount} page(s)`);

    const title = derivePdfTitle(url);
    const result = await upsertPdfDocument(url, title, extracted.text, extracted.pageCount);
    if (!result) {
      console.warn(`  [FAIL] Upsert failed (content too short) — skipping`);
      continue;
    }

    if (!result.isNew) {
      console.log(`  [SKIP] Already up to date`);
      continue;
    }

    console.log(`  Stored as doc id=${result.id}`);

    console.log(`  Chunking and embedding...`);
    const chunkIds = await processChunks(result.id, extracted.text, url);
    console.log(`  Created ${chunkIds.length} chunk(s)`);

    if (chunkIds.length > 0) {
      const chunks = await db
        .select({ id: kbChunksTable.id, content: kbChunksTable.content })
        .from(kbChunksTable)
        .where(
          eq(kbChunksTable.documentId, result.id)
        );
      docChunksMap.set(result.id, chunks);
      ingestedDocs.push({ id: result.id, content: extracted.text, url });
    }

    console.log();
  }

  if (ingestedDocs.length === 0) {
    console.log("No new documents were ingested.");
    process.exit(0);
  }

  console.log(`\nStep 2: Extracting entities from ${ingestedDocs.length} new document(s)...`);
  const extractionResults = await logStage("graph.extract", () => extractEntitiesFromDocuments(ingestedDocs), { documents: ingestedDocs.length });

  console.log("\nStep 3: Building knowledge graph...");
  const currentRunNodeMap = new Map<string, number>();

  for (const [docId, extraction] of extractionResults) {
    if (extraction.entities.length === 0) {
      console.log(`  Doc ${docId}: no entities extracted`);
      continue;
    }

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

  console.log("\nStep 4: Linking chunks to known entities...");
  const allNodes = await db
    .select({ id: kbGraphNodesTable.id, name: kbGraphNodesTable.name })
    .from(kbGraphNodesTable);
  const allNodeMap = new Map<string, number>(allNodes.map((n) => [n.name, n.id]));
  console.log(`  Loaded ${allNodeMap.size} total graph nodes`);

  for (const [docId, chunks] of docChunksMap) {
    if (chunks.length > 0) {
      await linkChunksToEntities(chunks, allNodeMap);
      console.log(`  Linked ${chunks.length} chunk(s) for doc ${docId}`);
    }
  }

  console.log("\n=== Vision Ingestion Complete ===");
  console.log(`Documents ingested: ${ingestedDocs.length}`);
  console.log(`Total chunks created: ${[...docChunksMap.values()].reduce((s, c) => s + c.length, 0)}`);
  console.log(`Finished: ${new Date().toISOString()}`);
  process.exit(0);
}

logCliRun("scripts.vision-ingest", main).catch((err) => {
  console.error("Vision ingestion failed:", err);
  process.exit(1);
});
