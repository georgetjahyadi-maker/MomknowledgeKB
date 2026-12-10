import type Anthropic from "@anthropic-ai/sdk";
import { createObservedAnthropic } from "@workspace/integrations-anthropic-ai/observability";

let client: Promise<Anthropic> | undefined;

export function getAnthropic(): Promise<Anthropic> {
  client ??= Promise.resolve().then(() => {
    const baseURL = process.env.AI_INTEGRATIONS_ANTHROPIC_BASE_URL?.trim();
    const integrationKey = process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY?.trim() || null;
    const integrationToken = process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN?.trim() || null;
    if (baseURL || integrationKey || integrationToken) {
      if (!baseURL || (!integrationKey && !integrationToken)) {
        throw new Error("Set AI_INTEGRATIONS_ANTHROPIC_BASE_URL and either AI_INTEGRATIONS_ANTHROPIC_API_KEY or AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN");
      }
      return createObservedAnthropic({ baseURL, apiKey: integrationKey, authToken: integrationToken });
    }
    const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) {
      throw new Error("Set ANTHROPIC_API_KEY or configure the Anthropic integration URL and credentials");
    }
    return createObservedAnthropic({ apiKey });
  });
  return client;
}
