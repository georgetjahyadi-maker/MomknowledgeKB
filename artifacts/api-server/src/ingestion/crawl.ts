import { logEvent, safeError, safeSourceUrl } from "@workspace/integrations-anthropic-ai/log-context";
import axios from "axios";
import * as cheerio from "cheerio";
import { assertSafeUrl } from "./ssrf-guard.js";
import { discoverMomFaqUrls, isMomFaqLandingPage } from "./mom-faq-discovery.js";
import { discoverSitemapUrls, scopedSitemapUrl } from "./sitemap-discovery.js";
import { logger } from "../lib/logger.js";

const CRAWL_DELAY_MS = 500;

export interface CrawledPage {
  url: string;
  title: string;
  content: string;
  pdfLinks: string[];
  lastModified?: string;
}

export interface DiscoveredResource {
  url: string;
  type: "page" | "pdf" | "docx";
  title?: string;
  contentLength?: number;
  alreadyIngested: boolean;
}

export function normalizeUrl(url: string, baseUrl: string, allowedHostname: string): string | null {
  try {
    const parsed = new URL(url, baseUrl);
    if (parsed.hostname !== allowedHostname) return null;
    parsed.hash = "";
    parsed.search = "";
    return parsed.href;
  } catch {
    return null;
  }
}

export function isPdfUrl(url: string): boolean {
  return url.toLowerCase().endsWith(".pdf") || url.toLowerCase().includes(".pdf?");
}

export function isDocxUrl(url: string): boolean {
  const lower = url.toLowerCase();
  return lower.endsWith(".docx") || lower.includes(".docx?") ||
         lower.endsWith(".doc") || lower.includes(".doc?");
}

export function isFileAttachment(url: string): boolean {
  return isPdfUrl(url) || isDocxUrl(url);
}

function extractTextContent($: cheerio.CheerioAPI): string {
  $("script, style, nav, header, footer, .breadcrumb, .pagination, [class*='nav'], [class*='menu'], [class*='sidebar'], [id*='nav'], [id*='menu'], [id*='sidebar'], [id*='header'], [id*='footer']").remove();
  const mainContent = $("main, article, .main-content, #main-content, [role='main'], .content-body, .page-content").first();
  const target = mainContent.length ? mainContent : $("body");
  return target
    .text()
    .replace(/\s+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function extractLinks(
  $: cheerio.CheerioAPI,
  pageUrl: string,
  allowedHostname: string,
  basePath?: string
): { pages: string[]; files: string[] } {
  const pages: string[] = [];
  const files: string[] = [];

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    const full = normalizeUrl(href, pageUrl, allowedHostname);
    if (!full) return;
    if (isFileAttachment(full)) {
      files.push(full);
    } else {
      const parsed = new URL(full);
      if (basePath) {
        if (parsed.pathname.startsWith(basePath)) {
          pages.push(full);
        }
      } else {
        pages.push(full);
      }
    }
  });

  return { pages, files };
}

const httpHeaders = {
  "User-Agent": "Mozilla/5.0 (compatible; KnowledgeBaseBot/1.0; +https://replit.com)",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.5",
};

const MAX_REDIRECTS = 5;
const MAX_HTML_BYTES = 10 * 1024 * 1024;

export async function fetchWebsiteHtml(url: string): Promise<string> {
  let currentUrl = url;

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    await assertSafeUrl(currentUrl);
    const resp = await axios.get<ArrayBuffer>(currentUrl, {
      headers: httpHeaders,
      responseType: "arraybuffer",
      timeout: 15000,
      maxRedirects: 0,
      maxContentLength: MAX_HTML_BYTES,
      validateStatus: () => true,
    });

    if (resp.status >= 300 && resp.status < 400 && resp.headers.location) {
      currentUrl = new URL(String(resp.headers.location), currentUrl).href;
      continue;
    }

    if (resp.status >= 400) {
      throw new Error(`HTML crawl returned HTTP ${resp.status}`);
    }

    const contentType = String(resp.headers["content-type"] ?? "").toLowerCase();
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      throw new Error("HTML crawl did not return HTML");
    }

    const html = Buffer.from(resp.data).toString("utf8");
    logger.info({ hostname: new URL(currentUrl).hostname, htmlBytes: Buffer.byteLength(html) }, "Fetched website HTML");
    return html;
  }

  throw new Error("Too many HTML crawl redirects");
}

async function safeGet(
  url: string,
  options: { responseType?: "arraybuffer"; headers?: Record<string, string>; timeout?: number } = {}
): Promise<import("axios").AxiosResponse | null> {
  let currentUrl = url;

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    await assertSafeUrl(currentUrl);
    const resp = await axios.get(currentUrl, {
      ...options,
      headers: { ...(options.headers ?? httpHeaders) },
      timeout: options.timeout ?? 15000,
      maxRedirects: 0,
      validateStatus: (s) => s < 500,
    });

    if (resp.status >= 300 && resp.status < 400 && resp.headers.location) {
      currentUrl = new URL(resp.headers.location as string, currentUrl).href;
      continue;
    }

    return resp.status < 400 ? resp : null;
  }

  return null;
}

