---
name: Live chat response format
description: Why live chat bypasses structured answerability classification while retaining KB grounding.
---

Live chat must stream ordinary KB-grounded text without requiring a separate JSON classification to succeed. Keep API transport JSON/SSE serialization; the user's instruction concerns model output, not removing the API envelope.

**Why:** The user explicitly requested that live-chat KB responses come as-is and not be restricted by JSON structure after production classifier parsing failures blocked answers.

**How to apply:** Do not reintroduce a structured classifier gate in live chat. Keep the synthesis evidence-only instructions and insufficient-evidence behavior; bypassing the classifier is not permission to answer from general knowledge. Structured decisions for separate API workflows should use model tool input and validate evidence references, not rely only on a prose request for JSON.

Technical chat failures should appear as a friendly assistant message, not raw browser/server errors or a separate red banner.

**Why:** The user explicitly requested replacing “Failed to fetch” and removing the red banner for technical failures.

**How to apply:** Keep technical-failure wording distinct from insufficient-KB-evidence replies, and preserve normal successful answers.
