import { logEvent, safeError } from "@workspace/integrations-anthropic-ai/log-context";
import { createLoggedMessage } from "@workspace/integrations-anthropic-ai/observability";
import { anthropic, resolveModel } from "@workspace/integrations-anthropic-ai";
import { logger } from "../lib/logger.js";
import { isKbRateLimitError } from "../lib/kb-request-queue.js";
import {
  extractSafeQuotaHeaders,
  getAnthropicCooldownRemainingMs,
  recordAnthropicCooldown,
} from "../lib/anthropic-quota.js";

export interface PreprocessResult {
  queries: string[];
  entities: string[];
}

const SYSTEM_PROMPT = `You are a Singapore employment law expert. Given a user query, return a JSON object with:
- "queries": array of 3 SHORT search strings (2-4 words each) using MOM/Employment Act regulatory vocabulary. Each query must be concise and target a single concept so that BM25 full-text search can find matching documents. Do NOT write long sentences — short keyword phrases only.
- "entities": array of 3 key regulatory terms

Examples of good queries: ["paternity leave eligibility", "government-paid paternity leave", "father leave entitlement"]
Examples of bad queries (too long, will fail): ["paternity leave eligibility requirements for fathers employed in Singapore"]

Respond with raw JSON only. No explanation.`;

export async function preprocessQuery(
  query: string,
  timeoutMs = 5000
): Promise<PreprocessResult | null> {
  const model = "claude-haiku-4-5";
  const cooldownMs = getAnthropicCooldownRemainingMs();
  if (cooldownMs > 0) {
    logger.warn(
      { operation: "kb.query.preprocess", model, cooldownMs },
      "Skipping optional query expansion while shared Anthropic quota is cooling down",
    );
    return null;
  }

  try {
    const response = await createLoggedMessage("kb.query.preprocess", () => anthropic, {
      model: resolveModel(model),
      max_tokens: 150,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: query }],
    }, { timeout: timeoutMs, maxRetries: 0 });

    const text =
      response.content[0]?.type === "text" ? response.content[0].text.trim() : "";

    const jsonMatch = text.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;

    const parsed: unknown = JSON.parse(jsonMatch[0]);
    if (typeof parsed !== "object" || parsed === null) return null;

    const obj = parsed as Record<string, unknown>;
    if (!Array.isArray(obj.queries)) return null;

    const queries = (obj.queries as unknown[])
      .filter((q): q is string => typeof q === "string" && q.trim().length > 0)
      .slice(0, 3);

    const entities = Array.isArray(obj.entities)
      ? (obj.entities as unknown[])
          .filter((e): e is string => typeof e === "string" && e.trim().length > 0)
          .slice(0, 4)
      : [];

    if (queries.length === 0) return null;

    return { queries, entities };
  } catch (err) {
    if (isKbRateLimitError(err)) {
      recordAnthropicCooldown(err.headers);
      logger.warn(
        {
          operation: "kb.query.preprocess",
          model,
          status: 429,
          quotaHeaders: extractSafeQuotaHeaders(err.headers),
        },
        "Query expansion rate-limited; skipping expansion",
      );
    } else {
      logEvent("warn", "kb.query.expansion.skipped", { model, ...safeError(err) });
    }
    return null;
  }
}