async function safeHead(url: string): Promise<import("axios").AxiosResponse | null> {
  let currentUrl = url;

  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    await assertSafeUrl(currentUrl);
    const resp = await axios.head(currentUrl, {
      headers: httpHeaders,
      timeout: 10000,
      maxRedirects: 0,
      validateStatus: (s) => s < 500,
    }).catch(() => null);

    if (!resp) return null;

    if (resp.status >= 300 && resp.status < 400 && resp.headers.location) {
      currentUrl = new URL(resp.headers.location as string, currentUrl).href;
      continue;
    }

    return resp.status < 400 ? resp : null;
  }

  return null;
}

async function getFileMetadata(url: string): Promise<{ contentLength?: number }> {
  const headResp = await safeHead(url).catch(() => null);
  const raw = headResp ? parseInt(String(headResp.headers["content-length"] ?? "0"), 10) : 0;
  return { contentLength: raw > 0 ? raw : undefined };
}

export async function scanUrl(
  startUrl: string,
  depth: number,
  ingestedUrls: Set<string>,
  onResource?: (resource: DiscoveredResource) => void,
  onInfo?: (message: string) => void,
): Promise<DiscoveredResource[]> {
  const started = performance.now();
  const parsed = new URL(startUrl);
  const allowedHostname = parsed.hostname;
  const basePath = parsed.pathname === "/" ? undefined : parsed.pathname;

  const visited = new Set<string>();
  const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];
  const resources: DiscoveredResource[] = [];
  let initialHtml: string | undefined;

  if (depth > 0 && isMomFaqLandingPage(startUrl)) {
    onInfo?.("Loading the MOM FAQ page and discovering URLs from its official sitemap. No documents are being ingested.");
    const html = await fetchWebsiteHtml(startUrl);
    const $ = cheerio.load(html);
    const entries = await discoverMomFaqUrls(startUrl);
    const root: DiscoveredResource = {
      url: startUrl, type: "page",
      title: $("h1").first().text().trim() || $("title").text().trim() || "MOM FAQ",
      contentLength: Buffer.byteLength(html),
      alreadyIngested: ingestedUrls.has(startUrl),
    };
    resources.push(root);
    onResource?.(root);
    for (const entry of entries) {
      const resource: DiscoveredResource = {
        ...entry, type: "page", alreadyIngested: ingestedUrls.has(entry.url),
      };
      resources.push(resource);
      onResource?.(resource);
    }
    onInfo?.(`Discovered ${entries.length} FAQ URLs from MOM's published sitemap, plus the landing page. Titles are inferred from URLs until ingestion. Review the list before ingesting; sitemap coverage is not a guarantee of every live FAQ. Answer pages are fetched directly as HTML when ingested.`);
    logEvent("info", "crawl.discovery.finished", { sourceUrl: safeSourceUrl(startUrl), mode: "mom_faq", resources: resources.length, durationMs: Math.round(performance.now() - started) });
    return resources;
  }

  if (depth > 0 && !isFileAttachment(startUrl)) {
    onInfo?.("Fetching the starting page and checking published sitemaps for URLs within this website section. No documents are being ingested.");
    initialHtml = await fetchWebsiteHtml(startUrl);
    const discovery = await discoverSitemapUrls(startUrl);
    if (discovery.entries.length) {
      const $ = cheerio.load(initialHtml);
      const candidates = new Map(discovery.entries.map(entry => [entry.url, entry]));
      const canonicalRoot = scopedSitemapUrl(startUrl, startUrl)!;
      candidates.delete(canonicalRoot);
      // Retain directly linked pages and documents that a sitemap may omit.
      const { pages, files } = extractLinks($, startUrl, allowedHostname, basePath);
      for (const value of [...pages, ...files]) {
        const scoped = scopedSitemapUrl(value, startUrl);
        if (!scoped && !isFileAttachment(value)) continue;
        const canonical = scoped ?? value;
        if (canonical === canonicalRoot || candidates.has(canonical)) continue;
        candidates.set(canonical, { url: canonical, title: new URL(canonical).pathname.split("/").pop() || canonical });
      }
      const known = new Set([...ingestedUrls].map(value => scopedSitemapUrl(value, startUrl) ?? value));
      const add = (resource: DiscoveredResource) => { resources.push(resource); onResource?.(resource); };
      add({
        url: startUrl, type: "page", contentLength: Buffer.byteLength(initialHtml),
        title: $("h1").first().text().trim() || $("title").text().trim() || startUrl,
        alreadyIngested: known.has(canonicalRoot),
      });
      for (const entry of candidates.values()) {
        add({ ...entry, type: isPdfUrl(entry.url) ? "pdf" : isDocxUrl(entry.url) ? "docx" : "page",
          alreadyIngested: known.has(scopedSitemapUrl(entry.url, startUrl) ?? entry.url) });
      }
      onInfo?.(`Discovered ${resources.length} URLs from published sitemaps and starting-page links. Sitemap pages stay within the selected section; linked documents may be outside it. Titles are inferred until ingestion. Review before ingesting; this does not guarantee every live URL. ${discovery.warnings.join(" ")}`);
      logEvent("info", "crawl.discovery.finished", { sourceUrl: safeSourceUrl(startUrl), mode: "sitemap", resources: resources.length, warnings: discovery.warnings.length, durationMs: Math.round(performance.now() - started) });
      return resources;
    }
    logEvent("warn", "crawl.discovery.fallback", { sourceUrl: safeSourceUrl(startUrl), warnings: discovery.warnings.length, depth });
    onInfo?.(`No usable sitemap URLs were found for this section. Continuing with HTML link discovery to depth ${depth}; JavaScript-only links may be missed. ${discovery.warnings.join(" ")}`);
  }

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { url, depth: currentDepth } = item;

    if (visited.has(url)) continue;
    visited.add(url);

    try {
      await new Promise((r) => setTimeout(r, CRAWL_DELAY_MS));

      if (isPdfUrl(url)) {
        const { contentLength } = await getFileMetadata(url);
        const resource: DiscoveredResource = {
          url,
          type: "pdf",
          contentLength,
          alreadyIngested: ingestedUrls.has(url),
        };
        resources.push(resource);
        onResource?.(resource);
        continue;
      }

      if (isDocxUrl(url)) {
        const { contentLength } = await getFileMetadata(url);
        const resource: DiscoveredResource = {
          url,
          type: "docx",
          contentLength,
          alreadyIngested: ingestedUrls.has(url),
        };
        resources.push(resource);
        onResource?.(resource);
        continue;
      }

      const html = url === startUrl && initialHtml ? initialHtml : await fetchWebsiteHtml(url);
      const $ = cheerio.load(html);
      const title = $("h1").first().text().trim() || $("title").text().trim() || url;
      const contentLength = Buffer.byteLength(html);

      const resource: DiscoveredResource = {
        url,
        type: "page",
        title,
        contentLength,
        alreadyIngested: ingestedUrls.has(url),
      };
      resources.push(resource);
      onResource?.(resource);

      if (currentDepth < depth) {
        const { pages, files } = extractLinks($, url, allowedHostname, basePath);
        for (const pageUrl of pages) {
          if (!visited.has(pageUrl)) {
            queue.push({ url: pageUrl, depth: currentDepth + 1 });
          }
        }
        for (const fileUrl of files) {
          if (!visited.has(fileUrl)) {
            queue.push({ url: fileUrl, depth: currentDepth + 1 });
          }
        }
      }
    } catch (err) {
      logEvent("warn", "crawl.scan.page_failed", { sourceUrl: safeSourceUrl(url), depth: currentDepth, ...safeError(err) });
    }
  }

  logEvent("info", "crawl.discovery.finished", { sourceUrl: safeSourceUrl(startUrl), mode: "html_links", resources: resources.length, visited: visited.size, durationMs: Math.round(performance.now() - started) });
  return resources;
}

