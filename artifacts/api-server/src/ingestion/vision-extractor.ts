import { logEvent, safeError, safeSourceUrl, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { execFile } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { makeImageBlock, makeTextBlock, createVisionMessage } from "@workspace/integrations-anthropic-ai";
import { logger } from "../lib/logger.js";
import { isKbRateLimitError } from "../lib/kb-request-queue.js";
import {
  extractSafeQuotaHeaders,
  recordAnthropicCooldown,
} from "../lib/anthropic-quota.js";

const EXTRACTION_PROMPT = `You are processing a page from a document.

Extract ALL visible content from this page completely and faithfully. Include:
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

// A smaller output budget is safe only when we also reduce pages per call.
const PAGES_PER_BATCH = 1;
const RESOLUTION_DPI = 150;

export interface VisionExtractionResult {
  text: string;
  pageCount: number;
}

export async function extractTextViaVision(
  buffer: Buffer,
  pdfUrl: string
): Promise<VisionExtractionResult | null> {
  let pageImages: Buffer[] = [];

  try {
    const rendered = await renderPdfPages(buffer);
    pageImages = rendered.images;
  } catch (err) {
    logger.warn({ pdfUrl, err }, "PDF rendering failed for vision extraction");
    return null;
  }

  if (pageImages.length === 0) {
    logger.warn({ pdfUrl }, "No pages rendered for vision extraction");
    return null;
  }

  const pageCount = pageImages.length;
  const textParts: string[] = [];
  const model = "claude-sonnet-4-6";

  const batches = chunkArray(pageImages, PAGES_PER_BATCH);
  for (let bi = 0; bi < batches.length; bi++) {
    const batch = batches[bi];
    const batchStart = bi * PAGES_PER_BATCH + 1;
    const batchEnd = batchStart + batch.length - 1;
    logger.info({ pdfUrl, batchStart, batchEnd, pageCount }, "Extracting PDF pages via vision");

    const contentBlocks = [
      ...batch.map((img) => makeImageBlock(img.toString("base64"), "image/png")),
      makeTextBlock(
        batch.length === 1
          ? EXTRACTION_PROMPT
          : `${EXTRACTION_PROMPT}\n\nProcess each of the ${batch.length} pages in order, separated by "---".`
      ),
    ];

    try {
      const result = await withLogContext({ sourceUrl: safeSourceUrl(pdfUrl), pageStart: batchStart, pageEnd: batchEnd }, () => createVisionMessage({
        model,
        maxTokens: 2048,
        contentBlocks,
      }));

      if (result.text) {
        textParts.push(result.text);
      }
    } catch (err) {
      if (isKbRateLimitError(err)) {
        recordAnthropicCooldown(err.headers);
      }
      logEvent("warn", "ingestion.ocr.failed",
        {
          sourceUrl: safeSourceUrl(pdfUrl),
          model,
          batch: bi + 1,
          operation: "ingestion.extractTextViaVision",
          ...(isKbRateLimitError(err)
            ? { status: 429, quotaHeaders: extractSafeQuotaHeaders(err.headers) }
            : safeError(err)),
        },
      );
    }
  }

  if (textParts.length === 0) {
    logger.warn({ pdfUrl }, "Vision extraction returned no content");
    return null;
  }

  const text = textParts.join("\n\n---\n\n");
  if (text.trim().length < 20) {
    logger.warn({ pdfUrl }, "Vision extracted text too short");
    return null;
  }

  return { text, pageCount };
}

async function renderPdfPages(buffer: Buffer): Promise<{ images: Buffer[] }> {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pdf-render-"));

  try {
    const pdfPath = path.join(tmpDir, "input.pdf");
    const outputPrefix = path.join(tmpDir, "page");

    await fs.writeFile(pdfPath, buffer);

    await new Promise<void>((resolve, reject) => {
      execFile(
        "pdftoppm",
        ["-r", String(RESOLUTION_DPI), "-png", pdfPath, outputPrefix],
        { timeout: 120_000 },
        (err) => {
          if (err) reject(err);
          else resolve();
        }
      );
    });

    const files = await fs.readdir(tmpDir);
    const pngFiles = files
      .filter((f) => f.startsWith("page") && f.endsWith(".png"))
      .sort((a, b) => {
        const numA = parseInt(a.replace(/\D+/g, ""), 10);
        const numB = parseInt(b.replace(/\D+/g, ""), 10);
        return numA - numB;
      });

    const images = await Promise.all(
      pngFiles.map((f) => fs.readFile(path.join(tmpDir, f)))
    );

    return { images };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

function chunkArray<T>(arr: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}
