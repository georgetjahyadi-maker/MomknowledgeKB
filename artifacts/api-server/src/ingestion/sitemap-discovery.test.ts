import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import axios from "axios";
import { discoverSitemapUrls, fetchSitemapText, scopedSitemapUrl } from "./sitemap-discovery.js";

const source = "https://example.com/policies";
const entries = `<urlset>
<url><loc>https://example.com/policies</loc></url>
<url><loc>https://www.example.com/policies/leave/</loc></url>
<url><loc>https://example.com/policies/leave</loc></url>
<url><loc>https://example.com/policies-extra/unrelated</loc></url>
<url><loc>https://evil.example/policies/attack</loc></url>
</urlset>`;
const index = `<sitemapindex><sitemap><loc>https://example.com/part1.xml</loc></sitemap></sitemapindex>`;

test("section matching uses path boundaries and deduplicates www aliases", () => {
  assert.equal(scopedSitemapUrl("https://www.example.com/policies/leave/#x", source),
    "https://example.com/policies/leave");
  assert.equal(scopedSitemapUrl("https://example.com/policies-extra", source), null);
  assert.equal(scopedSitemapUrl("https://example.com/other", source), null);
  assert.equal(scopedSitemapUrl("https://evil.example/policies/a", source), null);
});

test("uses robots sitemap declarations and nested indexes", async () => {
  const requested: string[] = [];
  const found = await discoverSitemapUrls(source, async url => {
    requested.push(url);
    if (url.endsWith("robots.txt")) return "User-agent: *\nSitemap: https://example.com/custom-index.xml";
    return url.endsWith("custom-index.xml") ? index : entries;
  });
  assert.equal(found.entries.length, 2);
  assert.equal(found.warnings.length, 0);
  assert.ok(requested.some(url => url.endsWith("part1.xml")));
});

test("falls back to the conventional sitemap when robots is unavailable", async () => {
  const result = await discoverSitemapUrls(source, async url => {
    if (url.endsWith("robots.txt")) throw new Error("HTTP 404");
    return entries;
  });
  assert.equal(result.entries.length, 2);
});

test("returns explicit warnings with no entries for an unavailable sitemap", async () => {
  const result = await discoverSitemapUrls(source, async () => { throw new Error("HTTP 404"); });
  assert.equal(result.entries.length, 0);
  assert.match(result.warnings.join(" "), /incomplete/);
});

test("preserves discovered entries but reports failed child maps", async () => {
  const result = await discoverSitemapUrls(source, async url => {
    if (url.endsWith("robots.txt")) return "";
    if (url.endsWith("/sitemap.xml")) return index.replace("</sitemapindex>",
      "<sitemap><loc>https://example.com/missing.xml</loc></sitemap></sitemapindex>");
    if (url.endsWith("/missing.xml")) throw new Error("timeout");
    return entries;
  });
  assert.equal(result.entries.length, 2);
  assert.match(result.warnings.join(" "), /missing.xml/);
});

test("rejects XML entities and skips off-site sitemap declarations", async () => {
  const requests: string[] = [];
  const result = await discoverSitemapUrls(source, async url => {
    requests.push(url);
    if (url.endsWith("robots.txt")) return "Sitemap: http://127.0.0.1/internal";
    return '<!DOCTYPE urlset [<!ENTITY x SYSTEM "file:///etc/passwd">]><urlset/>';
  });
  assert.equal(result.entries.length, 0);
  assert.ok(requests.every(url => url.startsWith("https://example.com/")));
  assert.match(result.warnings.join(" "), /XML declarations/);
});

test("MOM section scans avoid unrelated ministry sitemap indexes", async () => {
  const requested: string[] = [];
  const result = await discoverSitemapUrls("https://www.mom.gov.sg/employment-practices", async url => {
    requested.push(url);
    if (url.endsWith("robots.txt")) return "";
    if (url.endsWith("/sitemap.xml")) return `<sitemapindex>
      <sitemap><loc>https://mom.gov.sg/employment-practices.xml</loc></sitemap>
      <sitemap><loc>https://mom.gov.sg/faq.xml</loc></sitemap></sitemapindex>`;
    return "<urlset><url><loc>https://mom.gov.sg/employment-practices/leave</loc></url></urlset>";
  });
  assert.equal(result.entries.length, 1);
  assert.ok(!requested.some(url => url.endsWith("/faq.xml")));
});

test("sitemap cycles do not loop forever", async () => {
  let calls = 0;
  const result = await discoverSitemapUrls(source, async url => {
    calls++;
    return url.endsWith("robots.txt") ? "" : '<sitemapindex><sitemap><loc>https://example.com/sitemap.xml</loc></sitemap></sitemapindex>';
  });
  assert.equal(calls, 2);
  assert.equal(result.entries.length, 0);
});

test("blocks internal redirect targets and reads gzipped public sitemaps", async () => {
  const original = axios.defaults.adapter;
  let calls = 0;
  try {
    axios.defaults.adapter = async config => {
      calls++;
      return { config, status: 302, statusText: "Found", data: Buffer.alloc(0),
        headers: { location: "http://169.254.169.254/latest/meta-data" } };
    };
    await assert.rejects(fetchSitemapText("https://example.com/sitemap.xml", source));
    assert.equal(calls, 1);
    axios.defaults.adapter = async config => ({
      config, status: 200, statusText: "OK", data: gzipSync(entries), headers: {},
    });
    assert.equal(await fetchSitemapText("https://example.com/sitemap.xml", source), entries);
  } finally { axios.defaults.adapter = original; }
});
