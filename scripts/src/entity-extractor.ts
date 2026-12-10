import { logEvent, safeError, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { createLoggedMessage } from "@workspace/integrations-anthropic-ai/observability";
import { anthropic, resolveModel, runBackgroundClaudeCall } from "@workspace/integrations-anthropic-ai";
import { batchProcess } from "@workspace/integrations-anthropic-ai/batch";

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

export async function extractEntitiesFromDocuments(
  documents: Array<{ id: number; content: string; url: string }>
): Promise<Map<number, ExtractionResult>> {
  const results = new Map<number, ExtractionResult>();

  await batchProcess(
    documents,
    async (doc) => {
      try {
        const message = await withLogContext({ documentId: doc.id }, () =>
          runBackgroundClaudeCall(() => createLoggedMessage("script.ingestion.extract_entities", () => anthropic, {
              model: resolveModel("claude-haiku-4-5"),
              max_tokens: 2048,
              system: SYSTEM_PROMPT,
              messages: [
                { role: "user", content: USER_PROMPT_TEMPLATE(doc.content) },
              ],
          })),
        );

        const block = message.content[0];
        if (block.type !== "text") {
          results.set(doc.id, { entities: [], relationships: [] });
          return;
        }

        const raw = block.text.trim();
        const jsonMatch = raw.match(/\{[\s\S]*\}/);
        if (!jsonMatch) {
          logEvent("warn", "ingestion.entity_extraction.invalid_output", { documentId: doc.id, reason: "missing_json" });
          results.set(doc.id, { entities: [], relationships: [] });
          return;
        }

        const parsed = JSON.parse(jsonMatch[0]) as ExtractionResult;
        const entities = (parsed.entities ?? []).filter(
          (e) => e.name && e.type && e.description
        );
        const relationships = (parsed.relationships ?? []).filter(
          (r) => r.subject && r.predicate && r.object
        );

        results.set(doc.id, { entities, relationships });
        logEvent("info", "ingestion.entity_extraction.finished", { documentId: doc.id, entities: entities.length, relationships: relationships.length });
      } catch (err) {
        logEvent("warn", "ingestion.entity_extraction.failed", { documentId: doc.id, ...safeError(err) });
        results.set(doc.id, { entities: [], relationships: [] });
      }
    },
    { concurrency: 1, retries: 0 }
  );

  return results;
}
