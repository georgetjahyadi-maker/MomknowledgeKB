import { setTimeout as sleep } from "node:timers/promises";
import type {
  Message,
  MessageCreateParamsNonStreaming,
  Tool,
} from "@anthropic-ai/sdk/resources/messages";
import { createLoggedMessage } from "@workspace/integrations-anthropic-ai/observability";
import { logEvent, safeError } from "@workspace/integrations-anthropic-ai/log-context";
import { getAnthropic } from "./anthropic.js";

const toolName = "submit_result";
const maxRateLimitRetries = 3;
const maxCooldownMs = 30_000;

function responseStatus(error: unknown): number | undefined {
  if (
    error &&
    typeof error === "object" &&
    "status" in error &&
    typeof error.status === "number"
  ) {
    return error.status;
  }
  return undefined;
}

function cooldown(error: unknown, retry: number): number {
  const headers =
    error && typeof error === "object" && "headers" in error
      ? error.headers
      : undefined;
  if (headers instanceof Headers) {
    const rawMs = headers.get("retry-after-ms");
    if (
      rawMs !== null &&
      Number.isFinite(Number(rawMs)) &&
      Number(rawMs) >= 0
    ) {
      return Math.ceil(Number(rawMs));
    }
    const raw = headers.get("retry-after")?.trim();
    if (raw) {
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds >= 0)
        return Math.ceil(seconds * 1000);
      const date = Date.parse(raw);
      if (Number.isFinite(date)) return Math.max(0, date - Date.now());
    }
  }
  return 1000 * 2 ** retry;
}

function messageValue(message: Message): unknown {
  if (message.stop_reason === "tool_use" || message.stop_reason === "end_turn") {
    const tool = message.content.find(
      (block) => block.type === "tool_use" && block.name === toolName,
    );
    if (tool?.type === "tool_use") return tool.input;
  }
  if (message.stop_reason !== "end_turn") {
    throw new Error(
      `Anthropic response stopped with reason: ${message.stop_reason}`,
    );
  }
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("")
    .trim();
  const fenced = /^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i.exec(
    text,
  );
  try {
    return JSON.parse(fenced?.[1] ?? text) as unknown;
  } catch {
    throw new Error("Anthropic response did not contain valid JSON");
  }
}

export async function requestAnthropicJson<T>(
  operation: string,
  params: MessageCreateParamsNonStreaming,
  schema: Tool.InputSchema,
  validate: (value: unknown) => T,
  signal?: AbortSignal,
): Promise<T> {
  const toolParams: MessageCreateParamsNonStreaming = {
    ...params,
    tools: [
      {
        name: toolName,
        description: "Submit the extracted result.",
        input_schema: schema,
      },
    ],
    tool_choice: {
      type: "tool",
      name: toolName,
      disable_parallel_tool_use: true,
    },
  };
  let useTool = true;
  let invalidResults = 0;
  let cooldownRetries = 0;
  let transientRetries = 0;
  let totalCooldownMs = 0;
  for (;;) {
    signal?.throwIfAborted();
    let message: Message;
    try {
      // Handle quota delays here so the SDK cannot retry before Retry-After.
      message = await createLoggedMessage(operation, getAnthropic, useTool ? toolParams : params, {
        signal,
        timeout: 120_000,
        maxRetries: 0,
      });
    } catch (error) {
      const status = responseStatus(error);
      if (
        useTool &&
        status === 400 &&
        error instanceof Error &&
        /\btools?\b|tool_choice|disable_parallel_tool_use/i.test(error.message)
      ) {
        logEvent("warn", "anthropic.retry.scheduled", { operation, reason: "tool_unsupported", status });
        useTool = false;
        continue;
      }
      if (
        (status === 408 ||
          status === 409 ||
          (status !== undefined && status >= 500) ||
          (error instanceof Error && error.name.startsWith("APIConnection"))) &&
        transientRetries < 2
      ) {
        const delayMs = 500 * 2 ** transientRetries++;
        logEvent("warn", "anthropic.retry.scheduled", { operation, reason: "transient_error", delayMs, ...safeError(error) });
        await sleep(delayMs, undefined, { signal });
        continue;
      }
      if (status !== 429 || cooldownRetries === maxRateLimitRetries)
        throw error;
      const delay = cooldown(error, cooldownRetries);
      if (delay + totalCooldownMs > maxCooldownMs) {
        throw new Error(
          `Anthropic quota cooldown exceeds the ${maxCooldownMs / 1000}-second retry budget`,
          { cause: error },
        );
      }
      cooldownRetries++;
      totalCooldownMs += delay;
      logEvent("warn", "anthropic.retry.scheduled", { operation, reason: "rate_limit", status, delayMs: delay });
      await sleep(delay, undefined, { signal });
      continue;
    }
    try {
      return validate(messageValue(message));
    } catch (error) {
      logEvent("warn", "anthropic.result.invalid", { operation, stopReason: message.stop_reason, ...safeError(error) });
      if (invalidResults++ > 0 || message.stop_reason === "refusal")
        throw error;
    }
  }
}
