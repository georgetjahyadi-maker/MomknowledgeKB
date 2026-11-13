import assert from "node:assert/strict";
import { after, test } from "node:test";
import axios from "axios";
import { renderWebsiteHtml, closeWebsiteBrowser } from "./browser-renderer.js";
import { crawlPage, scanUrl } from "./crawl.js";

const originalAdapter = axios.defaults.adapter;
const requested: string[] = [];
const html = `<!doctype html><html><head><title>Loading</title></head><body>
<main id="main">Loading...</main><script>
setTimeout(async () => {
  const data = await (await fetch("/dynamic-content")).json();
  document.title = "Rendered leave policy";
  document.getElementById("main").innerHTML =
    "<h1>Rendered leave policy</h1><p>" + data.text + "</p>" +
    '<a href="/leave-details">Leave details</a><a href="/policy.pdf">Policy PDF</a>';
}, 100);
</script></body></html>`;

axios.defaults.adapter = async config => {
  const url = String(config.url);
  requested.push(url);
  if (url.endsWith("/unsafe-redirect")) {
    return { data: Buffer.alloc(0), status: 302, statusText: "Found",
      headers: { location: "http://169.254.169.254/latest/meta-data" }, config };
  }
  if (url.endsWith("/robots.txt") || url.endsWith("/sitemap.xml")) {
    const robots = url.endsWith("/robots.txt");
    return {
      data: Buffer.from(robots ? "Sitemap: https://example.com/sitemap.xml" :
        "<urlset><url><loc>https://example.com/leave/entitlement</loc></url><url><loc>https://example.com/other/unrelated</loc></url></urlset>"),
      status: 200, statusText: "OK", config,
      headers: { "content-type": robots ? "text/plain" : "application/xml" },
    };
  }
  const dynamic = url.endsWith("/dynamic-content");
  return {
    data: Buffer.from(dynamic ? JSON.stringify({ text: "Annual leave content loaded by JavaScript." }) : html),
    status: 200, statusText: "OK", config,
    headers: { "content-type": dynamic ? "application/json" : "text/html" },
  };
};

after(async () => {
  axios.defaults.adapter = originalAdapter;
  await closeWebsiteBrowser();
});

test("executes delayed JavaScript and fetch requests before returning HTML", async () => {
  const result = await renderWebsiteHtml("https://example.com/leave");
  assert.match(result, /<title>Rendered leave policy<\/title>/);
  assert.match(result, /<p>Annual leave content loaded by JavaScript\.<\/p>/);
  assert.ok(requested.some(url => url.endsWith("/dynamic-content")));
});

test("ingestion extraction includes JavaScript-generated content and links", async () => {
  const result = await crawlPage("https://example.com/leave", "example.com");
  assert.ok(result);
  assert.equal(result.page.title, "Rendered leave policy");
  assert.match(result.page.content, /Annual leave content loaded by JavaScript/);
  assert.ok(result.linkedPages.includes("https://example.com/leave-details"));
  assert.ok(result.linkedPdfs.includes("https://example.com/policy.pdf"));
});

test("website scanning uses the rendered page title", async () => {
  const result = await scanUrl("https://example.com/leave", 0, new Set());
  assert.equal(result.length, 1);
  assert.equal(result[0].title, "Rendered leave policy");
});

test("section scan merges sitemap pages with rendered linked files without ingesting them", async () => {
  const info: string[] = [];
  const result = await scanUrl("https://example.com/leave", 1, new Set(["https://example.com/leave/entitlement"]),
    undefined, message => info.push(message));
  assert.ok(result.some(item => item.url === "https://example.com/leave/entitlement" && item.alreadyIngested));
  assert.ok(result.some(item => item.url === "https://example.com/policy.pdf" && item.type === "pdf"));
  assert.ok(!result.some(item => item.url.includes("/other/") || item.url.endsWith("/leave-details")));
  assert.equal(new Set(result.map(item => item.url)).size, result.length);
  assert.match(info.at(-1)!, /published sitemaps/);
});

test("blocks private initial URLs before loading a browser page", async () => {
  await assert.rejects(renderWebsiteHtml("http://127.0.0.1/private"), /private\/reserved/);
});

test("blocks redirect destinations targeting cloud metadata", async () => {
  await assert.rejects(renderWebsiteHtml("https://example.com/unsafe-redirect"));
  assert.ok(!requested.some(url => url.includes("169.254.169.254")));
});
