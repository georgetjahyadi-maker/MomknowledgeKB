import { createRequire } from "module";

const require = createRequire(import.meta.url);

interface PdfParseResult {
  numpages: number;
  text: string;
  info: Record<string, unknown>;
}

export async function extractPdfText(buffer: Buffer): Promise<{ text: string; pageCount: number } | null> {
  try {
    const pdfParse = require("pdf-parse") as (data: Buffer) => Promise<PdfParseResult>;
    const data = await pdfParse(buffer);
    const text = data.text
      .replace(/\s+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    return { text, pageCount: data.numpages };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`  [WARN] PDF extraction failed: ${msg}`);
    return null;
  }
}
