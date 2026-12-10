/**
 * Resolves logical application model identifiers (e.g. "claude-sonnet-4-6")
 * to optional provider-specific overrides configured via environment variables.
 */
export function resolveModel(model: string): string {
  switch (model) {
    case "claude-sonnet-4-6":
      return process.env.LLM_SONNET_MODEL?.trim() || model;
    case "claude-haiku-4-5":
      return process.env.LLM_HAIKU_MODEL?.trim() || model;
    default:
      return model;
  }
}
