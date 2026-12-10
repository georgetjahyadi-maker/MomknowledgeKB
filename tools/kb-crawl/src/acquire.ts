import { logEvent, safeSourceUrl, safeError } from "@workspace/integrations-anthropic-ai/log-context";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import * as cheerio from "cheerio";
import { discoverMomFaqUrls, isMomFaqLandingPage } from "@workspace/kb-crawl-discovery/mom-faq-discovery";
import { discoverSitemapUrls } from "@workspace/kb-crawl-discovery/sitemap-discovery";
import { attachmentType, responseCharset } from "./acquire-attachment.js";
import { CrawlBrowser } from "./acquire-browser.js";
import { canonicalUrl, inScope, isAttachment, parseConfig, type AcquireConfig } from "./acquire-config.js";
import { CrawlFetcher, RobotsDisallowedError } from "./acquire-fetch.js";

interface Page {
  url: string;
  file: string;
  rawFile: string;
  sha256: string;
  rawSha256: string;
}

interface Attachment {
  url: string;
  file: string;
  contentType: string;
  sha256: string;

}

interface Diagnostic {
  level: "info" | "warning" | "error";
  url?: string;
  message: string;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function captureLinks(html: string, page: URL, config: AcquireConfig): string[] {
  const $ = cheerio.load(html);
  const base = $("base[href]").first().attr("href");
  let resolutionBase = page;
  if (base) {
    try { resolutionBase = new URL(base, page); } catch { /* Ignore an invalid base. */ }
  }
  const links = new Set<string>();
  $("a[href]").each((_, element) => {
    try {
      const href = $(element).attr("href")?.trim();
      if (!href || href.startsWith("#")) return;
      const url = new URL(href, resolutionBase);
      const canonical = new URL(canonicalUrl(url));
      if (inScope(config, canonical, isAttachment(canonical) ? "attachment" : "page")) links.add(canonical.href);
    } catch { /* Ignore malformed links. */ }
  });
  return [...links];
}

function recordDiagnostic(diagnostics: Diagnostic[], diagnostic: Diagnostic): void {
  diagnostics.push(diagnostic);
  const level = diagnostic.level === "warning" ? "warn" : diagnostic.level;
  const detail = diagnostic.message.replace(/https?:\/\/[^\s"'<>]+/g, url => safeSourceUrl(url) ?? "[URL]");
  logEvent(level, "crawl.diagnostic", { sourceUrl: diagnostic.url && safeSourceUrl(diagnostic.url), detail: detail.slice(0, 512) });
}

async function discover(config: AcquireConfig, fetcher: CrawlFetcher, diagnostics: Diagnostic[]): Promise<string[]> {
  const discoveries = await Promise.all(config.sitemapSeeds.map(async seed => {
    const warnings: Diagnostic[] = [];
    const fetchText = (url: string) => fetcher.sitemapText(url);
    try {
      if (isMomFaqLandingPage(seed)) {
        const entries = await discoverMomFaqUrls(seed, fetchText);
        return { entries, warnings };
      }
      const mom = ["www.mom.gov.sg", "mom.gov.sg"].includes(new URL(seed).hostname);
      const result = await discoverSitemapUrls(seed, fetchText, !mom);
      return { entries: result.entries, warnings: result.warnings.map(message => ({ level: "warning" as const, url: seed, message })) };
    } catch (error) {
      warnings.push({ level: "warning", url: seed, message: reason(error) });
      return { entries: [], warnings };
    }
  }));
  return discoveries.flatMap(result => {
    for (const warning of result.warnings) recordDiagnostic(diagnostics, warning);
    return result.entries.map(entry => entry.url);
  });
}

async function captureAttachments(
  links: Set<string>,
  limit: number,
  directory: string,
  fetcher: CrawlFetcher,
  signal: AbortSignal,
  diagnostics: Diagnostic[],
): Promise<Attachment[]> {
  if (!links.size) return [];
  const attachments = new Map<string, Attachment>();
  await mkdir(join(directory, "attachments"));
  if (links.size > limit) recordDiagnostic(diagnostics, {level:"warning",message:`Attachment limit ${limit} excludes ${links.size-limit} discovered links`});
  for (const address of [...links].sort().slice(0, limit)) {
    if (signal.aborted) { recordDiagnostic(diagnostics, {level:"warning",message:"Attachment acquisition deadline reached"}); break; }
    if (attachments.has(address)) continue;
    let downloaded: {record:Attachment; bytes:Buffer};
    try {
      const response = await fetcher.fetch(new URL(address), "attachment");
      if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
      if (!response.bytes.length) throw new Error("Empty attachment response");
      const url = canonicalUrl(response.url);
      if (attachments.has(url)) continue;
      const type = attachmentType(response.url);
      if (!type) throw new Error("Attachment redirected to an unsupported file type");
      const base = `attachments/${sha256(url)}`;
      const file = `${base}.${type}`;
      downloaded = {bytes:response.bytes, record:{url,file,sha256:sha256(response.bytes),contentType:String(response.headers["content-type"] ?? "")}};
    } catch (error) {
      const disallowed = error instanceof RobotsDisallowedError;
      recordDiagnostic(diagnostics, { level: disallowed ? "info" : "warning", url: address, message: reason(error) });
      continue;
    }
    await writeFile(join(directory,downloaded.record.file), downloaded.bytes,{flag:"wx"});
    attachments.set(downloaded.record.url,downloaded.record);
  }
  return [...attachments.values()];
}

export async function acquire(configPath: string, captureDir: string): Promise<void> {
  const started = performance.now();
  const rawConfig = await readFile(configPath);
  const config = parseConfig(JSON.parse(rawConfig.toString("utf8")));
  const configDigest = sha256(rawConfig);
  await mkdir(dirname(resolve(captureDir)), { recursive: true });
  await mkdir(captureDir);

  const pages: Page[] = [];
  const attachmentLinks = new Set<string>();
  const diagnostics: Diagnostic[] = [];
  const unsupported = new Set<string>();
  function warnUnsupported(url: URL) {
    const address = canonicalUrl(url);
    if (unsupported.has(address)) return;
    unsupported.add(address);
    recordDiagnostic(diagnostics, { level: "warning", url: address, message: "Unsupported attachment type" });
  }
  const timeout = AbortSignal.timeout(45 * 60 * 1000);
  const fetcher = new CrawlFetcher(
    (url, kind) => inScope(config, url, kind),
    config.delayMs,
    timeout,
    (url, message) => recordDiagnostic(diagnostics, { level: "warning", url, message }),
  );
  const browser = config.browser ? new CrawlBrowser() : undefined;
  try {
    await mkdir(join(captureDir, "pages"));
    const collected = new Set<string>();
    const attempted = new Set<string>();
    let level = config.seeds;
    let remaining = config.maxPages;
    for (let depth = 0; depth <= config.maxDepth && level.length && remaining; depth++) {
      const next = new Set<string>();
      for (let start = 0; start < level.length && remaining; ) {
        timeout.throwIfAborted();
        const count = Math.min(4, remaining);
        const batch = level.slice(start, start + count);
        start += count;
        remaining -= batch.length;
        for (const address of batch) attempted.add(address);
        const results = await Promise.allSettled(batch.map(async address => {
          const response = await fetcher.fetch(new URL(address), "page");
          if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
          if (!response.bytes.length) throw new Error("Empty HTML response");
          if (!/^\s*(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(String(response.headers["content-type"] ?? ""))) {
            throw new Error("Expected an HTML response");
          }
          const url = canonicalUrl(response.url);
          const charset = responseCharset(String(response.headers["content-type"]), response.bytes);
          const html = browser ? await browser.render(response, fetcher) : new TextDecoder(charset).decode(response.bytes);
          return { url, html, raw: response.bytes, links: captureLinks(html, response.url, config) };
        }));
        let failures = 0;
        for (const [index, result] of results.entries()) {
          const address = batch[index];
          if (result.status === "rejected") {
            if (result.reason instanceof RobotsDisallowedError && depth !== 0) {
              recordDiagnostic(diagnostics, { level: "info", url: address, message: reason(result.reason) });
              continue;
            }
            recordDiagnostic(diagnostics, { level: "error", url: address, message: reason(result.reason) });
            failures++;
            continue;
          }
          const { url, html, raw, links } = result.value;
          attempted.add(url);
          if (collected.has(url)) continue;
          collected.add(url);
          const base = `pages/${sha256(url)}`;
          const file = `${base}.html`;
          const normalized = Buffer.from(html, "utf8");
          const rawFile = normalized.equals(raw) ? file : `${base}.raw.html`;
          await writeFile(join(captureDir, file), normalized, { flag: "wx" });
          if (rawFile !== file) await writeFile(join(captureDir, rawFile), raw, { flag: "wx" });
          const digest = sha256(normalized);
          pages.push({ url, file, rawFile, sha256: digest, rawSha256: rawFile === file ? digest : sha256(raw) });
          for (const link of links) {
            const url = new URL(link);
            if (attachmentType(url)) attachmentLinks.add(link);
            else if (!isAttachment(url)) next.add(link);
            else warnUnsupported(url);
          }
        }
        if (failures) throw new Error(`Crawl failed to fetch ${failures} selected page(s); see diagnostics.json`);
      }
      if (depth === 0 && remaining && config.maxDepth > 0) {
        for (const address of await discover(config, fetcher, diagnostics)) {
          const url = new URL(address);
          if (attachmentType(url) && inScope(config, url, "attachment")) attachmentLinks.add(canonicalUrl(url));
          else if (isAttachment(url) && inScope(config,url,"attachment")) warnUnsupported(url);
          else if (inScope(config, url, "page")) next.add(canonicalUrl(url));
        }
      }
      level = [...next].filter(address => !attempted.has(address)).sort();
    }
    if (level.length && !remaining) recordDiagnostic(diagnostics, { level: "info", message: "Page budget reached; additional URLs remain" });
    timeout.throwIfAborted();
    if (!pages.length) throw new Error("No pages captured");
    const attachments = await captureAttachments(attachmentLinks, config.maxAttachments, captureDir, fetcher, timeout, diagnostics);
    const capture = { version: 3, configDigest, pages, attachments };
    await writeFile(join(captureDir, "diagnostics.json"), JSON.stringify(diagnostics, null, 2) + "\n", { flag: "wx" });
    await writeFile(join(captureDir, ".capture.json.tmp"), JSON.stringify(capture, null, 2) + "\n", { flag: "wx" });
    await rename(join(captureDir, ".capture.json.tmp"), join(captureDir, "capture.json"));
    logEvent("info", "crawl.acquisition.finished", { outcome: "success", pages: pages.length, attempted: attempted.size, attachments: attachments.length, diagnostics: diagnostics.length, durationMs: Math.round(performance.now() - started) });
  } catch (error) {
    logEvent("warn", "crawl.acquisition.finished", { outcome: "failed", pages: pages.length, durationMs: Math.round(performance.now() - started), ...safeError(error) });
    recordDiagnostic(diagnostics, { level: "error", message: reason(error) });
    await writeFile(join(captureDir, "diagnostics.json"), JSON.stringify(diagnostics, null, 2) + "\n");
    throw error;
  } finally {
    await browser?.close();
  }
}
