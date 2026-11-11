---
name: Production ingestion connections
description: Safely continuing production rescans and ingestion after progress-stream disconnections.
---

A production progress stream can close before its completion event while the server continues processing and saving data.

**Why:** Large rescans and ingestion batches lost their client connections, but later checks found freshly saved scan results and ingested documents. Treating a disconnection as a stopped job could cause duplicate work.

**How to apply:** Check saved pending lists and document/chunk counts before retrying. Use the existing ingestion API and honor its busy response rather than bypassing the lock or directly mutating production data. Do not report a full scan or batch as successful without verifying its saved outcome.
