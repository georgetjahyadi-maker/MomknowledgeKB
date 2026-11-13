const MAX_BATCH_URLS = 25;
const MAX_BATCH_BYTES = 64 * 1024;
export const STREAM_INTERRUPTED = "Connection ended before completion was confirmed. The server may still be processing. Refresh status and pending documents before retrying.";

export interface IngestionRequest {
  urls: string[];
  sourceId?: number;
}

export interface IngestionEvent {
  type: string;
  url?: string;
  message?: string;
  chunkCount?: number;
}

export function createIngestionBatches(urls: string[], sourceId?: number | null): IngestionRequest[] {
  const batches: IngestionRequest[] = [];
  const body = (items: string[]): IngestionRequest => ({
    urls: items,
    ...(sourceId != null ? { sourceId } : {}),
  });
  const size = (items: string[]) => new TextEncoder().encode(JSON.stringify(body(items))).byteLength;
  let current: string[] = [];
  for (const url of urls) {
    if (size([url]) > MAX_BATCH_BYTES) {
      throw new Error("A selected URL is too long to submit. Remove it before starting ingestion.");
    }
    if (current.length && (current.length >= MAX_BATCH_URLS || size([...current, url]) > MAX_BATCH_BYTES)) {
      batches.push(body(current));
      current = [];
    }
    current.push(url);
  }
  if (current.length) batches.push(body(current));
  return batches;
}

export async function readApiError(response: Response, fallback: string): Promise<string> {
  try {
    const data = await response.json();
    if (typeof data?.error === "string" && data.error.trim()) return data.error;
  } catch {
    // A proxy or framework may return HTML. Never expose its parsing error.
  }
  if (response.status === 413) {
    return "Too many URLs were submitted in one request. Submit them in smaller batches.";
  }
  return `${fallback} (HTTP ${response.status}).`;
}

export async function runIngestionBatches(options: {
  urls: string[];
  sourceId?: number | null;
  signal: AbortSignal;
  request: (body: IngestionRequest, signal: AbortSignal) => Promise<Response>;
  onEvent: (event: IngestionEvent) => void;
}): Promise<void> {
  // Build every batch before starting, so invalid input cannot cause a partial submission.
  const batches = createIngestionBatches(options.urls, options.sourceId);
  for (const batch of batches) {
    options.signal.throwIfAborted();
    const response = await options.request(batch, options.signal);
    if (!response.ok) throw new Error(await readApiError(response, "Ingestion request failed"));
    if (!response.headers.get("content-type")?.includes("text/event-stream") || !response.body) {
      await response.body?.cancel();
      throw new Error("The server returned an unexpected response instead of ingestion progress. Refresh status and pending documents before retrying.");
    }
    let completed = false;
    let buffer = "";
    const decoder = new TextDecoder();
    const reader = response.body.getReader();
    function consumeLine(line: string) {
      if (!line.startsWith("data:")) return;
      let event: IngestionEvent;
      try {
        event = JSON.parse(line.slice(5).trim());
        if (!event || typeof event.type !== "string") throw new Error();
      } catch {
        throw new Error(`Invalid ingestion progress response. ${STREAM_INTERRUPTED}`);
      }
      if (event.type === "error") throw new Error(event.message ?? "Ingestion failed");
      if (event.type === "complete") completed = true;
      options.onEvent(event);
    }
    try {
      while (true) {
        options.signal.throwIfAborted();
        const { done, value } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) consumeLine(line.replace(/\r$/, ""));
        if (done) {
          if (buffer.trim()) consumeLine(buffer.replace(/\r$/, ""));
          break;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    // Never submit another batch when a stream closes without confirmation.
    // The server may still own the ingestion lock and be saving this batch.
    if (!completed) throw new Error(STREAM_INTERRUPTED);
  }
}
