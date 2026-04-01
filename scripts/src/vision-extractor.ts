/**
 * Vision-based text extraction for image-only PDFs.
 *
 * Runtime requirement: `pdftoppm` (part of Poppler utils) must be available on PATH.
 * In the Replit/Nix environment this is pre-installed. If running outside this
 * environment, install Poppler (e.g. `apt install poppler-utils` or
 * `brew install poppler`).
 */
import { execFile } from "child_process";
import { promises as fs } from "fs";
import os from "os";
import path from "path";
import { makeImageBlock, makeTextBlock, createVisionMessage } from "@workspace/integrations-anthropic-ai";

const EXTRACTION_PROMPT = `You are processing a page from a Singapore Ministry of Manpower (MOM) employment practices document.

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

const PAGES_PER_BATCH = 5;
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
  let tmpDir: string | null = null;

  try {
    const rendered = await renderPdfPages(buffer);
    pageImages = rendered.images;
    tmpDir = null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`  [WARN] PDF rendering failed for ${pdfUrl}: ${msg}`);
    return null;
  }

  if (pageImages.length === 0) {
    console.warn(`  [WARN] No pages rendered for ${pdfUrl}`);
    return null;
  }

  const pageCount = pageImages.length;
  const textParts: string[] = [];

  const batches = chunk(pageImages, PAGES_PER_BATCH);
  for (let bi = 0; bi < batches.length; bi++) {
    const batch = batches[bi];
    const batchStart = bi * PAGES_PER_BATCH + 1;
    const batchEnd = batchStart + batch.length - 1;
    console.log(`    Extracting pages ${batchStart}–${batchEnd} of ${pageCount}...`);

    const contentBlocks = [
      ...batch.map((img) => makeImageBlock(img.toString("base64"), "image/png")),
      makeTextBlock(
        batch.length === 1
          ? EXTRACTION_PROMPT
          : `${EXTRACTION_PROMPT}\n\nProcess each of the ${batch.length} pages in order, separated by "---".`
      ),
    ];

    try {
      const result = await createVisionMessage({
        model: "claude-sonnet-4-6",
        maxTokens: 4096,
        contentBlocks,
      });

      if (result.text) {
        textParts.push(result.text);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`    [WARN] Extraction failed for batch ${bi + 1}: ${msg}`);
    }
  }

  if (textParts.length === 0) {
    console.warn(`  [WARN] Vision extraction returned no content for ${pdfUrl}`);
    return null;
  }

  const text = textParts.join("\n\n---\n\n");
  if (text.trim().length < 20) {
    console.warn(`  [WARN] Extracted text too short for ${pdfUrl}`);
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

function chunk<T>(arr: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let i = 0; i < arr.length; i += size) {
    result.push(arr.slice(i, i + size));
  }
  return result;
}
