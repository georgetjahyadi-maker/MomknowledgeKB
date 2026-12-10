import { chromium, type Browser } from "playwright-core";
import type { CrawlFetcher, FetchResult } from "./acquire-fetch.js";
import { userAgent } from "./acquire-robots.js";

const MAX_BROWSER_REQUESTS = 60;
const ALLOWED_RESOURCES = new Set(["script", "stylesheet", "fetch", "xhr"]);
const RESPONSE_HEADERS = new Set(["content-type", "content-security-policy", "content-security-policy-report-only", "access-control-allow-origin", "access-control-allow-credentials", "cross-origin-resource-policy"]);

export class CrawlBrowser {
  private instance: Promise<Browser> | undefined;

  private start(): Promise<Browser> {
    return this.instance ??= chromium.launch({
      executablePath: process.env["KB_CRAWL_CHROMIUM_PATH"] || undefined,
      headless: true,
      chromiumSandbox: true,
      timeout: 30_000,
      // Browser traffic must pass through the scoped, DNS-pinned route handler.
      proxy: { server: "http://127.0.0.1:9", bypass: "<-loopback>" },
      args: [
        "--disable-dev-shm-usage", "--disable-background-networking",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      ],
    });
  }

  async render(source: FetchResult, fetcher: CrawlFetcher): Promise<string> {
    const browser = await this.start();
    const context = await browser.newContext({
      serviceWorkers: "block",
      acceptDownloads: false,
      userAgent,
      locale: "en-SG",
    });
    let remaining = MAX_BROWSER_REQUESTS;
    let suppliedDocument = false;
    let remainingBytes = 30 * 1024 * 1024;
    try {
      await context.routeWebSocket("**/*", socket => socket.close());
      await context.route("**/*", async route => {
        try {
          const request = route.request();
          if (request.method() !== "GET" || remaining-- <= 0) {
            await route.abort();
            return;
          }
          let result: FetchResult;
          if (request.resourceType() === "document" && request.url() === source.url.href && !suppliedDocument) {
            suppliedDocument = true;
            result = source;
          } else if (ALLOWED_RESOURCES.has(request.resourceType())) {
            result = await fetcher.fetch(new URL(request.url()), "asset");
          } else {
            await route.abort();
            return;
          }
          remainingBytes -= result.bytes.length;
          if (remainingBytes < 0) {
            await route.abort();
            return;
          }
          const headers: Record<string, string> = {};
          for (const [name, value] of Object.entries(result.headers)) {
            if (RESPONSE_HEADERS.has(name.toLowerCase()) && typeof value === "string") headers[name] = value;
          }
          await route.fulfill({ status: result.status, headers, body: result.bytes });
        } catch {
          await route.abort().catch(() => {});
        }
      });
      const page = await context.newPage();
      const response = await page.goto(source.url.href, { waitUntil: "domcontentloaded", timeout: 30_000 });
      if (!response || !response.ok() || !suppliedDocument) throw new Error("Browser navigation failed");
      await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => {});
      const address = new URL(page.url());
      address.hash = "";
      if (address.href !== source.url.href) throw new Error("Browser changed the document URL");
      const html = await page.content();
      if (Buffer.byteLength(html) > 5 * 1024 * 1024) throw new Error("Rendered HTML size exceeds the crawl limit");
      return html;
    } finally {
      await context.close();
    }
  }

  async close(): Promise<void> {
    await this.instance?.then(browser => browser.close()).catch(() => {});
  }
}
