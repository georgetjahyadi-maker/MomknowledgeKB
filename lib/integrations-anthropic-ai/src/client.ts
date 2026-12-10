import { createObservedAnthropic } from "./observability.js";
import { logEvent } from "./log-context.js";

const baseURL = process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL?.trim();
if (!baseURL) {
  logEvent("error", "anthropic.client.configuration_error", { client: "integration" });
  throw new Error(
    "AI_INTEGRATIONS_ANTHROPIC_BASE_URL must be set. Did you forget to provision the Anthropic AI integration?",
  );
}

const apiKey = process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY?.trim() || null;
const authToken = process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN?.trim() || null;

if (!apiKey && !authToken) {
  logEvent("error", "anthropic.client.configuration_error", { client: "integration" });
  throw new Error(
    "AI_INTEGRATIONS_ANTHROPIC_API_KEY or AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN must be set. Did you forget to provision the Anthropic AI integration?",
  );
}

export const anthropic = createObservedAnthropic({
  apiKey,
  authToken,
  baseURL,
  // One retry owner: the SDK handles retryable statuses and Retry-After.
  maxRetries: 5,
});
