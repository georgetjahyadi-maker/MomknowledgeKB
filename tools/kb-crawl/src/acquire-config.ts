import { isIP } from "node:net";
import type { FetchKind } from "./acquire-fetch.js";

interface Scope {
  origin: string;
  pathPrefixes: string[];
  attachmentPathPrefixes: string[];
  assetPathPrefixes: string[];
}

export interface AcquireConfig {
  seeds: string[];
  sitemapSeeds: string[];
  maxPages: number;
  maxAttachments: number;
  maxDepth: number;
  delayMs: number;
  browser: boolean;
  scopes: Scope[];
}

function object(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`Expected a JSON object for ${name}`);
  return value as Record<string, unknown>;
}

function strings(value: unknown, name: string, max = 100): string[] {
  if (!Array.isArray(value) || value.length > max ||
      value.some(item => typeof item !== "string" || !item || item.length > 2048)) {
    throw new Error(`Expected up to ${max} nonempty strings for ${name}`);
  }
  return value;
}

function integer(value: unknown, name: string, minimum: number, maximum: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Expected an integer from ${minimum} to ${maximum} for ${name}`);
  }
  return value;
}

function validateKeys(value: Record<string, unknown>, keys: string[], name: string): void {
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw new Error(`Unknown ${name} key ${key}`);
  }
}

function prefix(value: string): string {
  if (!value.startsWith("/") || /[%?#\\]/.test(value) || /[\u0000-\u0020]/.test(value) ||
      value.split("/").some(part => part === "." || part === "..")) {
    throw new Error(`Invalid path prefix: ${value}`);
  }
  return value.replace(/\/+$/, "") || "/";
}

function publicHttpUrl(url: URL): boolean {
  return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
    url.hostname.includes(".") && !url.hostname.endsWith(".") &&
    !isIP(url.hostname.replace(/^\[|\]$/g, "")) &&
    !/%(?:00|25|2e|2f|5c)/i.test(url.pathname);
}

export function canonicalUrl(url: URL): string {
  const result = new URL(url);
  result.hash = "";
  const query = result.search.slice(1).split("&");
  const fields = query.filter(field => {
    const key = new URLSearchParams(field).keys().next().value;
    return !key || !/^(?:utm_.+|fbclid|gclid|dclid|msclkid|mc_cid|mc_eid)$/i.test(key);
  });
  if (fields.length !== query.length) result.search = fields.join("&");
  return result.href;
}

export function isAttachment(url: URL): boolean {
  return /\.(?:pdf|docx?|txt|xlsx?|pptx?|odt|ods|odp|rtf|csv|zip)$/i.test(url.pathname);
}

function matchesPath(path: string, paths: string[]): boolean {
  return paths.some(base => base === "/" || path === base || path.startsWith(base + "/"));
}

export function inScope(config: AcquireConfig, url: URL, kind: FetchKind): boolean {
  if (!publicHttpUrl(url) || url.href.length > 2048) return false;
  const scope = config.scopes.find(entry => entry.origin === url.origin);
  if (!scope) return false;
  if (kind === "robots") return url.pathname === "/robots.txt" && !url.search;
  if (kind === "sitemap") return /\.xml(?:\.gz)?$/i.test(url.pathname) && !url.search;
  if (kind === "attachment") return isAttachment(url) && matchesPath(url.pathname, scope.attachmentPathPrefixes);
  if (isAttachment(url)) return false;
  if (kind === "asset") return matchesPath(url.pathname, scope.assetPathPrefixes) ||
    matchesPath(url.pathname, scope.pathPrefixes);
  return matchesPath(url.pathname, scope.pathPrefixes);
}

export function parseConfig(value: unknown): AcquireConfig {
  const data = object(value, "crawl config");
  validateKeys(data, ["version", "seeds", "scopes", "sitemapSeeds", "maxPages", "maxAttachments", "maxDepth", "delayMs", "browser"], "crawl config");
  if (data.version !== 1) throw new Error("Expected crawl config version 1");
  if (!Array.isArray(data.scopes) || !data.scopes.length || data.scopes.length > 20) throw new Error("Expected 1–20 crawl scopes");
  const scopes = data.scopes.map((value, index) => {
    const scope = object(value, `scope ${index + 1}`);
    validateKeys(scope, ["origin", "pathPrefixes", "attachmentPathPrefixes", "assetPathPrefixes"], "scope");
    if (typeof scope.origin !== "string") throw new Error("Expected a crawl scope origin");
    const url = new URL(scope.origin);
    if (scope.origin !== url.origin || !publicHttpUrl(url)) throw new Error(`Invalid scope origin: ${scope.origin}`);
    const pathPrefixes = strings(scope.pathPrefixes, "pathPrefixes").map(prefix);
    if (!pathPrefixes.length) throw new Error("Expected at least one path prefix");
    return {
      origin: url.origin,
      pathPrefixes,
      attachmentPathPrefixes: strings(scope.attachmentPathPrefixes ?? [], "attachmentPathPrefixes").map(prefix),
      assetPathPrefixes: strings(scope.assetPathPrefixes ?? [], "assetPathPrefixes").map(prefix),
    };
  });
  if (new Set(scopes.map(scope => scope.origin)).size !== scopes.length) throw new Error("Duplicate crawl scope origin");
  if (data.browser !== undefined && typeof data.browser !== "boolean") throw new Error("Expected boolean browser setting");
  const config: AcquireConfig = {
    scopes,
    seeds: strings(data.seeds, "seeds").map(input => canonicalUrl(new URL(input))),
    sitemapSeeds: strings(data.sitemapSeeds ?? [], "sitemapSeeds").map(input => canonicalUrl(new URL(input))),
    maxAttachments: integer(data.maxAttachments ?? 100, "maxAttachments", 0, 10_000),
    maxPages: integer(data.maxPages, "maxPages", 1, 10_000),
    maxDepth: integer(data.maxDepth, "maxDepth", 0, 20),
    delayMs: integer(data.delayMs, "delayMs", 1_000, 30_000),
    browser: data.browser === true,
  };
  config.seeds = [...new Set(config.seeds)];
  config.sitemapSeeds = [...new Set(config.sitemapSeeds)];
  if (!config.seeds.length) throw new Error("Expected at least one crawl seed");
  if (config.seeds.length > config.maxPages) throw new Error("Page budget is smaller than the list of required seeds");
  for (const seed of config.seeds) {
    const url = new URL(seed);
    if (!inScope(config, url, "page") || isAttachment(url)) throw new Error(`Out-of-scope page seed: ${seed}`);
  }
  for (const seed of config.sitemapSeeds) {
    if (!config.seeds.includes(seed)) throw new Error(`Sitemap seed must also be a page seed: ${seed}`);
  }
  return config;
}
