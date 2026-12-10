import { logCliRun, logEvent, safeError, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { createLoggedMessage } from "@workspace/integrations-anthropic-ai/observability";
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
import { eq, and, count } from "drizzle-orm";
import { chunkText } from "./chunker.js";
import { generateEmbedding } from "./embedder.js";
import { anthropic as client, resolveModel, runBackgroundClaudeCall } from "@workspace/integrations-anthropic-ai";

const MISSING_URLS = [
  "https://www.mom.gov.sg/employment-practices/leave/annual-leave/eligibility-and-entitlement",
  "https://www.mom.gov.sg/employment-practices/leave/sick-leave/eligibility-and-entitlement",
  "https://www.mom.gov.sg/employment-practices/leave/sick-leave/medical-reimbursements-and-salary",
  "https://www.mom.gov.sg/employment-practices/leave/maternity-leave/eligibility-and-entitlement",
  "https://www.mom.gov.sg/employment-practices/central-provident-fund/cpf-contributions",
  "https://www.mom.gov.sg/employment-practices/central-provident-fund/what-is-cpf",
  "https://www.mom.gov.sg/employment-practices/skills-training-and-development/skillsfuture",
  "https://www.mom.gov.sg/employment-practices/trade-unions/about-trade-unions",
];

function hashContent(content: string): string {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function normalizeEntityName(name: string): string {
  return name.toLowerCase().replace(/\s+/g, " ").trim();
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

async function fetchPage(url: string): Promise<{ title: string; content: string; lastModified?: string } | null> {
  const headers = {
    "User-Agent": "Mozilla/5.0 (compatible; KnowledgeBaseBot/1.0; +https://replit.com)",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.5",
  };
  try {
    const response = await axios.get(url, {
      headers,
      timeout: 15000,
      maxRedirects: 5,
      validateStatus: (s) => s < 400,
    });
    const $ = cheerio.load(response.data as string);
    const title = $("h1").first().text().trim() || $("title").text().trim() || url;
    const content = extractTextContent($);
    const lastModified = response.headers["last-modified"] as string | undefined;
    return { title, content, lastModified };
  } catch (err) {
    console.error(`  [FAIL] ${url}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

async function upsertDocument(url: string, title: string, content: string, lastModified?: string): Promise<number | null> {
  if (!content || content.trim().length < 50) return null;
  const contentHash = hashContent(content);
  const lastCrawledAt = lastModified ? new Date(lastModified) : new Date();

  const existing = await db
    .select({ id: kbDocumentsTable.id })
    .from(kbDocumentsTable)
    .where(eq(kbDocumentsTable.url, url))
    .limit(1);

  if (existing.length > 0) {
    await db
      .update(kbDocumentsTable)
      .set({ title, rawContent: content, contentHash, lastCrawledAt, updatedAt: new Date() })
      .where(eq(kbDocumentsTable.url, url));
    return existing[0].id;
  }

  const [inserted] = await db
    .insert(kbDocumentsTable)
    .values({ url, title, rawContent: content, contentHash, lastCrawledAt, type: "page" })
    .returning({ id: kbDocumentsTable.id });
  return inserted.id;
}

async function chunkAndEmbed(docId: number, content: string, url: string): Promise<void> {
  await db.delete(kbChunksTable).where(eq(kbChunksTable.documentId, docId));

  const chunks = chunkText(content).filter((c) => c.content && c.content.trim().length > 0);
  for (const { content: text, chunkIndex, sectionHeading } of chunks) {
    const embedding = await generateEmbedding(text);
    await db.insert(kbChunksTable).values({
      documentId: docId,
      content: text,
      chunkIndex,
      embedding,
      sectionHeading: sectionHeading ?? null,
      url,
    });
  }
  console.log(`    → ${chunks.length} chunks embedded`);
}

interface EntityRelation {
  subject: string;
  subjectType: string;
  predicate: string;
  object: string;
  objectType: string;
}

async function extractEntities(docId: number, content: string, url: string): Promise<void> {
  const prompt = `Extract key entities and relationships from this MOM Singapore employment practices page.

URL: ${url}
Content: ${content.slice(0, 3000)}

Return a JSON object with:
- entities: array of {name, type} where type is one of: Policy, Requirement, Topic, Sector, Other
- relations: array of {subject, subjectType, predicate, object, objectType} where predicate is one of: REQUIRES, PART_OF, APPLIES_TO, LINKED_TO, EXEMPTS, SUPERSEDES

Return only valid JSON, no markdown.`;

  const response = await withLogContext({ documentId: docId }, () =>
    runBackgroundClaudeCall(() => createLoggedMessage("script.targeted_ingest.extract_entities", () => client, {
        model: resolveModel("claude-haiku-4-5"),
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
    })),
  );

  const text = response.content[0].type === "text" ? response.content[0].text : "";
  let parsed: { entities: Array<{ name: string; type: string }>; relations: EntityRelation[] };

  try {
    parsed = JSON.parse(text.replace(/```json\n?|\n?```/g, "").trim());
  } catch {
    console.warn(`    [WARN] Could not parse entity JSON`);
    return;
  }

  const nodeMap = new Map<string, number>();

  for (const entity of parsed.entities ?? []) {
    const norm = normalizeEntityName(entity.name);
    if (!norm) continue;

    const existing = await db
      .select({ id: kbGraphNodesTable.id })
      .from(kbGraphNodesTable)
      .where(eq(kbGraphNodesTable.name, norm))
      .limit(1);

    let nodeId: number;
    if (existing.length > 0) {
      nodeId = existing[0].id;
    } else {
      const [inserted] = await db
        .insert(kbGraphNodesTable)
        .values({ name: norm, type: entity.type || "Other" })
        .returning({ id: kbGraphNodesTable.id });
      nodeId = inserted.id;
    }
    nodeMap.set(norm, nodeId);
  }

  for (const rel of parsed.relations ?? []) {
    const fromName = normalizeEntityName(rel.subject);
    const toName = normalizeEntityName(rel.object);
    const fromId = nodeMap.get(fromName);
    const toId = nodeMap.get(toName);
    if (!fromId || !toId || fromId === toId) continue;

    const existingEdge = await db
      .select({ id: kbGraphEdgesTable.id })
      .from(kbGraphEdgesTable)
      .where(
        and(
          eq(kbGraphEdgesTable.fromNodeId, fromId),
          eq(kbGraphEdgesTable.toNodeId, toId),
          eq(kbGraphEdgesTable.relationship, rel.predicate)
        )
      )
      .limit(1);

    if (existingEdge.length === 0) {
      await db.insert(kbGraphEdgesTable).values({
        fromNodeId: fromId,
        toNodeId: toId,
        relationship: rel.predicate,
        sourceDocumentId: docId,
      });
    }
  }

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
        .where(and(eq(kbChunkEntitiesTable.chunkId, chunk.id), eq(kbChunkEntitiesTable.nodeId, nodeId)))
        .limit(1);
      if (existing.length === 0) {
        await db.insert(kbChunkEntitiesTable).values({ chunkId: chunk.id, nodeId });
      }
    }
  }

  console.log(`    → ${nodeMap.size} entities, ${parsed.relations?.length ?? 0} rels`);
}

async function main() {
  console.log("=== Targeted Ingestion of Missing Pages ===");
  console.log(`Processing ${MISSING_URLS.length} URLs\n`);

  for (let i = 0; i < MISSING_URLS.length; i++) {
    const url = MISSING_URLS[i];
    console.log(`[${i + 1}/${MISSING_URLS.length}] ${url.replace("https://www.mom.gov.sg", "")}`);

    const page = await fetchPage(url);
    if (!page) {
      console.log("  Skipped (fetch failed)");
      continue;
    }

    console.log(`  Title: ${page.title} | Content: ${page.content.length} chars`);

    const docId = await upsertDocument(url, page.title, page.content, page.lastModified);
    if (!docId) {
      console.log("  Skipped (content too thin)");
      continue;
    }

    await chunkAndEmbed(docId, page.content, url);
    await extractEntities(docId, page.content, url);

    await new Promise((r) => setTimeout(r, 500));
  }

  const [{ docCount }] = await db.select({ docCount: count() }).from(kbDocumentsTable);
  const [{ chunkCount }] = await db.select({ chunkCount: count() }).from(kbChunksTable);
  const [{ nodeCount }] = await db.select({ nodeCount: count() }).from(kbGraphNodesTable);
  const [{ edgeCount }] = await db.select({ edgeCount: count() }).from(kbGraphEdgesTable);

  console.log("\n=== Done ===");
  console.log(`Total: ${docCount} docs, ${chunkCount} chunks, ${nodeCount} nodes, ${edgeCount} edges`);
}

logCliRun("scripts.targeted-ingest", main).catch(error => {
  logEvent("error", "ingestion.targeted.failed", safeError(error));
});
