import { execFileSync } from "node:child_process";
import axios from "axios";
import { chromium, type Browser, type Route } from "playwright-core";
import { assertSafeUrl } from "./ssrf-guard.js";
import { logger } from "../lib/logger.js";

let browserPromise: Promise<Browser> | undefined;
let activeBrowser: Browser | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let queue: Promise<void> = Promise.resolve();

async function browser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      executablePath: execFileSync("which", ["chromium"], { encoding: "utf8" }).trim(),
      headless: true,
      chromiumSandbox: true,
      args: ["--disable-dev-shm-usage", "--disable-background-networking"],
    }).then(instance => {
      activeBrowser = instance;
      instance.on("disconnected", () => {
        if (activeBrowser === instance) {
          activeBrowser = undefined;
          browserPromise = undefined;
        }
      });
      return instance;
    }).catch(error => {
      browserPromise = undefined;
      throw error;
    });
  }
  return browserPromise;
}

export async function closeWebsiteBrowser(): Promise<void> {
  if (idleTimer) clearTimeout(idleTimer);
  const current = browserPromise;
  browserPromise = undefined;
  activeBrowser = undefined;
  await current?.then(instance => instance.close()).catch(() => {});
}

// Proxy every browser request ourselves: do not let Chromium follow an unchecked
// redirect to an internal address. Scripts/XHR retain their normal HTTP behavior.
async function publicRequest(route: Route): Promise<void> {
  const request = route.request();
  if (["image", "media", "font"].includes(request.resourceType())) {
    await route.abort();
    return;
  }
  try {
    let url = request.url();
    let method = request.method();
    let body = request.postDataBuffer() ?? undefined;
    const headers = { ...request.headers() };
    delete headers.host;
    delete headers["content-length"];
    for (let redirect = 0; redirect <= 5; redirect++) {
      await assertSafeUrl(url);
      const response = await axios.request<Buffer>({
        url, method, data: body, headers,
        responseType: "arraybuffer",
        timeout: 15000,
        maxRedirects: 0,
        maxContentLength: 10 * 1024 * 1024,
        validateStatus: () => true,
      });
      if (response.status >= 300 && response.status < 400 && response.headers.location) {
        const next = new URL(String(response.headers.location), url).href;
        if (new URL(next).origin !== new URL(url).origin) {
          delete headers.authorization;
          delete headers.cookie;
        }
        if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
          method = "GET";
          body = undefined;
        }
        url = next;
        continue;
      }
      const responseHeaders: Record<string, string> = {};
      for (const [name, value] of Object.entries(response.headers)) {
        if (value != null && !["content-encoding", "content-length", "transfer-encoding", "connection"].includes(name)) {
          responseHeaders[name] = Array.isArray(value) ? value.join("\n") : String(value);
        }
      }
      // Preserve relative asset/link resolution after HTTP redirects.
      let content = Buffer.from(response.data);
      if (url !== request.url() && String(response.headers["content-type"]).includes("text/html")) {
        const base = url.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
        content = Buffer.from(content.toString("utf8").replace(/<head([^>]*)>/i, `<head$1><base href="${base}">`));
      }
      await route.fulfill({ status: response.status, headers: responseHeaders, body: content });
      return;
    }
    throw new Error("Too many browser resource redirects");
  } catch (error) {
    logger.debug(
      { reason: error instanceof Error ? error.message : "Resource blocked" },
      "Browser crawler resource was blocked or unavailable",
    );
    await route.abort().catch(() => {});
  }
}

export async function renderWebsiteHtml(url: string): Promise<string> {
  await assertSafeUrl(url);
  // Bound Chromium memory/CPU usage even if several admins scan concurrently.
  const previous = queue;
  let release!: () => void;
  queue = new Promise<void>(resolve => { release = resolve; });
  await previous;
  if (idleTimer) clearTimeout(idleTimer);
  let context;
  try {
    const instance = await browser();
    context = await instance.newContext({
      javaScriptEnabled: true,
      serviceWorkers: "block",
      acceptDownloads: false,
      viewport: { width: 1280, height: 900 },
      locale: "en-SG",
    });
    await context.route("**/*", publicRequest);
    await context.routeWebSocket("**/*", socket => socket.close());
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    if (!response || response.status() >= 400) {
      throw new Error(`Browser crawl returned HTTP ${response?.status() ?? "unknown"}`);
    }
    if (!(response.headers()["content-type"] ?? "").includes("text/html")) {
      throw new Error("Browser crawl did not return HTML");
    }
    // Allow hydration and fetch/XHR content, without waiting forever for analytics.
    await page.waitForLoadState("networkidle", { timeout: 5000 }).catch(() => {});
    const html = await page.content();
    logger.info({ hostname: new URL(url).hostname, htmlBytes: Buffer.byteLength(html) }, "Rendered website with JavaScript enabled");
    return html;
  } finally {
    await context?.close().catch(() => {});
    idleTimer = setTimeout(() => { void closeWebsiteBrowser(); }, 30000);
    idleTimer.unref();
    release();
  }
}
