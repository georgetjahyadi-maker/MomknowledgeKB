import Anthropic, { APIError, type ClientOptions } from "@anthropic-ai/sdk";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { logEvent, safeError } from "./log-context.js";

type RequestOptions = Parameters<Anthropic["messages"]["create"]>[1];

const payloadLimit = 64 * 1024;
type Call = {
  operation: string;
  model: string;
  id: string;
  attempts: number;
  capture: boolean;
  secrets: string[];
  providerRequestId?: string;
};
const activeCall = new AsyncLocalStorage<Call>();

const quotaHeaders = [
  "retry-after",
  "retry-after-ms",
  "x-should-retry",
  ...["requests", "tokens", "input-tokens", "output-tokens"].flatMap((kind) =>
    ["limit", "remaining", "reset"].map(
      (field) => `anthropic-ratelimit-${kind}-${field}`,
    ),
  ),
  ...["limit", "remaining", "reset"].flatMap((field) => [
    `x-ratelimit-${field}`,
    `x-ratelimit-${field}-requests`,
    `x-ratelimit-${field}-tokens`,
  ]),
];

function configuredSecrets(): string[] {
  return [
    process.env.AI_INTEGRATIONS_ANTHROPIC_API_KEY,
    process.env.AI_INTEGRATIONS_ANTHROPIC_AUTH_TOKEN,
    process.env.ANTHROPIC_API_KEY,
  ]
    .map((value) => value?.trim())
    .filter((value): value is string => !!value);
}

function elapsed(started: number): number {
  return Math.round(performance.now() - started);
}

function payload(value: unknown, secrets: string[], alreadyTruncated = false) {
  let serialized =
    typeof value === "string" ? value : (JSON.stringify(value) ?? "");
  for (const secret of secrets) {
    // Cover both plain text and escaped JSON string values.
    serialized = serialized
      .replaceAll(secret, "[REDACTED]")
      .replaceAll(JSON.stringify(secret).slice(1, -1), "[REDACTED]");
  }
  const bytes = Buffer.from(serialized);
  return {
    text:
      bytes.length > payloadLimit
        ? new TextDecoder().decode(bytes.subarray(0, payloadLimit), {
            stream: true,
          })
        : serialized,
    truncated: alreadyTruncated || bytes.length > payloadLimit,
  };
}

function content(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(content);
  if (!value || typeof value !== "object") return value;
  const block = value as Record<string, unknown>;
  const source = block.source as Record<string, unknown> | undefined;
  if (
    block.type === "image" ||
    (block.type === "document" && source?.type !== "text")
  ) {
    return {
      type: block.type,
      sourceType: source?.type,
      mediaType: source?.media_type,
      ...(source?.type === "base64" && typeof source.data === "string"
        ? { bytes: Buffer.byteLength(source.data, "base64") }
        : {}),
    };
  }
  return {
    type: block.type,
    text: block.text,
    name: block.name,
    input: block.input,
    toolUseId: block.tool_use_id,
    content: content(block.content),
    ...(source?.type === "text"
      ? { source: { type: source.type, text: source.data } }
      : {}),
  };
}

async function logErrorBody(
  response: Response,
  fields: Record<string, unknown>,
  secrets: string[],
): Promise<void> {
  const contentType = response.headers.get("content-type") ?? "";
  if (
    contentType &&
    !/^(text\/|application\/(?:[\w.+-]+\+)?json)/i.test(contentType)
  )
    return;
  const reader = response.clone().body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  const timer = setTimeout(() => {
    truncated = true;
    void reader.cancel().catch(() => {});
  }, 2_000);
  timer.unref();
  try {
    while (bytes <= payloadLimit) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, payloadLimit + 1 - bytes);
      chunks.push(part);
      bytes += part.byteLength;
      truncated = bytes > payloadLimit;
    }
    const decoder = new TextDecoder();
    const text = decoder.decode(Buffer.concat(chunks), { stream: truncated });
    logEvent("warn", "anthropic.attempt.error_payload", {
      ...fields,
      errorPayload: payload(text, secrets, truncated),
    });
  } finally {
    clearTimeout(timer);
    // A cloned response may have another reader owned by the SDK.
    void reader.cancel().catch(() => {});
  }
}

export function createObservedAnthropic(options: ClientOptions): Anthropic {
  const { fetch: fetchImpl, apiKey, authToken, baseURL } = options;
  const endpointHostname = new URL(baseURL || "https://api.anthropic.com")
    .hostname;
  const credentialMode =
    apiKey && authToken ? "api_key_and_token" : authToken ? "token" : "api_key";
  const secrets = [apiKey, authToken].filter(
    (value): value is string => !!value,
  );
  return new Anthropic({
    ...options,
    logLevel: "off",
    fetch: async (input, init) => {
      const call = activeCall.getStore();
      const attempt = call ? ++call.attempts : 1;
      const fields = {
        operation: call?.operation,
        model: call?.model,
        callId: call?.id,
        attempt,
        endpointHostname,
        credentialMode,
      };
      const started = performance.now();
      let response: Response;
      try {
        response = await (fetchImpl ?? globalThis.fetch)(input, init);
      } catch (error) {
        logEvent("warn", "anthropic.attempt.finished", {
          ...fields,
          durationMs: elapsed(started),
          outcome: init?.signal?.aborted ? "aborted" : "connection_error",
          ...safeError(error),
        });
        throw error;
      }
      const providerRequestId =
        response.headers.get("request-id") ??
        response.headers.get("x-request-id") ??
        undefined;
      if (call) call.providerRequestId = providerRequestId;
      const outcome = {
        ...fields,
        providerRequestId,
        status: response.status,
        durationMs: elapsed(started),
        quotaHeaders: Object.fromEntries(
          quotaHeaders.flatMap((name) => {
            const value = response.headers.get(name);
            return value ? [[name, value.slice(0, 128)]] : [];
          }),
        ),
      };
      logEvent(
        response.ok ? "info" : "warn",
        "anthropic.attempt.finished",
        outcome,
      );
      if (!response.ok && call?.capture && response.body) {
        void logErrorBody(response, outcome, [
          ...call.secrets,
          ...secrets,
        ]).catch(() => {});
      }
      return response;
    },
  });
}

