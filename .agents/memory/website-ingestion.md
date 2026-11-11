---
name: Website ingestion requirements
description: Required rendering behavior for production website discovery and ingestion.
---

Website scanning and ingestion must execute page JavaScript before extracting content and links. Do not silently substitute static HTML when browser rendering fails.

**Why:** The user explicitly requires production ingestion with the JavaScript crawler enabled; static-only extraction can miss dynamically loaded employment guidance and links.

**How to apply:** Preserve rendered-DOM extraction for both discovery and document ingestion, not only one path. Distinguish workspace verification from a published production capability, and retain browser sandboxing and private-network/redirect protections.
