---
name: Production log completeness
description: Production log severity can hide structured application errors; reconcile log evidence against metrics without inventing requests.
---

Do not rely solely on production telemetry's severity filter when investigating application errors. Search distinctive error messages and types at every indexed severity, and paginate or partition truncated results.

**Why:** Structured rate-limit exceptions and background database errors were indexed as INFO while the severity=error query mainly returned healthchecks and warning continuations. An error-only search missed the actual upstream failures.

**How to apply:** Correlate available request IDs with process identity and close timestamps, retaining ambiguity when instance identity is unavailable. Count upstream exceptions and outward HTTP completions separately. Aggregate 5xx counts, healthcheck failures and per-request completion logs may disagree; disclose coverage gaps rather than fabricate request rows or label every 5xx as HTTP 500. Current code settings cannot establish historical model options or headers absent from logs.
