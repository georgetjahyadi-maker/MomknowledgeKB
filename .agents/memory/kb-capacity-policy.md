---
name: KB capacity policy
description: User-approved approach to concurrent sessions and session-safe throttling.
---

Support concurrent KB requests by accepting a bounded waiting queue, not by sending every user's model call simultaneously.

**Why:** The user chose safe queuing across live chat and the external KB API rather than running every provider call simultaneously, clarified that accepted capacity should be 100 requests, and requested 10 processing simultaneously to reduce queue waits.

**How to apply:** Keep a shared capacity boundary for both paths, including retrieval's optional model calls. Preserve streamed replies and existing conversations/history on throttling. Return genuine HTTP 429 for non-streaming rate limits; once SSE headers have been sent, report 429 within the error event rather than claiming to change the HTTP status. Never equate local capacity with the provider's request/token allowance or a deployment-wide guarantee.

Provider transport retries should have one owner: the Anthropic SDK, rather than nested application retry loops. Keep malformed-output retries distinct and never restart a stream after partial text.

**Why:** The user requested five SDK retries to reduce transient rate-limit failures. Layered retries multiply traffic and waiting time; restarting a stream can duplicate an answer.

**How to apply:** When adding Claude callers or batching helpers, avoid wrapping SDK requests in another provider-error retry loop. Local document-processing pacing is not a replacement for deployment-wide quota control.
