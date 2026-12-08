---
name: Website ingestion requirements
description: Required fetching and discovery behavior for website scanning and ingestion.
---

Website scanning and ingestion fetch pages directly as HTML without Playwright or Chromium, preserving SSRF and redirect protections.

**Why:** The user explicitly instructed removing Playwright and Chromium from the live crawler after repeated 30-second browser navigation timeouts during production ingestion.

**How to apply:** Use direct HTTP HTML fetching with private-network and redirect checks for both scanning and document ingestion. Do not reintroduce headless Chromium or Playwright unless the user explicitly asks. Disclose that JavaScript-only content or links may not be captured.

For MOM FAQ discovery, use the official FAQ sitemap from the main sitemap index.

**Why:** The topic menus load query-based fragments, and the landing page alone misses individual FAQ URLs. MOM publishes FAQ URLs in a sitemap and disallows the topic-query endpoints in robots.txt. The user wants discovery from the main FAQ URL without entering individual questions.

**How to apply:** Keep sitemap discovery separate from answer ingestion. Report sitemap-listed coverage, not guaranteed coverage of all live FAQs. Preserve the review step and do not automatically ingest the entire FAQ collection.

Use sitemap discovery for other source sections too, with same-site and path-boundary restrictions, and retain HTML link scanning when no usable sitemap is available.

**Why:** The user approved extending main-URL discovery beyond FAQs to the other configured sources. A source section must not expand into unrelated website areas.

**How to apply:** Disclose unavailable or partial sitemap coverage, preserve directly linked documents, and require review before ingestion. Sitemaps and direct HTML fetching serve different purposes; neither guarantees every interactive URL.
