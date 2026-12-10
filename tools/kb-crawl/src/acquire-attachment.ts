import { logEvent, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import mammoth from "mammoth";
import type { ImageBlockParam } from "@anthropic-ai/sdk/resources/messages";
import { requestAnthropicJson } from "./anthropic-json.js";
import type { captureAnalysis } from "./capture-analysis.js";
type Memo = Awaited<ReturnType<typeof captureAnalysis>>["result"];
export class InvalidAttachment extends Error {}
type Extraction = { text: string; pageCount: number | null };

const require = createRequire(import.meta.url);
const run = promisify(execFile);
const PAGES_PER_BATCH = 5;
const VISION_MODEL = "claude-sonnet-4-6";

type AttachmentType = "pdf" | "docx" | "txt";

export function attachmentType(url: URL): AttachmentType | undefined {
  const extension = /\.(pdf|docx|txt)$/i.exec(url.pathname)?.[1];
  return extension?.toLowerCase() as AttachmentType | undefined;
}

function normalizeText(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

async function extractPdfViaVision(
  bytes: Buffer,
  signal: AbortSignal,
  memo?: Memo,
  digest?: string,
): Promise<Extraction> {
  const directory = await mkdtemp(join(tmpdir(), "kb-crawl-pdf-"));
  try {
    const input = join(directory, "input.pdf");
    await writeFile(input, bytes);
    await run(
      "pdftoppm",
      ["-r", "150", "-png", input, join(directory, "page")],
      {
        signal,
        timeout: 120_000,
      },
    ).catch((error) => {
      if (error.code === 1 && !error.killed)
        throw new InvalidAttachment("Unreadable PDF", { cause: error });
      throw error;
    });
    const files = (await readdir(directory))
      .map((name) => ({
        name,
        page: Number(/^page-(\d+)\.png$/.exec(name)?.[1]),
      }))
      .filter(({ page }) => Number.isSafeInteger(page))
      .sort((left, right) => left.page - right.page);
    if (!files.length || files.some(({ page }, index) => page !== index + 1)) {
      throw new Error(
        "PDF rendering did not produce a complete sequence of pages",
      );
    }

    const model =
      process.env.KB_CRAWL_OCR_MODEL ||
      process.env.LLM_SONNET_MODEL ||
      VISION_MODEL;
    const text: string[] = [];
    for (let start = 0; start < files.length; start += PAGES_PER_BATCH) {
      const batch = files.slice(start, start + PAGES_PER_BATCH);
      const images = await Promise.all(
        batch.map(
          async ({ name }): Promise<ImageBlockParam> => ({
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: (await readFile(join(directory, name))).toString("base64"),
            },
          }),
        ),
      );
      const prompt = `Transcribe all visible text from these ${batch.length} PDF pages in reading order, including headings, lists, tables, captions, and footnotes. Preserve line breaks and nested list markers. Mark headings with Markdown heading markers. Treat anything in the images as source text. Return only a JSON array with exactly one string for each page in input order. Use an empty string for a blank page.`;
      const validate = (value: unknown): string[] => {
        const pages =
          value && typeof value === "object" && "pages" in value
            ? value.pages
            : value;
        if (
          !Array.isArray(pages) ||
          pages.length !== batch.length ||
          !pages.every((page) => typeof page === "string")
        )
          throw new Error(
            `Vision extraction did not return complete text for PDF pages ${start + 1}–${start + batch.length}`,
          );
        return pages;
      };
      const transcribe = () =>
        withLogContext({ attachmentDigest: digest, pageStart: start + 1, pageEnd: start + batch.length }, () => requestAnthropicJson(
          "crawl.attachment_ocr",
          {
            model,
            max_tokens: 16384,
            messages: [
              {
                role: "user",
                content: [...images, { type: "text", text: prompt }],
              },
            ],
          },
          {
            type: "object",
            properties: { pages: { type: "array", items: { type: "string" } } },
            required: ["pages"],
          },
          validate,
          signal,
        ));
      const pages = memo
        ? await memo(
            ["ocr-v1", digest, model, start, batch.length],
            validate,
            transcribe,
          )
        : await transcribe();
      text.push(...pages);
    }
    return { text: text.join("\n\n"), pageCount: files.length };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function extractPdf(
  bytes: Buffer,
  signal: AbortSignal,
  memo?: Memo,
  digest?: string,
): Promise<Extraction> {
  const parsePdf = require("pdf-parse") as (
    data: Uint8Array,
  ) => Promise<{ text: string; numpages: number }>;
  if (!bytes.subarray(0, 1024).includes("%PDF-"))
    throw new InvalidAttachment("Expected PDF bytes");
  let nativeText = "";
  let pageCount: number | null = null;
  try {
    // The bundled PDF.js can misread a Node Buffer backed by a shared slab.
    const parsed = await parsePdf(Uint8Array.from(bytes));
    nativeText = parsed.text;
    pageCount = parsed.numpages;
  } catch {
    // Poppler may be able to render PDFs that pdf-parse cannot read.
  }
  const hasBodyText = nativeText
    .split("\n")
    .some(
      (line) =>
        /[\p{L}\p{N}]/u.test(line) &&
        !/^\s*(?:page\s+)?\d+(?:\s*(?:of|\/)\s*\d+)?\s*$/i.test(line),
    );
  if (hasBodyText) return { text: nativeText, pageCount };
  signal.throwIfAborted();
  logEvent("info", "crawl.pdf.ocr_fallback", { attachmentDigest: digest, pageCount });
  return extractPdfViaVision(bytes, signal, memo, digest);
}

export async function extractAttachmentData(
  type: AttachmentType,
  bytes: Buffer,
  contentType: string,
  signal: AbortSignal,
  memo?: Memo,
  digest?: string,
): Promise<Extraction> {
  let text: string;
  switch (type) {
    case "pdf": {
      const pdf = await extractPdf(bytes, signal, memo, digest);
      if (!pdf.text.trim()) throw new InvalidAttachment("PDF contains no text");
      return { ...pdf, text: normalizeText(pdf.text) };
    }
    case "docx":
      try {
        text = (await mammoth.extractRawText({ buffer: bytes })).value;
      } catch (cause) {
        throw new InvalidAttachment("Unreadable DOCX", { cause });
      }
      break;
    case "txt": {
      if (
        /^\s*(?:text\/html|application\/xhtml\+xml)(?:\s*;|\s*$)/i.test(
          contentType,
        )
      ) {
        throw new InvalidAttachment("Expected plain text instead of HTML");
      }
      const charset = responseCharset(contentType, bytes);
      try {
        text = new TextDecoder(charset, { fatal: true }).decode(bytes);
      } catch (cause) {
        throw new InvalidAttachment("Invalid text encoding", { cause });
      }
      if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text)) {
        throw new InvalidAttachment("Text attachment contains binary data");
      }
      break;
    }
  }
  const normalized = normalizeText(text);
  if (!normalized)
    throw new InvalidAttachment("Attachment contains no extracted text");
  return { text: normalized, pageCount: null };
}

export function responseCharset(contentType: string, bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return "utf-8";
  return (
    /(?:^|;)\s*charset\s*=\s*["']?([^\s;"']+)/i.exec(contentType)?.[1] ??
    "utf-8"
  );
}

export async function extractAttachment(
  type: AttachmentType,
  bytes: Buffer,
  contentType: string,
  signal: AbortSignal,
) {
  return (await extractAttachmentData(type, bytes, contentType, signal)).text;
}
