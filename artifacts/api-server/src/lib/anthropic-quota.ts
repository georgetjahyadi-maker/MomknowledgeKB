import { logContext } from "@workspace/integrations-anthropic-ai/log-context";
import { logger } from "./logger.js";
import {
  KB_RETRY_AFTER_SECONDS,
  type KbHeaderBag,
  isKbRateLimitError,
  kbRetryAfterSeconds,
  parseKbRetryAfterMs,
  readKbHeader,
} from "./kb-request-queue.js";

export const KB_QUERY_MAX_ATTEMPTS = 4;
export const KB_QUERY_DEADLINE_MS = 45_000;
export const KB_QUERY_BASE_BACKOFF_MS = 1_000;
export const KB_QUERY_MAX_BACKOFF_MS = 15_000;
export const KB_QUERY_MIN_ATTEMPT_BUDGET_MS = 2_000;

const SAFE_QUOTA_HEADER_NAMES = [
  "retry-after",
  "retry-after-ms",
  "request-id",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-reset",
  "x-ratelimit-limit-requests",
  "x-ratelimit-remaining-requests",
  "x-ratelimit-reset-requests",
  "x-ratelimit-limit-tokens",
  "x-ratelimit-remaining-tokens",
  "x-ratelimit-reset-tokens",
  "anthropic-ratelimit-requests-limit",
  "anthropic-ratelimit-requests-remaining",
  "anthropic-ratelimit-requests-reset",
  "anthropic-ratelimit-tokens-limit",
  "anthropic-ratelimit-tokens-remaining",
  "anthropic-ratelimit-tokens-reset",
  "anthropic-ratelimit-input-tokens-limit",
  "anthropic-ratelimit-input-tokens-remaining",
  "anthropic-ratelimit-input-tokens-reset",
  "anthropic-ratelimit-output-tokens-limit",
  "anthropic-ratelimit-output-tokens-remaining",
  "anthropic-ratelimit-output-tokens-reset",
] as const;

export function extractSafeQuotaHeaders(headers: KbHeaderBag | undefined): Record<string, string> {
  const safe: Record<string, string> = {};
  if (!headers) return safe;
  for (const name of SAFE_QUOTA_HEADER_NAMES) {
    const value = readKbHeader(headers, name)?.trim();
    if (value) safe[name] = value.slice(0, 128);
  }
  return safe;
}

export class QuotaCooldownError extends Error {
  readonly status = 429;
  readonly headers: Record<string, string>;

  constructor(retryAfterSeconds: number, message = "Upstream quota cooldown exceeds request deadline") {
    super(message);
    this.name = "QuotaCooldownError";
    this.headers = { "retry-after": String(Math.max(1, Math.ceil(retryAfterSeconds))) };
  }
}

let sharedCooldownUntilMs = 0;

export function getAnthropicCooldownRemainingMs(now = Date.now()): number {
  return Math.max(0, sharedCooldownUntilMs - now);
}

export function recordAnthropicCooldown(
  headers: KbHeaderBag | undefined,
  fallbackDelayMs = 0,
  now = Date.now(),
): number {
  const delayMs = Math.max(0, parseKbRetryAfterMs(headers, now) ?? fallbackDelayMs);
  if (delayMs > 0) {
    sharedCooldownUntilMs = Math.max(sharedCooldownUntilMs, now + delayMs);
  }
  return delayMs;
}

export function resetAnthropicCooldown(): void {
  sharedCooldownUntilMs = 0;
}

function createAbortError(): DOMException {
  return new DOMException("Request cancelled", "AbortError");
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError());
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(createAbortError()); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RunWithAnthropicRetryOptions {
  model: string;
  operation: string;
  maxAttempts?: number;
  deadlineMs?: number;
  deadlineAt?: number;
  perAttemptTimeoutMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  minAttemptBudgetMs?: number;
  signal?: AbortSignal;
  log?: { warn?: (obj: Record<string, unknown>, msg: string) => void };
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
}

function logWarn(
  log: { warn?: (obj: Record<string, unknown>, msg: string) => void } | undefined,
  payload: Record<string, unknown>,
  message: string,
): void {
  const fields = { ...logContext(), ...payload };
  if (typeof log?.warn === "function") log.warn(fields, message);
  else logger.warn(fields, message);
}

