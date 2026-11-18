---
name: KB answer generation
description: Why chat and external KB queries use grounded generation without a separate answerability call.
---

Live chat must stream ordinary KB-grounded text without requiring a separate JSON classification to succeed. Keep API transport JSON/SSE serialization; the user's instruction concerns model output, not removing the API envelope.

**Why:** The user explicitly requested that live-chat KB responses come as-is and not be restricted by JSON structure after production classifier parsing failures blocked answers.

**How to apply:** Do not reintroduce a structured classifier gate in live chat. Keep the synthesis evidence-only instructions and insufficient-evidence behavior; bypassing the classifier is not permission to answer from general knowledge.

External KB queries should also generate grounded answers without a separate answerability model call.

**Why:** The user approved removing the extra evidence-classification call to reduce model usage and rate-limit pressure. This is not permission to remove KB grounding or guarantee that throttling can never occur.

**How to apply:** Let the answer model assess sufficiency using the retrieved passages. Preserve the insufficient-information response, empty references for no-match, and the distinction between no-match and technical failure. Conditional query expansion and provider retries can still add calls; do not describe every request as exactly one provider attempt.

Technical chat failures should appear as a friendly assistant message, not raw browser/server errors or a separate red banner.

**Why:** The user explicitly requested replacing “Failed to fetch” and removing the red banner for technical failures.

**How to apply:** Keep technical-failure wording distinct from insufficient-KB-evidence replies, and preserve normal successful answers.
