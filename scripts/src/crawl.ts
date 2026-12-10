import { logEvent, safeSourceUrl, safeError } from "@workspace/integrations-anthropic-ai/log-context";
import axios from "axios";
import * as cheerio from "cheerio";

const BASE_URL = "https://www.mom.gov.sg";
const START_PATH = "/employment-practices";
const MAX_DEPTH = 4;
const CRAWL_DELAY_MS = 1000;

export interface CrawledPage {
  url: string;
  title: string;
  content: string;
  pdfLinks: string[];
  lastModified?: string;
}

export interface CrawledPdf {
  url: string;
  buffer: Buffer;
}

export function normalizeUrl(url: string, baseUrl: string): string | null {
  try {
    const parsed = new URL(url, baseUrl);
    if (parsed.hostname !== "www.mom.gov.sg") return null;
    parsed.hash = "";
    parsed.search = "";
    return parsed.href;
  } catch {
    return null;
  }
}

function isEmploymentPracticesUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.pathname.startsWith("/employment-practices");
  } catch {
    return false;
  }
}

export function isPdfUrl(url: string): boolean {
  return url.toLowerCase().endsWith(".pdf") || url.toLowerCase().includes(".pdf?");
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

function extractLinks($: cheerio.CheerioAPI, pageUrl: string): { pages: string[]; pdfs: string[] } {
  const pages: string[] = [];
  const pdfs: string[] = [];

  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    if (!href) return;
    const full = normalizeUrl(href, pageUrl);
    if (!full) return;
    if (isPdfUrl(full)) {
      pdfs.push(full);
    } else if (isEmploymentPracticesUrl(full)) {
      pages.push(full);
    }
  });

  return { pages, pdfs };
}

export async function crawlPages(
  onPage: (page: CrawledPage) => Promise<void>,
  onProgress: (current: number, total: number, url: string) => void
): Promise<string[]> {
  const startUrl = `${BASE_URL}${START_PATH}`;
  const visited = new Set<string>();
  const queue: Array<{ url: string; depth: number }> = [{ url: startUrl, depth: 0 }];
  const pdfUrls: string[] = [];
  let processedCount = 0;
  let failures = 0;
  const started = performance.now();
  logEvent("info", "crawl.discovery.started", { sourceUrl: startUrl });

  const headers = {
    "User-Agent": "Mozilla/5.0 (compatible; KnowledgeBaseBot/1.0; +https://replit.com)",
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.5",
  };

  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    const { url, depth } = item;

    if (visited.has(url)) continue;
    visited.add(url);

    onProgress(processedCount, visited.size + queue.length, url);

    try {
      await new Promise((r) => setTimeout(r, CRAWL_DELAY_MS));
      const response = await axios.get(url, {
        headers,
        timeout: 15000,
        maxRedirects: 5,
        validateStatus: (s) => s < 400,
      });

      const contentType = response.headers["content-type"] ?? "";
      if (!contentType.includes("text/html")) continue;

      const $ = cheerio.load(response.data as string);
      const title = $("h1").first().text().trim() || $("title").text().trim() || url;
      const content = extractTextContent($);
      const { pages, pdfs } = extractLinks($, url);
      const lastModified = response.headers["last-modified"];

      for (const pdf of pdfs) {
        if (!pdfUrls.includes(pdf)) pdfUrls.push(pdf);
      }

      if (depth < MAX_DEPTH) {
        for (const pageUrl of pages) {
          if (!visited.has(pageUrl)) {
            queue.push({ url: pageUrl, depth: depth + 1 });
          }
        }
      }

      if (content.length > 100) {
        await onPage({
          url,
          title,
          content,
          pdfLinks: pdfs,
          lastModified,
        });
        processedCount++;
      }
    } catch (err) {
      failures++;
      logEvent("warn", "crawl.page.failed", { sourceUrl: safeSourceUrl(url), depth, ...safeError(err) });
    }
  }

  logEvent("info", "crawl.discovery.finished", { visited: visited.size, pageCount: processedCount, pdfCount: pdfUrls.length, failures, durationMs: Math.round(performance.now() - started) });
  return pdfUrls;
}

export async function downloadPdf(url: string): Promise<Buffer | null> {
  try {
    await new Promise((r) => setTimeout(r, CRAWL_DELAY_MS));
    const response = await axios.get(url, {
      responseType: "arraybuffer",
      timeout: 30000,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; KnowledgeBaseBot/1.0; +https://replit.com)",
      },
    });
    return Buffer.from(response.data as ArrayBuffer);
  } catch (err) {
    logEvent("warn", "crawl.pdf.download_failed", { sourceUrl: safeSourceUrl(url), ...safeError(err) });
    return null;
  }
}
