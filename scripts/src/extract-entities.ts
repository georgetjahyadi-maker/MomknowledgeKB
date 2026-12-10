import { logCliRun, logEvent, safeError, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { createLoggedMessage } from "@workspace/integrations-anthropic-ai/observability";
import { db } from "@workspace/db";
import {
  kbDocumentsTable,
  kbChunksTable,
  kbGraphNodesTable,
  kbGraphEdgesTable,
  kbChunkEntitiesTable,
} from "@workspace/db";
import { eq, sql, and, notExists } from "drizzle-orm";
import { anthropic, resolveModel, runBackgroundClaudeCall } from "@workspace/integrations-anthropic-ai";

interface ExtractedEntity {
  name: string;
  type: string;
  description: string;
}
interface ExtractedRelationship {
  subject: string;
  predicate: string;
  object: string;
}

function normalizeEntityName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
}

const SYSTEM_PROMPT = `You are an expert at extracting structured knowledge from Singapore Ministry of Manpower (MOM) employment regulations.

Your task: Extract entities and relationships from the given document text.

Entity types:
- Topic: A broad subject area (e.g., "Annual Leave", "Foreign Worker Levy")
- Policy: A specific regulation or policy (e.g., "Retrenchment Notification Policy")
- PassType: A work pass or permit type (e.g., "Employment Pass", "S Pass", "Work Permit")
- Requirement: A specific requirement or obligation (e.g., "Minimum Salary Requirement")
- Sector: An industry sector (e.g., "Construction", "Marine", "Process")
- Other: Any other significant concept

Return ONLY valid JSON with no markdown, no commentary, no code blocks.`;

const USER_PROMPT_TEMPLATE = (text: string) => `Extract entities and relationships from this MOM employment practices text.

TEXT:
${text.substring(0, 3000)}

Return JSON in this exact format:
{
  "entities": [
    { "name": "Entity Name", "type": "Topic|Policy|PassType|Requirement|Sector|Other", "description": "One sentence description" }
  ],
  "relationships": [
    { "subject": "Entity A", "predicate": "APPLIES_TO|REQUIRES|EXEMPTS|SUPERSEDES|LINKED_TO|PART_OF", "object": "Entity B" }
  ]
}

Rules:
- Maximum 15 entities, maximum 20 relationships
- Only include entities clearly present in the text
- Use exact entity names consistently
- All entity names used in relationships must also be in the entities array`;

async function extractForDoc(docId: number, content: string): Promise<{ entities: ExtractedEntity[]; relationships: ExtractedRelationship[] }> {
  const message = await withLogContext({ documentId: docId }, () =>
    runBackgroundClaudeCall(() => createLoggedMessage("script.extract_entities", () => anthropic, {
        model: resolveModel("claude-haiku-4-5"),
        max_tokens: 2048,
        system: SYSTEM_PROMPT,
        messages: [{ role: "user", content: USER_PROMPT_TEMPLATE(content) }],
    })),
  );

  const block = message.content[0];
  if (block.type !== "text") return { entities: [], relationships: [] };

  const raw = block.text.trim();
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return { entities: [], relationships: [] };

  const parsed = JSON.parse(jsonMatch[0]);
  return {
    entities: (parsed.entities ?? []).filter((e: ExtractedEntity) => e.name && e.type && e.description),
    relationships: (parsed.relationships ?? []).filter((r: ExtractedRelationship) => r.subject && r.predicate && r.object),
  };
}

async function mergeGraphNodes(entities: ExtractedEntity[]): Promise<Map<string, number>> {
  const nodeMap = new Map<string, number>();
  for (const entity of entities) {
    const normalized = normalizeEntityName(entity.name);
    const existing = await db
      .select({ id: kbGraphNodesTable.id })
      .from(kbGraphNodesTable)
      .where(eq(kbGraphNodesTable.name, normalized))
      .limit(1);

    if (existing.length > 0) {
      nodeMap.set(normalized, existing[0].id);
    } else {
      const [inserted] = await db
        .insert(kbGraphNodesTable)
        .values({ name: normalized, type: entity.type, description: entity.description })
        .returning({ id: kbGraphNodesTable.id });
      nodeMap.set(normalized, inserted.id);
    }
  }
  return nodeMap;
}

