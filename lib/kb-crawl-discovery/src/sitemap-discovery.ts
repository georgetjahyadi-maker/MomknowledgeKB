import axios from "axios";
import * as cheerio from "cheerio";
import { gunzipSync } from "node:zlib";
import { assertSafeUrl } from "./ssrf-guard.js";

const MAX_SITEMAPS = 20;
const MAX_URLS = 10_000;
const MAX_BYTES = 5 * 1024 * 1024;

export interface SitemapEntry { url: string; title: string }
export interface SitemapDiscovery {
  entries: SitemapEntry[];
  warnings: string[];
}

function sameSite(value: string, source: URL, base = source.href): URL {
  const url = new URL(value, base);
  if (!["https:", "http:"].includes(url.protocol) ||
      (source.protocol === "https:" && url.protocol !== "https:") ||
      url.hostname.replace(/^www\./, "") !== source.hostname.replace(/^www\./, "") ||
      url.username || url.password || url.port !== source.port) {
    throw new Error("Sitemap URL is outside the selected website");
  }
  return url;
}

export function scopedSitemapUrl(value: string, sourceUrl: string, preserveAddress = false): string | null {
  try {
    const source = new URL(sourceUrl);
    const url = sameSite(value, source);
    const section = source.pathname.replace(/\/+$/, "");
    if (section && url.pathname !== section && !url.pathname.startsWith(section + "/")) return null;
    url.host = source.host;
    url.protocol = source.protocol;
    url.hash = "";
    if (!preserveAddress) {
      url.search = "";
      url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    }
    return url.href;
  } catch { return null; }
}

export async function fetchSitemapText(
  value: string,
  sourceUrl: string,
  signal?: AbortSignal,
): Promise<string> {
  const source = new URL(sourceUrl);
  let url = sameSite(value, source);
  for (let redirect = 0; redirect <= 5; redirect++) {
    await assertSafeUrl(url.href);
    const response = await axios.get<ArrayBuffer>(url.href, {
      responseType: "arraybuffer",
      timeout: 10_000,
      maxRedirects: 0,
      maxContentLength: MAX_BYTES,
      signal,
      validateStatus: () => true,
    });
    if (response.status >= 300 && response.status < 400 && response.headers.location) {
      url = sameSite(String(response.headers.location), source, url.href);
      continue;
    }
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    let bytes = Buffer.from(response.data);
    if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
      bytes = gunzipSync(bytes, { maxOutputLength: MAX_BYTES });
    }
    return bytes.toString("utf8");
  }
  throw new Error("Too many sitemap redirects");
}

export async function discoverSitemapUrls(
  startUrl: string,
  fetchText?: (url: string) => Promise<string>,
  preserveAddresses = false,
): Promise<SitemapDiscovery> {
  const source = new URL(startUrl);
  if (!["https:", "http:"].includes(source.protocol) || source.username || source.password) {
    throw new Error("Sitemap discovery requires a public website URL");
  }
  const signal = AbortSignal.timeout(45_000);
  const load = fetchText ?? (url => fetchSitemapText(url, startUrl, signal));
  const queue: string[] = [];
  const warnings: string[] = [];
  try {
    const robots = await load(`${source.origin}/robots.txt`);
    for (const match of robots.matchAll(/^sitemap:\s*(\S+)/gim)) {
      try { queue.push(sameSite(match[1], source).href); }
      catch { warnings.push("An off-site sitemap declaration was skipped."); }
    }
  } catch {
    // A missing robots file does not preclude the conventional sitemap location.
  }
  if (!queue.length) queue.push(`${source.origin}/sitemap.xml`);
  const visited = new Set<string>();
  const found = new Map<string, SitemapEntry>();
  while (queue.length) {
    const address = queue.shift()!;
    if (visited.has(address)) continue;
    if (visited.size >= MAX_SITEMAPS || signal.aborted) {
      warnings.push("Sitemap discovery reached its request/time limit; coverage is partial.");
      break;
    }
    visited.add(address);
    try {
      const xml = await load(address);
      if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Unsupported XML declarations");
      const $ = cheerio.load(xml, { xmlMode: true });
      if ($("sitemapindex").length) {
        const children: string[] = [];
        $("sitemap > loc").each((_, element) => {
          try { children.push(sameSite($(element).text().trim(), source, address).href); }
          catch { warnings.push("An off-site child sitemap was skipped."); }
        });
        // MOM publishes one sitemap per top-level section. Avoid loading its
        // unrelated FAQ/news indexes for an employment-practices-only scan.
        const section = source.pathname.split("/").filter(Boolean)[0];
        const mom = ["www.mom.gov.sg", "mom.gov.sg"].includes(source.hostname);
        const matching = mom && section
          ? children.filter(url => new URL(url).pathname === `/${section}.xml`) : [];
        queue.push(...(matching.length ? matching : children));
      } else if ($("urlset").length) {
        $("url > loc").each((_, element) => {
          const url = scopedSitemapUrl($(element).text().trim(), startUrl, preserveAddresses);
          if (!url || found.has(url)) return;
          if (found.size >= MAX_URLS) throw new Error("Sitemap URL limit reached; coverage is partial");
          const slug = new URL(url).pathname.split("/").pop() ?? "";
          let title = slug;
          try { title = decodeURIComponent(slug).replace(/-/g, " "); } catch { /* Keep URL label. */ }
          found.set(url, { url, title: title || source.hostname });
        });
      } else {
        throw new Error("Unrecognised sitemap format");
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown error";
      warnings.push(`Could not fully read sitemap ${new URL(address).pathname}: ${reason}. Coverage may be incomplete.`);
    }
    if (found.size >= MAX_URLS) break;
  }
  return { entries: [...found.values()], warnings: [...new Set(warnings)] };
}