export async function runWithAnthropicRetry<T>(
  work: (ctx: { attempt: number; timeoutMs: number; signal?: AbortSignal }) => Promise<T>,
  options: RunWithAnthropicRetryOptions,
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? KB_QUERY_MAX_ATTEMPTS;
  const baseBackoffMs = options.baseBackoffMs ?? KB_QUERY_BASE_BACKOFF_MS;
  const maxBackoffMs = options.maxBackoffMs ?? KB_QUERY_MAX_BACKOFF_MS;
  const minAttemptBudgetMs = options.minAttemptBudgetMs ?? KB_QUERY_MIN_ATTEMPT_BUDGET_MS;
  const perAttemptTimeoutMs = options.perAttemptTimeoutMs ?? 60_000;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? abortableSleep;
  const random = options.random ?? (() => Math.random());
  const deadlineAt = options.deadlineAt ?? (now() + (options.deadlineMs ?? KB_QUERY_DEADLINE_MS));

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Wait out any active shared cooldown (re-checking after sleep in case another caller extended it).
    while (true) {
      if (options.signal?.aborted) throw createAbortError();
      const current = now();
      const cooldownMs = getAnthropicCooldownRemainingMs(current);
      if (cooldownMs <= 0) break;
      const remainingMs = deadlineAt - current;
      if (cooldownMs + minAttemptBudgetMs > remainingMs) {
        const retryAfterSeconds = Math.max(1, Math.ceil(cooldownMs / 1000));
        logWarn(
          options.log,
          { operation: options.operation, model: options.model, attempt: attempt - 1, maxAttempts, status: 429, exhaustedReason: "cooldown_exceeds_deadline", retryAfterSeconds },
          "Anthropic quota cooldown exceeds remaining request deadline",
        );
        throw new QuotaCooldownError(retryAfterSeconds);
      }
      await sleep(cooldownMs, options.signal);
    }

    if (options.signal?.aborted) throw createAbortError();
    const remainingForAttempt = deadlineAt - now();
    if (remainingForAttempt < minAttemptBudgetMs) {
      const retryAfterSeconds = Math.ceil(getAnthropicCooldownRemainingMs(now()) / 1000) || KB_RETRY_AFTER_SECONDS;
      throw new QuotaCooldownError(retryAfterSeconds, "Request deadline exceeded before Anthropic attempt");
    }

    try {
      return await work({
        attempt,
        timeoutMs: Math.min(perAttemptTimeoutMs, remainingForAttempt),
        signal: options.signal,
      });
    } catch (err) {
      if (options.signal?.aborted || !isKbRateLimitError(err)) throw err;

      const current = now();
      const quotaHeaders = extractSafeQuotaHeaders(err.headers);
      const upstreamRetryAfterMs = parseKbRetryAfterMs(err.headers, current);
      const expBackoffMs = Math.min(maxBackoffMs, baseBackoffMs * 2 ** (attempt - 1));
      const jitterMs = Math.floor(Math.min(250, expBackoffMs * 0.2) * Math.max(0, Math.min(1, random())));
      const delayMs = upstreamRetryAfterMs ?? Math.min(maxBackoffMs, expBackoffMs + jitterMs);
      recordAnthropicCooldown(err.headers, upstreamRetryAfterMs ?? expBackoffMs, current);

      const remainingDeadlineMs = deadlineAt - current;
      const retryAfterSeconds = kbRetryAfterSeconds(err, current);
      const exhaustedByAttempts = attempt >= maxAttempts;
      const exhaustedByDeadline = !exhaustedByAttempts && (delayMs + minAttemptBudgetMs > remainingDeadlineMs);

      if (exhaustedByAttempts || exhaustedByDeadline) {
        logWarn(
          options.log,
          { operation: options.operation, model: options.model, attempt, maxAttempts, status: 429, exhaustedReason: exhaustedByAttempts ? "max_attempts" : "deadline_exceeded", delayMs, remainingDeadlineMs: Math.max(0, remainingDeadlineMs), retryAfterSeconds, quotaHeaders },
          "Anthropic rate-limit retries exhausted",
        );
        throw err;
      }

      logWarn(
        options.log,
        { operation: options.operation, model: options.model, attempt, maxAttempts, status: 429, delayMs, remainingDeadlineMs, retryAfterSeconds, quotaHeaders },
        "Anthropic rate limit hit; retrying after bounded backoff",
      );
      await sleep(delayMs, options.signal);
    }
  }

  throw new QuotaCooldownError(KB_RETRY_AFTER_SECONDS);
}
