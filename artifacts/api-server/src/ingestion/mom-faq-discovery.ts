import axios from "axios";
import * as cheerio from "cheerio";
import { assertSafeUrl } from "./ssrf-guard.js";

const MOM_HOSTS = new Set(["www.mom.gov.sg", "mom.gov.sg"]);
const MAX_SITEMAPS = 20;
const MAX_URLS = 10_000;

function allowedMomUrl(value: string, base?: string): URL {
  const url = new URL(value, base);
  if (url.protocol !== "https:" || !MOM_HOSTS.has(url.hostname) ||
      url.username || url.password || (url.port && url.port !== "443")) {
    throw new Error("FAQ discovery only allows public HTTPS MOM URLs");
  }
  return url;
}

export function isMomFaqLandingPage(value: string): boolean {
  try {
    const url = allowedMomUrl(value);
    return /^\/faq\/?$/i.test(url.pathname) && !url.search;
  } catch {
    return false;
  }
}

// Fetch only the public sitemap, not the query-based FAQ menu endpoints.
// Validate each redirect before sending the next request.
export async function fetchMomSitemap(value: string): Promise<string> {
  let url = allowedMomUrl(value);
  for (let redirect = 0; redirect <= 5; redirect++) {
    if (!url.pathname.toLowerCase().endsWith(".xml") || url.search) {
      throw new Error("Unexpected FAQ sitemap URL");
    }
    await assertSafeUrl(url.href);
    const response = await axios.get<string>(url.href, {
      responseType: "text",
      timeout: 20_000,
      maxRedirects: 0,
      maxContentLength: 5 * 1024 * 1024,
      validateStatus: () => true,
    });
    if (response.status >= 300 && response.status < 400 && response.headers.location) {
      url = allowedMomUrl(String(response.headers.location), url.href);
      continue;
    }
    if (response.status !== 200 || typeof response.data !== "string") {
      throw new Error(`FAQ sitemap returned HTTP ${response.status}`);
    }
    return response.data;
  }
  throw new Error("Too many FAQ sitemap redirects");
}

export interface FaqListing {
  url: string;
  title: string;
}

export async function discoverMomFaqUrls(
  startUrl: string,
  fetchXml: (url: string) => Promise<string> = fetchMomSitemap,
): Promise<FaqListing[]> {
  if (!isMomFaqLandingPage(startUrl)) {
    throw new Error("FAQ discovery requires the MOM FAQ landing URL");
  }
  const origin = new URL(startUrl).origin;
  const queue = [`${origin}/sitemap.xml`];
  const visited = new Set<string>();
  const found = new Map<string, FaqListing>();
  while (queue.length) {
    const url = queue.shift()!;
    if (visited.has(url)) continue;
    if (visited.size >= MAX_SITEMAPS) throw new Error("FAQ sitemap limit reached; discovery is incomplete");
    visited.add(url);
    const xml = await fetchXml(url);
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("Unsupported FAQ sitemap XML declarations");
    const $ = cheerio.load(xml, { xmlMode: true });
    if ($("sitemapindex").length) {
      const before = queue.length;
      $("sitemap > loc").each((_, element) => {
        const entry = allowedMomUrl($(element).text().trim(), url);
        // The index also lists unrelated ministry sections; follow FAQ indexes only.
        if (/faq[^/]*\.xml$/i.test(entry.pathname) && !entry.search) {
          queue.push(entry.href);
        }
      });
      if (queue.length === before) throw new Error("MOM sitemap contains no FAQ index; discovery is incomplete");
    } else if ($("urlset").length) {
      $("url > loc").each((_, element) => {
        const entry = allowedMomUrl($(element).text().trim(), url);
        if (!entry.pathname.toLowerCase().startsWith("/faq/")) return;
        // Canonicalize the apex/www aliases to the source hostname for ingestion.
        entry.host = new URL(origin).host;
        entry.search = "";
        entry.hash = "";
        entry.pathname = entry.pathname.replace(/\/+$/, "");
        if (entry.pathname.toLowerCase() === "/faq") return;
        const slug = entry.pathname.split("/").pop() ?? "";
        const label = decodeURIComponent(slug).replace(/-/g, " ");
        found.set(entry.href, { url: entry.href, title: label });
        if (found.size > MAX_URLS) throw new Error("FAQ URL limit reached; discovery is incomplete");
      });
    } else {
      throw new Error("MOM sitemap format changed; discovery is incomplete");
    }
  }
  if (!found.size) throw new Error("No FAQ URLs found in MOM's sitemap; discovery is incomplete");
  return [...found.values()];
}
