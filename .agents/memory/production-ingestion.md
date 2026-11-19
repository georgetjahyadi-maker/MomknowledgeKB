---
name: Production ingestion connections
description: Safely continuing production rescans and ingestion after progress-stream disconnections.
---

A production progress stream can close before its completion event while the server continues processing and saving data.

**Why:** Large rescans and ingestion batches lost their client connections, but later checks found freshly saved scan results and ingested documents. Treating a disconnection as a stopped job could cause duplicate work.

**How to apply:** Check saved pending lists and document/chunk counts before retrying. Use the existing ingestion API and honor its busy response rather than bypassing the lock or directly mutating production data. Do not report a full scan or batch as successful without verifying its saved outcome.

Database connection error events must be handled both on idle pools and on checked-out clients that hold long-lived advisory locks. If the lock connection fails, do not continue assuming exclusive ingestion access.

**Why:** A production investigation confirmed that unexpectedly terminated idle PostgreSQL connections caused unhandled error events and API-process crashes. The reason PostgreSQL terminated those connections was not established; do not label it pool exhaustion without evidence.

**How to apply:** Preserve explicit pool/client error handling when changing ingestion or database setup. Test connection-failure paths separately from ordinary query errors, and never return a failed or possibly still-locked session to the connection pool.

Keep content writes fenced to the same database session that owns the ingestion lock. A reconnect may update ownership-checked job metadata, but must not let the old worker continue content writes on a fresh pooled connection.

**Why:** A lost advisory-lock connection permits another worker to acquire the lock. Merely checking a flag between phases can still allow the old worker to write concurrently through an unrelated connection.

**How to apply:** Preserve session-scoped writes and atomic per-item content/checkpoint commits when extending ingestion. Recover unfinished work only after reacquiring the real lock; retain completed checkpoints. Keep legacy streaming callers subject to the same write fencing.

Bulk ingestion must remain available; a request to process manually in batches of 10 is not a request to remove bulk functionality.

**Why:** The user clarified “dont remove the functionality of bulk ingestion” after requesting manual batches, and subsequently requested full production FAQ ingestion.

**How to apply:** Follow the scope of the current ingestion request rather than enforcing batches of 10 as a permanent restriction. Do not remove bulk controls. A saved `running` status is not permission to clear a lock or start another worker.
