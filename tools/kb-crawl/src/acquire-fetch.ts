import { logEvent, safeError, safeSourceUrl } from "@workspace/integrations-anthropic-ai/log-context";
import axios, { type AxiosResponseHeaders, type RawAxiosResponseHeaders } from "axios";
import { setTimeout as sleep } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import { resolvePublicAddresses, SsrfError } from "@workspace/kb-crawl-discovery/ssrf-guard";
import { canonicalUrl } from "./acquire-config.js";
import { parseRobots, userAgent, type RobotsRules } from "./acquire-robots.js";

export type FetchKind = "robots" | "sitemap" | "page" | "asset" | "attachment";
export class RobotsDisallowedError extends Error {}
export interface FetchResult {
  url: URL;
  status: number;
  headers: AxiosResponseHeaders | Partial<RawAxiosResponseHeaders>;
  bytes: Buffer;
}

const MAX_BYTES = 5 * 1024 * 1024;
const RETRY_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504]);
const RETRY_CODES = new Set(["ECONNABORTED", "ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ECONNREFUSED", "ERR_CANCELED"]);
const RETRY_AFTER_CAP = 30_000;
const RETRY_COUNT = 2;

interface OriginState {
  tail: Promise<void>;
  nextRequest: number;
  suspended: boolean;
  lastRequestFinished: number;
}

function retryAfter(value: unknown): number {
  if (typeof value !== "string") return 0;
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isNaN(delay) ? 0 : Math.max(0, delay);
}

export class CrawlFetcher {
  private active = 0;
  private readonly waiting: Array<() => void> = [];
  private readonly origins = new Map<string, OriginState>();
  private readonly robots = new Map<string, Promise<RobotsRules>>();
  private readonly robotsResponses = new Map<string, Promise<FetchResult>>();
  private readonly sitemapResponses = new Map<string, Promise<string>>();

  constructor(
    private readonly scope: (url: URL, kind: FetchKind) => boolean,
    private readonly delayMs: number,
    private readonly signal: AbortSignal,
    private readonly diagnose: (url: string, message: string) => void,
  ) {}

  private acquireSlot(): Promise<void> {
    if (this.active < 4) {
      this.active++;
      return Promise.resolve();
    }
    return new Promise(resolve => this.waiting.push(resolve));
  }

  private async request(url: URL, delayMs: number, kind: FetchKind): Promise<FetchResult> {
    let origin = this.origins.get(url.origin);
    if (!origin) {
      origin = { tail: Promise.resolve(), nextRequest: 0, suspended: false, lastRequestFinished: 0 };
      this.origins.set(url.origin, origin);
    }
    const previous = origin.tail;
    let releaseOrigin!: () => void;
    origin.tail = new Promise(resolve => { releaseOrigin = resolve; });
    await previous;
    try {
      if (origin.suspended) throw new Error("Origin requested a Retry-After beyond the crawl limit");
      await sleep(Math.max(0, Math.max(origin.nextRequest, origin.lastRequestFinished + delayMs) - Date.now()), undefined, { signal: this.signal });
      await this.acquireSlot();
      try {
        const timeout = kind === "attachment" ? 120_000 : 15_000;
        const signal = AbortSignal.any([this.signal, AbortSignal.timeout(timeout)]);
        signal.throwIfAborted();
        const response = await axios.get<Buffer>(url.href, {
          responseType: "arraybuffer",
          maxRedirects: 0,
          maxContentLength: kind === "attachment" ? 20 * 1024 * 1024 : MAX_BYTES,
          timeout,
          signal,
          proxy: false,
          validateStatus: () => true,
          lookup: async (hostname: string) => {
            const addresses = await resolvePublicAddresses(hostname);
            return [addresses];
          },
          // Axios delegates IP literals directly to the socket without a DNS lookup.
          headers: { "User-Agent": userAgent, Accept: "*/*" },
        });
        const wait = RETRY_STATUSES.has(response.status) ? retryAfter(response.headers["retry-after"]) : 0;
        if (wait > RETRY_AFTER_CAP) origin.suspended = true;
        origin.nextRequest = Math.max(origin.nextRequest, Date.now() + wait);
        return { url, status: response.status, headers: response.headers, bytes: Buffer.from(response.data) };
      } finally {
        origin.lastRequestFinished = Date.now();
        origin.nextRequest = Math.max(origin.nextRequest, origin.lastRequestFinished + Math.max(this.delayMs, delayMs));
        const next = this.waiting.shift();
        if (next) next();
        else this.active--;
      }
    } finally {
      releaseOrigin();
    }
  }

