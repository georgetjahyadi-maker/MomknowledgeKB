import { bindLogContext } from "./log-context.js";
import pLimit from "p-limit";
import { setTimeout as delay } from "node:timers/promises";

// Per-process protection for document/graph loops, not a provider quota.
// Keep SDK retries inside the slot; do not wrap this with another retry loop.
const limit = pLimit(1);
const GAP_MS = 500;
let nextStartAt = 0;

export function runBackgroundClaudeCall<T>(call: () => Promise<T>): Promise<T> {
  return limit(bindLogContext(async () => {
    const waitMs = nextStartAt - Date.now();
    if (waitMs > 0) await delay(waitMs);
    try {
      return await call();
    } finally {
      // A failed call must also leave a gap before the next queued call.
      nextStartAt = Date.now() + GAP_MS;
    }
  }));
}
