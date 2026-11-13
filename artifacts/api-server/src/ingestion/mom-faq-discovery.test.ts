import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";
import { discoverMomFaqUrls, fetchMomSitemap, isMomFaqLandingPage } from "./mom-faq-discovery.js";

const root = "https://www.mom.gov.sg/faq/";
const target = "/faq/compass/how-are-pmets-counted-under-the-diversity-and-support-for-local-employment-criteria-for-compass";
const index = `<sitemapindex><sitemap><loc>https://mom.gov.sg/faq.xml</loc></sitemap>
<sitemap><loc>https://mom.gov.sg/newsroom.xml</loc></sitemap></sitemapindex>`;
const listing = `<urlset><url><loc>https://mom.gov.sg/faq</loc></url>
<url><loc>https://mom.gov.sg${target}</loc></url>
<url><loc>https://www.mom.gov.sg${target}/</loc></url>
<url><loc>https://mom.gov.sg/employment-practices</loc></url>
<url><loc>https://mom.gov.sg/faq/annual-leave</loc></url></urlset>`;

test("recognises only the main MOM FAQ URL", () => {
  for (const value of [root, "https://mom.gov.sg/faq"]) assert.equal(isMomFaqLandingPage(value), true);
  for (const value of ["https://www.mom.gov.sg.example.com/faq/", "http://mom.gov.sg/faq",
    `${root}?faqItem=x`, root + "annual-leave", "https://example.com/faq/"]) {
    assert.equal(isMomFaqLandingPage(value), false);
  }
});

test("discovers question and category URLs, skips unrelated indexes, deduplicates aliases", async () => {
  const requested: string[] = [];
  const found = await discoverMomFaqUrls(root, async url => {
    requested.push(url);
    return url.endsWith("/sitemap.xml") ? index : listing;
  });
  assert.equal(requested.length, 2);
  assert.ok(!requested.some(url => url.includes("newsroom")));
  assert.equal(found.length, 2);
  assert.equal(found[0].url, `https://www.mom.gov.sg${target}`);
  assert.match(found[0].title, /how are pmets counted/);
});

test("supports a direct URL sitemap without an index", async () => {
  assert.equal((await discoverMomFaqUrls(root, async () => listing)).length, 2);
});

for (const [name, xml] of [
  ["changed HTML", "<html><body>Error</body></html>"],
  ["empty sitemap", "<urlset></urlset>"],
  ["missing FAQ index", "<sitemapindex><sitemap><loc>https://mom.gov.sg/newsroom.xml</loc></sitemap></sitemapindex>"],
  ["external URL", "<urlset><url><loc>https://evil.example/faq/item</loc></url></urlset>"],
  ["private URL", "<urlset><url><loc>http://127.0.0.1/faq/item</loc></url></urlset>"],
  ["XML entity", '<!DOCTYPE urlset [<!ENTITY x SYSTEM "file:///etc/passwd">]><urlset/>'],
]) {
  test(`${name} fails explicitly instead of reporting complete coverage`, async () => {
    await assert.rejects(discoverMomFaqUrls(root, async () => xml));
  });
}

test("sitemap transport failure is propagated", async () => {
  await assert.rejects(discoverMomFaqUrls(root, async () => { throw new Error("timeout"); }), /timeout/);
});

test("blocks sitemap redirects away from MOM before requesting their destination", async () => {
  const original = axios.defaults.adapter;
  const requests: string[] = [];
  try {
    axios.defaults.adapter = async config => {
      requests.push(String(config.url));
      return { status: 302, statusText: "Found", data: "", config,
        headers: { location: "http://169.254.169.254/latest/meta-data" } };
    };
    await assert.rejects(fetchMomSitemap("https://www.mom.gov.sg/sitemap.xml"));
    assert.equal(requests.length, 1);
  } finally {
    axios.defaults.adapter = original;
  }
});
