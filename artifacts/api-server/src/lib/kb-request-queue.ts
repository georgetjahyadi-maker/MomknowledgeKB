import { bindLogContext, logEvent } from "@workspace/integrations-anthropic-ai/log-context";
// Shared by live chat and the external KB API. These are per-process bounds,
// not an increase to the provider's request/token allowance.
export const KB_MAX_REQUESTS = 100;
export const KB_CONCURRENCY = 10;
export const KB_QUEUE_WAIT_MS = 120_000;
export const KB_RETRY_AFTER_SECONDS = 15;

export class KbCapacityError extends Error {
  readonly status = 429;
  readonly headers = { "retry-after": String(KB_RETRY_AFTER_SECONDS) };

  constructor(message = "The knowledge base is busy. Please try again shortly.") {
    super(message);
    this.name = "KbCapacityError";
  }
}

type WaitingRequest = {
  start: () => void;
};

export class KbRequestQueue {
  private active = 0;
  private readonly waiting: WaitingRequest[] = [];

  constructor(
    private readonly concurrency = KB_CONCURRENCY,
    private readonly capacity = KB_MAX_REQUESTS,
    private readonly waitMs = KB_QUEUE_WAIT_MS,
  ) {
    if (concurrency < 1 || capacity < concurrency || waitMs < 1) {
      throw new Error("Invalid KB queue limits");
    }
  }

  get size(): number {
    return this.waiting.length;
  }

  get pending(): number {
    return this.active;
  }

  run<T>(
    work: () => Promise<T>,
    signal?: AbortSignal,
    onQueued?: () => void,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(new DOMException("Request cancelled", "AbortError"));
    }
    if (this.active + this.waiting.length >= this.capacity) {
      logEvent("warn", "kb.queue.rejected", { reason: "capacity", active: this.active, queued: this.size });
      return Promise.reject(new KbCapacityError());
    }

    const queuedAt = performance.now();
    const wasQueued = this.active >= this.concurrency;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
      };
      const removeWaiting = (error: Error) => {
        const index = this.waiting.indexOf(entry);
        if (index === -1) return;
        this.waiting.splice(index, 1);
        cleanup();
        reject(error);
      };
      const cancel = () =>
        removeWaiting(new DOMException("Request cancelled", "AbortError"));
      const entry: WaitingRequest = {
        start: bindLogContext(() => {
          if (wasQueued) logEvent("info", "kb.queue.started", { queueWaitMs: Math.round(performance.now() - queuedAt) });
          cleanup();
          this.active++;
          // A running task retains its slot until it actually stops, even if
          // the caller disconnects. Otherwise abandoned work defeats the bound.
          void Promise.resolve()
            .then(() => {
              signal?.throwIfAborted();
              return work();
            })
            .then(resolve, reject)
            .finally(() => {
              this.active--;
              this.waiting.shift()?.start();
            });
        }),
      };

      if (this.active < this.concurrency) {
        entry.start();
      } else {
        this.waiting.push(entry);
        logEvent("info", "kb.queue.waiting", { active: this.active, queued: this.size });
        signal?.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(() => {
          logEvent("warn", "kb.queue.rejected", { reason: "wait_timeout", queueWaitMs: Math.round(performance.now() - queuedAt) });
          removeWaiting(new KbCapacityError("The KB queue wait timed out. Please try again shortly."));
        }, this.waitMs);
        timer.unref();
        try {
          onQueued?.();
        } catch (error) {
          removeWaiting(error instanceof Error ? error : new Error("Unable to queue request"));
        }
      }
    });
  }
}

export const kbRequestQueue = new KbRequestQueue();

export function runKbRequest<T>(
  work: () => Promise<T>,
  signal?: AbortSignal,
  onQueued?: () => void,
): Promise<T> {
  return kbRequestQueue.run(work, signal, onQueued);
}

export type KbHeaderBag = Headers | Record<string, string | string[] | undefined>;

export function isKbRateLimitError(
  error: unknown,
): error is { status: 429; headers?: KbHeaderBag } {
  return typeof error === "object" && error !== null &&
    "status" in error && error.status === 429;
}

export function readKbHeader(
  headers: KbHeaderBag | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== target || value === undefined) continue;
    return Array.isArray(value) ? value[0] : value;
  }
  return undefined;
}

export function parseKbRetryAfterMs(
  headers: KbHeaderBag | undefined,
  now = Date.now(),
): number | undefined {
  const rawMs = readKbHeader(headers, "retry-after-ms")?.trim();
  if (rawMs) {
    const ms = Number(rawMs);
    if (Number.isFinite(ms) && ms >= 0) return Math.ceil(ms);
  }
  const raw = readKbHeader(headers, "retry-after")?.trim();
  if (raw) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds * 1000);
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, date - now);
  }
  return undefined;
}

export function kbRetryAfterSeconds(
  error: { headers?: KbHeaderBag },
  now = Date.now(),
): number {
  const ms = parseKbRetryAfterMs(error.headers, now);
  return ms !== undefined ? Math.ceil(ms / 1000) : KB_RETRY_AFTER_SECONDS;
}
