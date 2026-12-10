import type {
  ContentBlockParam,
  DocumentBlockParam,
  ImageBlockParam,
  MessageParam,
} from "@anthropic-ai/sdk/resources/messages";
import { createLoggedMessage } from "./observability.js";
import { anthropic } from "./client.js";
import { resolveModel } from "./models.js";
import { runBackgroundClaudeCall } from "./background-queue.js";

export type { ContentBlockParam, MessageParam };

export function makePdfDocumentBlock(base64Data: string): ContentBlockParam {
  const block: DocumentBlockParam = {
    type: "document",
    source: {
      type: "base64",
      media_type: "application/pdf",
      data: base64Data,
    },
  };
  return block;
}

export function makeImageBlock(
  base64Data: string,
  mediaType:
    | "image/png"
    | "image/jpeg"
    | "image/gif"
    | "image/webp" = "image/png",
): ContentBlockParam {
  const block: ImageBlockParam = {
    type: "image",
    source: {
      type: "base64",
      media_type: mediaType,
      data: base64Data,
    },
  };
  return block;
}

export function makeTextBlock(text: string): ContentBlockParam {
  return { type: "text", text };
}

export interface VisionMessageResult {
  text: string | null;
}

export async function createVisionMessage(params: {
  model: string;
  maxTokens: number;
  contentBlocks: ContentBlockParam[];
  operation?: string;
}): Promise<VisionMessageResult> {
  const message = await runBackgroundClaudeCall(() => createLoggedMessage(params.operation ?? "ingestion.vision_ocr", () => anthropic, {
    model: resolveModel(params.model),
    max_tokens: params.maxTokens,
    messages: [
      {
        role: "user",
        content: params.contentBlocks,
      },
    ],
  }));

  if (message.stop_reason === "max_tokens") {
    throw new Error("Document text extraction exceeded its output limit");
  }

  const textParts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && block.text.trim()) {
      textParts.push(block.text.trim());
    }
  }

  const combined = textParts.join("\n\n");
  return { text: combined.length > 0 ? combined : null };
}
