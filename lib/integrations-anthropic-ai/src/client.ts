import Anthropic from "@anthropic-ai/sdk";

const baseURL = process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL?.trim();
if (!baseURL) {
  throw new Error(
    "AI_INTEGRATIONS_ANTHROPIC_BASE_URL must be set. Did you forget to provision the Anthropic AI integration?",
  );
}

const apiKey = process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY?.trim() || null;
const authToken = process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN?.trim() || null;

if (!apiKey && !authToken) {
  throw new Error(
    "AI_INTEGRATIONS_ANTHROPIC_API_KEY or AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN must be set. Did you forget to provision the Anthropic AI integration?",
  );
}

export const anthropic = new Anthropic({
  apiKey,
  authToken,
  baseURL,
  // One retry owner: the SDK handles retryable statuses and Retry-After.
  maxRetries: 5,
});
