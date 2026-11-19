// Shared by live chat and the external KB API. These are per-process bounds,
// not an increase to the provider's request/token allowance.
export const KB_MAX_REQUESTS = 100;
export const KB_CONCURRENCY = 10;
export const KB_QUEUE_WAIT_MS = 300_000;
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
      return Promise.reject(new KbCapacityError());
    }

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
        start: () => {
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
        },
      };

      if (this.active < this.concurrency) {
        entry.start();
      } else {
        this.waiting.push(entry);
        signal?.addEventListener("abort", cancel, { once: true });
        timer = setTimeout(() => {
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

export function isKbRateLimitError(
  error: unknown,
): error is { status: 429; headers?: Headers | Record<string, string> } {
  return typeof error === "object" && error !== null &&
    "status" in error && error.status === 429;
}

export function kbRetryAfterSeconds(
  error: { headers?: Headers | Record<string, string> },
): number {
  const headers = error.headers;
  const raw = headers instanceof Headers
    ? headers.get("retry-after")
    : headers?.["retry-after"];
  if (raw?.trim()) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.ceil(seconds);
    const date = Date.parse(raw);
    if (Number.isFinite(date)) return Math.max(0, Math.ceil((date - Date.now()) / 1000));
  }
  return KB_RETRY_AFTER_SECONDS;
}
