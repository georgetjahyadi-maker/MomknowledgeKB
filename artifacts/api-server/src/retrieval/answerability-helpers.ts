import type { RetrievedChunk, QuerySource } from "./types.js";
import type { Passage } from "./synthesizer.js";

export const NO_MATCH_ANSWER =
  "Sorry, I do not have enough information from the knowledge base.";

export interface AnswerabilityDecision {
  verdict: "answerable" | "no_answerable";
  supportingPassages: number[];
}

export class AnswerabilityResponseError extends Error {
  override name = "AnswerabilityResponseError";
}

interface ClassifierResponse {
  content: { type: string; text?: string; name?: string; input?: unknown }[];
  stop_reason: string | null;
}

// Only malformed model output is retried here.
// Transport/provider retries belong to the shared Anthropic SDK client.
async function assessAnswerabilityOnce(
  chunks: RetrievedChunk[],
  request: (attempt: number) => Promise<ClassifierResponse>,
  onRetry?: (error: AnswerabilityResponseError) => void,
): Promise<RetrievedChunk[] | null> {
  if (chunks.length === 0) return null;

  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await request(attempt);
    try {
      const tools = response.content.filter(
        (block) => block.type === "tool_use",
      );
      if (tools.length > 0 || response.stop_reason === "tool_use") {
        if (
          response.stop_reason !== "tool_use" ||
          tools.length !== 1 ||
          tools[0].name !== "submit_answerability"
        ) {
          throw new AnswerabilityResponseError(
            "Answerability classifier returned an invalid tool response",
          );
        }
        return validateAnswerabilityDecision(tools[0].input, chunks);
      }
      if (response.stop_reason !== "end_turn") {
        throw new AnswerabilityResponseError(
          `Answerability classifier did not complete: ${response.stop_reason ?? "unknown"}`,
        );
      }
      const text = response.content
        .filter((block) => block.type === "text")
        .map((block) => block.text ?? "")
        .join("\n");
      return parseAnswerabilityDecision(text, chunks);
    } catch (error) {
      if (!(error instanceof AnswerabilityResponseError) || attempt === 1) {
        throw error;
      }
      onRetry?.(error);
    }
  }

  throw new AnswerabilityResponseError(
    "Answerability classifier attempts exhausted",
  );
}

// Keep the public entry point while avoiding nested SDK/provider retries.
export async function assessAnswerabilityWithRetry(
  chunks: RetrievedChunk[],
  request: (attempt: number) => Promise<ClassifierResponse>,
  onRetry?: (error: AnswerabilityResponseError) => void,
): Promise<RetrievedChunk[] | null> {
  return assessAnswerabilityOnce(chunks, request, onRetry);
}

export function parseAnswerabilityDecision(
  responseText: string,
  chunks: RetrievedChunk[],
): RetrievedChunk[] | null {
  const jsonText = responseText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");

  let decision: unknown;
  try {
    decision = JSON.parse(jsonText);
  } catch {
    throw new AnswerabilityResponseError(
      "Answerability classifier returned invalid JSON",
    );
  }

  return validateAnswerabilityDecision(decision, chunks);
}

function validateAnswerabilityDecision(
  decision: unknown,
  chunks: RetrievedChunk[],
): RetrievedChunk[] | null {
  if (
    !decision ||
    typeof decision !== "object" ||
    !("verdict" in decision) ||
    !("supportingPassages" in decision)
  ) {
    throw new AnswerabilityResponseError(
      "Answerability classifier returned an invalid decision",
    );
  }

  const candidate = decision as Partial<AnswerabilityDecision>;
  if (
    (candidate.verdict !== "answerable" &&
      candidate.verdict !== "no_answerable") ||
    !Array.isArray(candidate.supportingPassages) ||
    !candidate.supportingPassages.every(Number.isInteger)
  ) {
    throw new AnswerabilityResponseError(
      "Answerability classifier returned an invalid decision",
    );
  }

  if (
    (candidate.verdict === "answerable" &&
      candidate.supportingPassages.length === 0) ||
    (candidate.verdict === "no_answerable" &&
      candidate.supportingPassages.length !== 0)
  ) {
    throw new AnswerabilityResponseError(
      "Answerability classifier returned contradictory evidence",
    );
  }

  const indexes = candidate.supportingPassages as number[];
  if (
    new Set(indexes).size !== indexes.length ||
    indexes.some((index) => index < 1 || index > chunks.length)
  ) {
    throw new AnswerabilityResponseError(
      "Answerability classifier returned invalid passage references",
    );
  }

  if (candidate.verdict === "no_answerable") return null;

  const supportedIndexes = new Set(indexes);
  return chunks.filter((_chunk, index) => supportedIndexes.has(index + 1));
}

export function createNoMatchQueryResponse(retrievedChunks: number) {
  return {
    answer: NO_MATCH_ANSWER,
    sources: [] as QuerySource[],
    retrievedChunks,
    status: "no match" as const,
  };
}

export function createQueryResponse(
  answer: string,
  sources: QuerySource[],
  retrievedChunks: number,
) {
  return { answer, sources, retrievedChunks };
}

export function createNoMatchCompletionEvent() {
  return {
    type: "done" as const,
    answer: NO_MATCH_ANSWER,
    sources: [] as QuerySource[],
    passages: [] as Passage[],
    status: "no match" as const,
  };
}

export class AnswerStreamGuard {
  private answer = "";
  private pendingPrefix = "";
  private released = false;
  private readonly onDelta: (text: string) => void;

  constructor(onDelta: (text: string) => void) {
    this.onDelta = onDelta;
  }

  push(text: string) {
    this.answer += text;
    if (this.released) {
      this.onDelta(text);
      return;
    }

    this.pendingPrefix += text;
    const normalizedPrefix = this.pendingPrefix.trimStart();
    const isFallbackPrefix =
      NO_MATCH_ANSWER.startsWith(normalizedPrefix) ||
      normalizedPrefix.startsWith(NO_MATCH_ANSWER);
    if (!isFallbackPrefix) {
      this.released = true;
      this.onDelta(this.pendingPrefix);
      this.pendingPrefix = "";
    }
  }

  finish(): { answer: string; noMatch: boolean } {
    const noMatch = this.answer.trimStart().startsWith(NO_MATCH_ANSWER);
    if (!this.released) {
      if (noMatch) {
        this.onDelta(NO_MATCH_ANSWER);
      } else {
        this.onDelta(this.pendingPrefix);
      }
    }
    return {
      answer: noMatch ? NO_MATCH_ANSWER : this.answer,
      noMatch,
    };
  }
}
