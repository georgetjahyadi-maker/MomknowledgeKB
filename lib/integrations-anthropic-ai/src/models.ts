/**
 * Resolves logical application model identifiers (e.g. "claude-sonnet-4-6")
 * to optional provider-specific overrides configured via environment variables.
 */
export function resolveModel(model: string): string {
  const overrides: Record<string, string | undefined> = {
    "claude-sonnet-4-6": process.env.LLM_SONNET_MODEL?.trim() || undefined,
    "claude-haiku-4-5": process.env.LLM_HAIKU_MODEL?.trim() || undefined,
  };
  return overrides[model] ?? model;
}
