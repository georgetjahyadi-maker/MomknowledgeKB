import { logEvent, safeError, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { createLoggedMessage } from "@workspace/integrations-anthropic-ai/observability";
import { anthropic, resolveModel, runBackgroundClaudeCall } from "@workspace/integrations-anthropic-ai";
import { isKbRateLimitError } from "../lib/kb-request-queue.js";
import {
  extractSafeQuotaHeaders,
  recordAnthropicCooldown,
} from "../lib/anthropic-quota.js";

export interface ExtractedEntity {
  name: string;
  type: "Topic" | "Policy" | "PassType" | "Requirement" | "Sector" | "Other";
  description: string;
}

export interface ExtractedRelationship {
  subject: string;
  predicate: string;
  object: string;
}

export interface ExtractionResult {
  entities: ExtractedEntity[];
  relationships: ExtractedRelationship[];
}

const SYSTEM_PROMPT = `You are an expert at extracting structured knowledge from Singapore Ministry of Manpower (MOM) employment regulations.

Your task: Extract entities and relationships from the given text chunk.

Entity types:
- Topic: A broad subject area (e.g., "annual leave", "foreign worker levy")
- Policy: A specific regulation or policy (e.g., "retrenchment notification policy")
- PassType: A work pass or permit type (e.g., "employment pass", "s pass", "work permit")
- Requirement: A specific requirement or obligation (e.g., "minimum salary requirement")
- Sector: An industry sector (e.g., "construction", "marine", "process")
- Other: Any other significant concept

All entity names must be lowercase.

Return ONLY valid JSON with no markdown, no commentary, no code blocks.`;

function userPrompt(text: string): string {
  return `Extract entities and relationships from this MOM employment practices text chunk.

TEXT:
${text}

Return JSON in this exact format:
{
  "entities": [
    { "name": "entity name in lowercase", "type": "Topic|Policy|PassType|Requirement|Sector|Other", "description": "One sentence description" }
  ],
  "relationships": [
    { "subject": "entity a", "predicate": "APPLIES_TO|REQUIRES|EXEMPTS|SUPERSEDES|LINKED_TO|PART_OF|RELATED_TO", "object": "entity b" }
  ]
}

Rules:
- Maximum 25 entities, maximum 30 relationships
- All entity names must be lowercase
- Only include entities clearly present in the text
- Use RELATED_TO for sibling or domain-peer concepts (e.g. paternity leave RELATED_TO maternity leave)
- All entity names used in relationships must also be in the entities array`;
}

export async function extractEntities(content: string, docId: number): Promise<ExtractionResult> {
  const model = "claude-haiku-4-5";
  try {
    const message = await withLogContext({ documentId: docId }, () =>
      runBackgroundClaudeCall(() => createLoggedMessage("ingestion.extract_entities", () => anthropic, {
          model: resolveModel(model),
          max_tokens: 2048,
          system: SYSTEM_PROMPT,
          messages: [
            { role: "user", content: userPrompt(content) },
          ],
      })),
    );

    const block = message.content[0];
    if (block.type !== "text") {
      return { entities: [], relationships: [] };
    }

    const raw = block.text.trim();
    const jsonMatch = raw.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      logEvent("warn", "ingestion.entity_extraction.invalid_output", { documentId: docId, reason: "missing_json" });
      return { entities: [], relationships: [] };
    }

    const parsed = JSON.parse(jsonMatch[0]) as ExtractionResult;
    const entities = (parsed.entities ?? [])
      .filter((e) => e.name && e.type && e.description)
      .map((e) => ({ ...e, name: e.name.toLowerCase().trim() }));
    const relationships = (parsed.relationships ?? [])
      .filter((r) => r.subject && r.predicate && r.object)
      .map((r) => ({
        ...r,
        subject: r.subject.toLowerCase().trim(),
        object: r.object.toLowerCase().trim(),
      }));

    return { entities, relationships };
  } catch (err) {
    if (isKbRateLimitError(err)) {
      recordAnthropicCooldown(err.headers);
    }
    logEvent("warn", "ingestion.entity_extraction.failed",
      {
        docId,
        model,
        operation: "ingestion.extractEntities",
        ...(isKbRateLimitError(err)
          ? { status: 429, quotaHeaders: extractSafeQuotaHeaders(err.headers) }
          : safeError(err)),
      },
    );
    return { entities: [], relationships: [] };
  }
}