  private async retry(url: URL, delayMs: number, kind: FetchKind): Promise<FetchResult> {
    for (let attempt = 0; ; attempt++) {
      const delay = 500 * 2 ** attempt;
      const fields = { sourceUrl: safeSourceUrl(url.href), kind, attempt: attempt + 1, delayMs: delay };
      try {
        const result = await this.request(url, delayMs, kind);
        if (!RETRY_STATUSES.has(result.status) || attempt === RETRY_COUNT ||
            retryAfter(result.headers["retry-after"]) > RETRY_AFTER_CAP) return result;
        logEvent("warn", "crawl.fetch.retry_scheduled", { ...fields, status: result.status });
      } catch (error) {
        if (attempt === RETRY_COUNT || this.signal.aborted || !axios.isAxiosError(error) ||
            !RETRY_CODES.has(error.code ?? "")) throw error;
        logEvent("warn", "crawl.fetch.retry_scheduled", { ...fields, ...safeError(error) });
      }
      await sleep(delay, undefined, { signal: this.signal });
    }
  }

  private robotsResponse(url: URL): Promise<FetchResult> {
    let pending = this.robotsResponses.get(url.origin);
    if (!pending) {
      pending = this.fetch(url, "robots");
      this.robotsResponses.set(url.origin, pending);
    }
    return pending;
  }

  private robotsFor(origin: string): Promise<RobotsRules> {
    let pending = this.robots.get(origin);
    if (!pending) {
      const url = new URL("/robots.txt", origin);
      pending = this.robotsResponse(url).then(response => {
        if (response.status === 404 || response.status === 410) return parseRobots("");
        if (response.status !== 200) throw new Error(`robots.txt returned HTTP ${response.status}`);
        const rules = parseRobots(response.bytes.subarray(0, 512_000).toString("utf8"));
        if (rules.delayMs > RETRY_AFTER_CAP) throw new Error("robots.txt Crawl-delay exceeds the crawl limit");
        return rules;
      }).catch(error => {
        this.diagnose(url.href, error instanceof Error ? error.message : String(error));
        throw new Error(`Could not establish robots.txt rules for ${url.origin}`, { cause: error });
      });
      this.robots.set(origin, pending);
    }
    return pending;
  }

  async fetch(initial: URL, kind: FetchKind): Promise<FetchResult> {
    let url = initial;
    for (let hops = 0; hops <= 5; hops++) {
      if (!this.scope(url, kind)) throw new SsrfError(`Out-of-scope ${kind} URL: ${url.href}`);
      let delayMs = 0;
      if (kind !== "robots") {
        const robots = await this.robotsFor(url.origin);
        if (!robots.allows(url)) throw new RobotsDisallowedError(`robots.txt disallows ${url.href}`);
        delayMs = robots.delayMs;
      }
      const response = await this.retry(url, delayMs, kind);
      const location = response.headers.location;
      if ([301, 302, 303, 307, 308].includes(response.status) && typeof location === "string") {
        const next = new URL(location, url);
        if (url.protocol === "https:" && next.protocol !== "https:") throw new SsrfError("HTTPS redirect downgrade");
        next.hash = "";
        url = kind === "page" ? new URL(canonicalUrl(next)) : next;
        continue;
      }
      return response;
    }
    throw new Error("Too many redirects");
  }

  sitemapText(input: string): Promise<string> {
    let pending = this.sitemapResponses.get(input);
    if (!pending) {
      const url = new URL(input);
      const response = url.pathname === "/robots.txt" ? this.robotsResponse(url) : this.fetch(url, "sitemap");
      pending = response.then(({ status, bytes }) => {
        if (status !== 200) throw new Error(`HTTP ${status}`);
        return (bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes, { maxOutputLength: MAX_BYTES }) : bytes).toString("utf8");
      });
      this.sitemapResponses.set(input, pending);
    }
    return pending;
  }
}
