import assert from "node:assert/strict";
import { after, test } from "node:test";
import axios from "axios";
import { crawlPage, fetchWebsiteHtml, scanUrl } from "./crawl.js";

const originalAdapter = axios.defaults.adapter;
const requested: string[] = [];
const html = `<!doctype html><html><head><title>Leave policy</title></head><body>
<main id="main">
  <h1>Leave policy</h1>
  <p>Employees are entitled to paid annual leave after 3 months of service.</p>
  <a href="/leave-details">Leave details</a>
  <a href="/policy.pdf">Policy PDF</a>
</main></body></html>`;

axios.defaults.adapter = async config => {
  const url = String(config.url);
  requested.push(url);
  if (url.endsWith("/unsafe-redirect")) {
    return {
      data: Buffer.alloc(0), status: 302, statusText: "Found",
      headers: { location: "http://169.254.169.254/latest/meta-data" }, config,
    };
  }
  if (url.endsWith("/not-found")) {
    return {
      data: Buffer.from("Not found"), status: 404, statusText: "Not Found",
      headers: { "content-type": "text/html" }, config,
    };
  }
  if (url.endsWith("/json-endpoint")) {
    return {
      data: Buffer.from('{"ok":true}'), status: 200, statusText: "OK",
      headers: { "content-type": "application/json" }, config,
    };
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
  return {
    data: Buffer.from(html),
    status: 200, statusText: "OK", config,
    headers: { "content-type": "text/html; charset=utf-8" },
  };
};

after(() => {
  axios.defaults.adapter = originalAdapter;
});

test("fetches website HTML directly without a browser", async () => {
  const result = await fetchWebsiteHtml("https://example.com/leave");
  assert.match(result, /<title>Leave policy<\/title>/);
  assert.match(result, /paid annual leave/);
});

test("crawlPage extracts title, text content, and links from HTML", async () => {
  const result = await crawlPage("https://example.com/leave", "example.com");
  assert.ok(result);
  assert.equal(result.page.title, "Leave policy");
  assert.match(result.page.content, /paid annual leave/);
  assert.ok(result.linkedPages.includes("https://example.com/leave-details"));
  assert.ok(result.linkedPdfs.includes("https://example.com/policy.pdf"));
});

test("website scanning uses the fetched page title", async () => {
  const result = await scanUrl("https://example.com/leave", 0, new Set());
  assert.equal(result.length, 1);
  assert.equal(result[0].title, "Leave policy");
});

test("section scan merges sitemap pages with linked files without ingesting them", async () => {
  const info: string[] = [];
  const result = await scanUrl("https://example.com/leave", 1, new Set(["https://example.com/leave/entitlement"]),
    undefined, message => info.push(message));
  assert.ok(result.some(item => item.url === "https://example.com/leave/entitlement" && item.alreadyIngested));
  assert.ok(result.some(item => item.url === "https://example.com/policy.pdf" && item.type === "pdf"));
  assert.ok(!result.some(item => item.url.includes("/other/") || item.url.endsWith("/leave-details")));
  assert.equal(new Set(result.map(item => item.url)).size, result.length);
  assert.match(info.at(-1)!, /published sitemaps/);
});

test("blocks private initial URLs before requesting them", async () => {
  await assert.rejects(fetchWebsiteHtml("http://127.0.0.1/private"), /private\/reserved/);
});

test("blocks redirect destinations targeting cloud metadata", async () => {
  await assert.rejects(fetchWebsiteHtml("https://example.com/unsafe-redirect"));
  assert.ok(!requested.some(url => url.includes("169.254.169.254")));
});

test("rejects HTTP error responses and non-HTML content", async () => {
  await assert.rejects(fetchWebsiteHtml("https://example.com/not-found"), /HTTP 404/);
  await assert.rejects(fetchWebsiteHtml("https://example.com/json-endpoint"), /did not return HTML/);
});
