import { anthropic } from "@workspace/integrations-anthropic-ai";

const EXTRACTION_PROMPT = `You are processing a Singapore Ministry of Manpower (MOM) employment practices document.

Extract ALL visible content from this document completely and faithfully. Include:
- Every heading and subheading
- All body text, bullet points, and numbered lists
- Statistics, percentages, and numerical data
- Labels on diagrams, charts, or infographics
- Call-out boxes and highlighted text
- Captions and footnotes
- Any other visible text

Format the output as structured plain text. Use headings to organise sections.
Do not add commentary, analysis, or interpretation — only extract what is present.
Do not skip any content even if it seems minor.`;

export interface VisionExtractionResult {
  text: string;
  pageCount: number;
}

export async function extractTextViaVision(
  buffer: Buffer,
  pdfUrl: string
): Promise<VisionExtractionResult | null> {
  const base64Data = buffer.toString("base64");

  try {
    const message = await anthropic.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 4096,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: base64Data,
              },
            } as never,
            {
              type: "text",
              text: EXTRACTION_PROMPT,
            },
          ],
        },
      ],
    });

    const block = message.content[0];
    if (block.type !== "text") {
      console.warn(`  [WARN] Unexpected response type for ${pdfUrl}`);
      return null;
    }

    const text = block.text.trim();
    if (!text || text.length < 20) {
      console.warn(`  [WARN] Extracted text too short for ${pdfUrl}`);
      return null;
    }

    const pageCount = await estimatePageCount(buffer);
    return { text, pageCount };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`  [WARN] Vision extraction failed for ${pdfUrl}: ${msg}`);
    return null;
  }
}

async function estimatePageCount(buffer: Buffer): Promise<number> {
  try {
    const { createRequire } = await import("module");
    const require = createRequire(import.meta.url);
    const pdfParse = require("pdf-parse") as (buf: Buffer) => Promise<{ numpages: number }>;
    const data = await pdfParse(buffer);
    return data.numpages;
  } catch {
    return 1;
  }
}