export async function crawlPage(url: string, allowedHostname: string, basePath?: string, onFailure?: (message: string) => void): Promise<{
  page: CrawledPage;
  linkedPages: string[];
  linkedPdfs: string[];
} | null> {
  try {
    const html = await fetchWebsiteHtml(url);
    const $ = cheerio.load(html);
    const title = $("h1").first().text().trim() || $("title").text().trim() || url;
    const content = extractTextContent($);
    const { pages, files } = extractLinks($, url, allowedHostname, basePath);
    const pdfs = files.filter(isPdfUrl);
    return {
      page: { url, title, content, pdfLinks: pdfs },
      linkedPages: pages,
      linkedPdfs: pdfs,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logEvent("warn", "crawl.page.failed", { sourceUrl: safeSourceUrl(url), ...safeError(err) });
    onFailure?.(msg);
    return null;
  }
}

export async function downloadPdf(url: string): Promise<Buffer | null> {
  try {
    await new Promise((r) => setTimeout(r, CRAWL_DELAY_MS));
    const response = await safeGet(url, {
      responseType: "arraybuffer",
      headers: { "User-Agent": "Mozilla/5.0 (compatible; KnowledgeBaseBot/1.0; +https://replit.com)" },
      timeout: 30000,
    });
    if (!response) return null;
    return Buffer.from(response.data as ArrayBuffer);
  } catch (err) {
    logEvent("warn", "crawl.pdf.download_failed", { sourceUrl: safeSourceUrl(url), ...safeError(err) });
    return null;
  }
}