function startCall(operation: string, params: Anthropic.MessageCreateParams) {
  const call: Call = {
    operation,
    model: params.model,
    id: randomUUID(),
    attempts: 0,
    capture: process.env.ANTHROPIC_LOG_PAYLOADS === "true",
    secrets: configuredSecrets(),
  };
  logEvent("info", "anthropic.call.started", {
    operation,
    callId: call.id,
    model: params.model,
    streaming: !!params.stream,
    maxTokens: params.max_tokens,
    messageCount: params.messages.length,
    ...(call.capture
      ? {
          requestPayload: payload(
            {
              system: content(params.system),
              messages: params.messages.map((message) => ({
                role: message.role,
                content: content(message.content),
              })),
              tools: params.tools,
              toolChoice: params.tool_choice,
            },
            call.secrets,
          ),
        }
      : {}),
  });
  return call;
}

function finishCall(
  call: Call,
  started: number,
  outcome: string,
  fields: Record<string, unknown> = {},
) {
  logEvent(
    outcome === "success" || outcome === "cancelled" ? "info" : "warn",
    "anthropic.call.finished",
    {
      operation: call.operation,
      model: call.model,
      callId: call.id,
      providerRequestId: call.providerRequestId,
      attempts: call.attempts,
      durationMs: elapsed(started),
      outcome,
      ...fields,
    },
  );
}

function failureOutcome(error: unknown, signal?: AbortSignal | null): string {
  return signal?.aborted ||
    (error instanceof Error &&
      (error.name === "AbortError" ||
        error instanceof Anthropic.APIUserAbortError))
    ? "cancelled"
    : "failed";
}

export async function createLoggedMessage(
  operation: string,
  getClient: () => Anthropic | Promise<Anthropic>,
  params: Anthropic.MessageCreateParamsNonStreaming,
  options?: RequestOptions,
): Promise<Anthropic.Message> {
  const started = performance.now();
  const call = startCall(operation, params);
  return activeCall.run(call, async () => {
    try {
      const response = await (
        await getClient()
      ).messages.create(params, options);
      finishCall(call, started, "success", {
        messageId: response.id,
        stopReason: response.stop_reason,
        usage: response.usage,
        ...(call.capture
          ? {
              responsePayload: payload(content(response.content), call.secrets),
            }
          : {}),
      });
      return response;
    } catch (error) {
      finishCall(
        call,
        started,
        failureOutcome(error, options?.signal),
        safeError(error),
      );
      throw error;
    }
  });
}

export async function* streamLoggedMessage(
  operation: string,
  getClient: () => Anthropic | Promise<Anthropic>,
  params: Anthropic.MessageCreateParamsStreaming,
  options?: RequestOptions,
): AsyncGenerator<Anthropic.RawMessageStreamEvent> {
  const started = performance.now();
  const call = startCall(operation, params);
  const fields: Record<string, unknown> = {};
  let outcome = "cancelled";
  let captured = "";
  let truncated = false;
  let capturedBytes = 0;
  try {
    const stream = await activeCall.run(call, async () =>
      (await getClient()).messages.create(params, options),
    );
    for await (const event of stream) {
      if (event.type === "message_start") {
        fields.messageId = event.message.id;
        fields.usage = event.message.usage;
      }
      if (event.type === "message_delta") {
        fields.stopReason = event.delta.stop_reason;
        fields.usage = { ...(fields.usage as object), ...event.usage };
      }
      if (event.type === "message_stop") outcome = "success";
      if (call.capture && !truncated && event.type === "content_block_delta") {
        const delta = event.delta;
        const piece =
          delta.type === "text_delta"
            ? delta.text
            : delta.type === "input_json_delta"
              ? delta.partial_json
              : "";
        const bytes = Buffer.from(piece);
        if (bytes.length + capturedBytes > payloadLimit) {
          captured += new TextDecoder().decode(
            bytes.subarray(0, payloadLimit - capturedBytes),
            { stream: true },
          );
          truncated = true;
        } else {
          captured += piece;
          capturedBytes += bytes.length;
        }
      }
      yield event;
    }
    if (outcome !== "success" && !stream.controller.signal.aborted)
      outcome = "incomplete";
  } catch (error) {
    outcome = failureOutcome(error, options?.signal);
    Object.assign(fields, safeError(error));
    if (
      call.capture &&
      error instanceof APIError &&
      error.status === undefined &&
      error.error !== undefined
    ) {
      fields.errorPayload = payload(error.error, call.secrets);
    }
    throw error;
  } finally {
    finishCall(call, started, outcome, {
      ...fields,
      ...(call.capture
        ? { responsePayload: payload(captured, call.secrets, truncated) }
        : {}),
    });
  }
}
