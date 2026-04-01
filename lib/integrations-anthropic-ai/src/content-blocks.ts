import type { ContentBlockParam, DocumentBlockParam, MessageParam } from "@anthropic-ai/sdk/resources/messages";
import { anthropic } from "./client.js";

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
}): Promise<VisionMessageResult> {
  const message = await anthropic.messages.create({
    model: params.model,
    max_tokens: params.maxTokens,
    messages: [
      {
        role: "user",
        content: params.contentBlocks,
      },
    ],
  });

  const block = message.content[0];
  if (block.type !== "text") return { text: null };
  return { text: block.text.trim() || null };
}
