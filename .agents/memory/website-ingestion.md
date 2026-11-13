---
name: Website ingestion requirements
description: Required rendering behavior for production website discovery and ingestion.
---

Website scanning and ingestion must execute page JavaScript before extracting content and links. Do not silently substitute static HTML when browser rendering fails.

**Why:** The user explicitly requires production ingestion with the JavaScript crawler enabled; static-only extraction can miss dynamically loaded employment guidance and links.

**How to apply:** Preserve rendered-DOM extraction for both discovery and document ingestion, not only one path. Distinguish workspace verification from a published production capability, and retain browser sandboxing and private-network/redirect protections.

For MOM FAQ discovery, use the official FAQ sitemap from the main sitemap index rather than assuming JavaScript rendering exposes every question.

**Why:** The topic menus load query-based fragments, and the landing-page render alone missed the supplied COMPASS question. MOM publishes FAQ URLs in a sitemap and disallows the topic-query endpoints in robots.txt. The user wants discovery from the main FAQ URL without entering individual questions.

**How to apply:** Keep sitemap discovery separate from JavaScript-rendered answer ingestion. Report sitemap-listed coverage, not guaranteed coverage of all live FAQs. Preserve the review step and do not automatically ingest the entire FAQ collection.

Use sitemap discovery for other source sections too, with same-site and path-boundary restrictions, and retain JavaScript-rendered link scanning when no usable sitemap is available.

**Why:** The user approved extending main-URL discovery beyond FAQs to the other configured sources. A source section must not expand into unrelated website areas.

**How to apply:** Disclose unavailable or partial sitemap coverage, preserve directly linked documents, and require review before ingestion. Published sitemaps and page rendering serve different purposes; neither guarantees every interactive URL.