async function saveEdges(
  relationships: ExtractedRelationship[],
  nodeMap: Map<string, number>,
  sourceDocumentId: number
): Promise<void> {
  for (const r of relationships) {
    const fromId = nodeMap.get(normalizeEntityName(r.subject));
    const toId = nodeMap.get(normalizeEntityName(r.object));
    if (!fromId || !toId) continue;

    const existing = await db
      .select({ id: kbGraphEdgesTable.id })
      .from(kbGraphEdgesTable)
      .where(
        and(
          eq(kbGraphEdgesTable.fromNodeId, fromId),
          eq(kbGraphEdgesTable.toNodeId, toId),
          eq(kbGraphEdgesTable.relationship, r.predicate)
        )
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(kbGraphEdgesTable).values({
        fromNodeId: fromId,
        toNodeId: toId,
        relationship: r.predicate,
        sourceDocumentId,
        weight: 1.0,
      });
    }
  }
}

async function linkChunksToEntities(docId: number, nodeMap: Map<string, number>): Promise<void> {
  const chunks = await db
    .select({ id: kbChunksTable.id, content: kbChunksTable.content })
    .from(kbChunksTable)
    .where(eq(kbChunksTable.documentId, docId));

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
  console.log("=== Incremental Entity Extraction ===");
  console.log(`Started at: ${new Date().toISOString()}\n`);

  const docsWithoutEdges = await db
    .select({ id: kbDocumentsTable.id, content: kbDocumentsTable.rawContent, url: kbDocumentsTable.url })
    .from(kbDocumentsTable)
    .where(
      notExists(
        db.select({ id: kbGraphEdgesTable.id })
          .from(kbGraphEdgesTable)
          .where(eq(kbGraphEdgesTable.sourceDocumentId, kbDocumentsTable.id))
      )
    );

  const docs = docsWithoutEdges.filter((d) => d.content);
  console.log(`Found ${docs.length} documents without graph data.\n`);

  if (docs.length === 0) {
    const [nodeCount] = await db.select({ count: sql<number>`count(*)` }).from(kbGraphNodesTable);
    const [edgeCount] = await db.select({ count: sql<number>`count(*)` }).from(kbGraphEdgesTable);
    const [linkCount] = await db.select({ count: sql<number>`count(*)` }).from(kbChunkEntitiesTable);
    console.log("All documents have graph data. Nothing to do.");
    console.log(`Nodes: ${nodeCount.count}, Edges: ${edgeCount.count}, Links: ${linkCount.count}`);
    process.exit(0);
  }

  let processed = 0;
  for (const doc of docs) {
    process.stdout.write(`  [${++processed}/${docs.length}] ${doc.url!.substring(0, 70)} ... `);
    try {
      const { entities, relationships } = await extractForDoc(doc.id, doc.content!);
      if (entities.length === 0) {
        console.log("(no entities)");
        continue;
      }

      const nodeMap = await mergeGraphNodes(entities);
      await saveEdges(relationships, nodeMap, doc.id);
      await linkChunksToEntities(doc.id, nodeMap);

      console.log(`${entities.length} entities, ${relationships.length} rels`);
    } catch (err) {
      logEvent("warn", "ingestion.entity_extraction.failed", { documentId: doc.id, ...safeError(err) });
    }
  }

  const [nodeCount] = await db.select({ count: sql<number>`count(*)` }).from(kbGraphNodesTable);
  const [edgeCount] = await db.select({ count: sql<number>`count(*)` }).from(kbGraphEdgesTable);
  const [linkCount] = await db.select({ count: sql<number>`count(*)` }).from(kbChunkEntitiesTable);

  console.log("\n=== Done ===");
  console.log(`Nodes: ${nodeCount.count}`);
  console.log(`Edges: ${edgeCount.count}`);
  console.log(`Chunk-entity links: ${linkCount.count}`);
  console.log(`Finished: ${new Date().toISOString()}`);
  process.exit(0);
}

logCliRun("scripts.extract-entities", main).catch((err) => {
  console.error("Entity extraction failed:", err);
  process.exit(1);
});
