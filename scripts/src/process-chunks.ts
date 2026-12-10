import { logCliRun, logStage } from "@workspace/integrations-anthropic-ai/log-context";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbChunkEntitiesTable,
} from "@workspace/db";
import { eq, inArray, isNull, sql, and } from "drizzle-orm";
import { chunkText } from "./chunker.js";
import { generateEmbedding } from "./embedder.js";
import { extractEntitiesFromDocuments } from "./entity-extractor.js";

function normalizeEntityName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

async function processChunks(documentId: number, content: string, url: string): Promise<number[]> {
  const chunks = chunkText(content);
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
    const normalizedName = normalizeEntityName(node.name);
    const existing = await db
      .select({ id: kbGraphNodesTable.id })
      .from(kbGraphNodesTable)
      .where(eq(kbGraphNodesTable.name, normalizedName))
      .limit(1);

    if (existing.length > 0) {
      nodeMap.set(normalizedName, existing[0].id);
    } else {
      const [inserted] = await db
        .insert(kbGraphNodesTable)
        .values({ name: normalizedName, type: node.type, description: node.description })
        .returning({ id: kbGraphNodesTable.id });
      nodeMap.set(normalizedName, inserted.id);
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
        eq(kbGraphEdgesTable.fromNodeId, edge.fromNodeId)
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(kbGraphEdgesTable).values({
        fromNodeId: edge.fromNodeId,
        toNodeId: edge.toNodeId,
        relationship: edge.relationship,
        sourceDocumentId,
        weight: 1.0,
      });
    }
  }
}

async function loadAllKnownNodes(): Promise<Map<string, number>> {
  const nodes = await db
    .select({ id: kbGraphNodesTable.id, name: kbGraphNodesTable.name })
    .from(kbGraphNodesTable);
  return new Map(nodes.map((n) => [n.name, n.id]));
}

async function linkChunksToEntities(
  chunks: Array<{ id: number; content: string }>,
  nodeMap: Map<string, number>
): Promise<void> {
  for (const chunk of chunks) {
    const lower = chunk.content.toLowerCase();
    for (const [name, nodeId] of nodeMap) {
      if (!lower.includes(name)) continue;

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
  console.log("=== Processing chunks for existing documents ===");
  console.log(`Started at: ${new Date().toISOString()}\n`);

  const unchunkedDocs = await db
    .selectDistinct({
      id: kbDocumentsTable.id,
      content: kbDocumentsTable.rawContent,
      url: kbDocumentsTable.url,
    })
    .from(kbDocumentsTable)
    .leftJoin(kbChunksTable, eq(kbChunksTable.documentId, kbDocumentsTable.id))
    .where(isNull(kbChunksTable.id));

  const docs = unchunkedDocs.filter((d) => d.content && d.url);
  console.log(`Found ${docs.length} documents with no chunks.\n`);

  if (docs.length === 0) {
    console.log("All documents already have chunks. Nothing to do.");
    process.exit(0);
  }

  console.log("Step 1: Generating embeddings and chunking...");
  const docChunksMap = new Map<number, Array<{ id: number; content: string }>>();
  let totalChunksCreated = 0;

  for (let i = 0; i < docs.length; i++) {
    const doc = docs[i];
    console.log(`  [${i + 1}/${docs.length}] ${doc.url}`);
    const chunkIds = await processChunks(doc.id, doc.content!, doc.url!);
    if (chunkIds.length > 0) {
      const chunks = await db
        .select({ id: kbChunksTable.id, content: kbChunksTable.content })
        .from(kbChunksTable)
        .where(inArray(kbChunksTable.id, chunkIds));
      docChunksMap.set(doc.id, chunks);
      totalChunksCreated += chunkIds.length;
      console.log(`    -> ${chunkIds.length} chunks`);
    }
  }

  console.log(`\nTotal chunks created: ${totalChunksCreated}`);

  console.log("\nStep 2: Extracting entities and relationships...");
  const docsForExtraction = docs.map((d) => ({ id: d.id, content: d.content!, url: d.url!, isNew: true }));
  const extractionResults = await logStage("graph.extract", () => extractEntitiesFromDocuments(docsForExtraction), { documents: docsForExtraction.length });

  console.log("\nStep 3: Building knowledge graph...");
  for (const [docId, extraction] of extractionResults) {
    if (extraction.entities.length === 0) continue;

    const nodeMap = await mergeGraphNodes(extraction.entities);
    const edges = extraction.relationships
      .map((r) => {
        const fromId = nodeMap.get(normalizeEntityName(r.subject));
        const toId = nodeMap.get(normalizeEntityName(r.object));
        if (!fromId || !toId) return null;
        return { fromNodeId: fromId, toNodeId: toId, relationship: r.predicate };
      })
      .filter((e): e is NonNullable<typeof e> => e !== null);

    await insertEdgesForDocument(edges, docId);
    console.log(`  Doc ${docId}: ${nodeMap.size} nodes, ${edges.length} edges`);
  }

  console.log("\nStep 4: Linking chunks to entities...");
  const allNodeMap = await loadAllKnownNodes();
  console.log(`  Loaded ${allNodeMap.size} total nodes`);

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

  console.log("\n=== Processing Complete ===");
  console.log(`Documents: ${docCount.count}`);
  console.log(`Chunks:    ${chunkCount.count}`);
  console.log(`Nodes:     ${nodeCount.count}`);
  console.log(`Edges:     ${edgeCount.count}`);
  console.log(`Finished:  ${new Date().toISOString()}`);

  process.exit(0);
}

logCliRun("scripts.process-chunks", main).catch((err) => {
  console.error("Processing failed:", err);
  process.exit(1);
});
