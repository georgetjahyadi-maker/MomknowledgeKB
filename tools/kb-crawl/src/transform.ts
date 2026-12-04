import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { posix } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import * as cheerio from "cheerio";
import { embeddingMetadata } from "./embeddings.js";

type Node = Parameters<typeof cheerio.contains>[0];
type Element = Extract<Node, { attribs: Record<string, string> }>;

interface Heading {
  level: number;
  text: string;
  anchor: string | null;
}

interface Paragraph {
  type: "paragraph";
  text: string;
}

interface List {
  type: "list";
  ordered: boolean;
  start: number;
  items: Array<{ ordinal: number; blocks: ContentBlock[] }>;
}

type ContentBlock = Paragraph | List;

export type Block = ContentBlock | (Heading & { type: "heading" });

export interface Document {
  id: string;
  url: string;
  title: string;
  type: "page" | "pdf" | "docx" | "txt";
  pageCount: number | null;
  blocks: Block[];
  contentHash: string;
}

export interface Chunk {
  id: string;
  documentId: string;
  url: string;
  sectionPath: string[];
  anchor: string | null;
  ordinal: number;
  text: string;
  tokenCount: number;
}

export const tokenizerMetadata = {
  model: embeddingMetadata.model,
  revision: embeddingMetadata.revision,
  maxTokens: 256,
} as const;

const MAX_TOKENS = tokenizerMetadata.maxTokens;
const REMOVED = [
  "script",
  "style",
  "template",
  "noscript",
  "svg",
  "nav",
  "footer",
  "aside",
  "[role='navigation']",
  "[role='banner']",
  "[role='contentinfo']",
  "[hidden]:not(.accordion__content)",
  ".breadcrumb",
  ".breadcrumbs",
  ".pagination",
  ".sidebar",
  ".side-nav",
  ".mom-side-navigation",
  ".page-feedback",
  ".module-share",
  ".module-more",
  ".mom-last-updated",
].join(",");
const BLOCK_CONTAINERS = new Set([
  "address",
  "article",
  "blockquote",
  "body",
  "dd",
  "details",
  "div",
  "dl",
  "dt",
  "fieldset",
  "figcaption",
  "figure",
  "header",
  "main",
  "section",
  "summary",
]);
let tokenizerPromise: Promise<Tokenizer> | undefined;

function getTokenizer(): Promise<Tokenizer> {
  tokenizerPromise ??= Promise.all(
    ["tokenizer.json", "tokenizer_config.json"].map((file) =>
      readFile(
        new URL(`../assets/minilm/${file}`, import.meta.url),
        "utf8",
      ).then((data) => JSON.parse(data)),
    ),
  ).then(
    ([model, config]) =>
      new Tokenizer({ ...model, truncation: null, padding: null }, config),
  );
  return tokenizerPromise;
}

function normalize(text: string): string {
  return text.normalize("NFC").replace(/\s+/gu, " ").trim();
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isElement(node: Node): node is Element {
  return "attribs" in node;
}

function inlineText(node: Node): string {
  if (node.type === "text") return node.data;
  if (!isElement(node)) return "";
  if (node.name === "br") return " ";
  if (node.name === "img") return node.attribs.alt ?? "";
  return node.children.map(inlineText).join("");
}

function integerAttribute(value: string | undefined, fallback: number): number {
  if (value === undefined || !/^[+-]?\d+$/u.test(value.trim())) return fallback;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : fallback;
}

function extractBlocks($: cheerio.CheerioAPI, nodes: Node[]): Block[] {
  const blocks: Block[] = [];
  let inline = "";
  const paragraph = (text: string) => {
    const normalized = normalize(text);
    if (normalized) blocks.push({ type: "paragraph", text: normalized });
  };
  const flush = () => {
    paragraph(inline);
    inline = "";
  };

  const visit = (node: Node): void => {
    if (!isElement(node) || node.name === "br" || node.name === "img") {
      inline += inlineText(node);
      return;
    }

    if (/^h[1-6]$/u.test(node.name)) {
      flush();
      const heading = $(node);
      const text = normalize(inlineText(node));
      const precedingAnchor = heading.prev().filter("a[id], a[name]").first();
      const anchor =
        heading.attr("id") ||
        heading.find("[id], a[name]").first().attr("id") ||
        heading.find("a[name]").first().attr("name") ||
        precedingAnchor.attr("id") ||
        precedingAnchor.attr("name") ||
        heading.closest("section[id]").attr("id") ||
        null;
      if (text)
        blocks.push({
          type: "heading",
          level: Number(node.name[1]),
          text,
          anchor,
        });
    } else if (node.name === "ul" || node.name === "ol") {
      flush();
      const entries = node.children
        .filter(isElement)
        .filter((child) => child.name === "li");
      const ordered = node.name === "ol";
      const reversed = ordered && node.attribs.reversed !== undefined;
      const start = integerAttribute(
        node.attribs.start,
        reversed ? entries.length : 1,
      );
      let ordinal = start;
      const items = entries.map((entry) => {
        ordinal = integerAttribute(entry.attribs.value, ordinal);
        const item = {
          ordinal,
          blocks: extractBlocks($, entry.children).map(
            (block): ContentBlock =>
              block.type === "heading"
                ? { type: "paragraph", text: block.text }
                : block,
          ),
        };
        ordinal += reversed ? -1 : 1;
        return item;
      });
      if (items.length) blocks.push({ type: "list", ordered, start, items });
    } else if (node.name === "p" || node.name === "pre") {
      flush();
      paragraph(inlineText(node));
    } else if (node.name === "table") {
      flush();
      $(node)
        .find("tr")
        .each((_, row) => {
          paragraph(
            $(row).children("th,td").toArray().map(inlineText).join(" | "),
          );
        });
    } else if (BLOCK_CONTAINERS.has(node.name)) {
      flush();
      blocks.push(...extractBlocks($, node.children));
    } else {
      node.children.forEach(visit);
    }
  };
  nodes.forEach(visit);
  flush();
  return blocks;
}

function textLines(block: ContentBlock, depth = 0): string[] {
  if (block.type === "paragraph") return [block.text];
  const indentation = "  ".repeat(depth);
  return block.items.flatMap((item) => {
    const marker = block.ordered ? `${item.ordinal}. ` : "- ";
    const lines: string[] = [];
    let hasMarker = false;
    for (const child of item.blocks) {
      if (child.type === "list") {
        if (!hasMarker) lines.push(indentation + marker.trimEnd());
        lines.push(...textLines(child, depth + 1));
      } else if (!hasMarker) {
        lines.push(indentation + marker + child.text);
      } else {
        lines.push(indentation + "  " + child.text);
      }
      hasMarker = true;
    }
    return lines;
  });
}

// Prefer complete sentences on either side of a split. Fall back to words
// and then Unicode code points for an oversized, uninterrupted run.
function fitLine(line: string, fits: (text: string) => boolean): string[] {
  if (fits(line)) return [line];
  const characters = Array.from(line);
  if (characters.length <= 1)
    throw new Error("Chunk heading leaves no room for text");
  const middle = Math.floor(characters.length / 2);
  let leftSpace = middle - 1;
  while (leftSpace >= 0 && !/\s/u.test(characters[leftSpace])) leftSpace--;
  const rightSpace = characters.findIndex(
    (char, index) => index >= middle && /\s/u.test(char),
  );
  let cut = middle;
  if (rightSpace >= middle && rightSpace < characters.length * 0.75)
    cut = rightSpace;
  if (
    leftSpace > characters.length * 0.25 &&
    (cut === middle || middle - leftSpace < cut - middle)
  ) {
    cut = leftSpace;
  }
  for (let distance = 0; distance < middle / 2; distance++) {
    const boundary = [middle - distance, middle + distance].find(
      index => /[.!?。！？]/u.test(characters[index - 1]) && /\s/u.test(characters[index]),
    );
    if (boundary !== undefined) {
      cut = boundary;
      break;
    }
  }
  return [
    ...fitLine(characters.slice(0, cut).join("").trimEnd(), fits),
    ...fitLine(characters.slice(cut).join("").trimStart(), fits),
  ].filter(Boolean);
}

export async function transform(
  url: string,
  html: string,
): Promise<{ document: Document; chunks: Chunk[] }> {
  const $ = cheerio.load(html);
  const documentTitle = normalize($("title").first().text());
  $(REMOVED).remove();
  // MOM pages also use content containers inside legacy page templates.
  const candidates = [
    "#MainContent .page-content, #content .content-body, #content .page-content, #main-content .content-body",
    "main, [role='main'], #main-content, #mainContent, .main-content",
    "article, .content-body, .page-content, #content",
    "body",
  ];
  const content = candidates
    .map((selector) => $(selector).first())
    .find((target) => target.length);
  const blocks = content ? extractBlocks($, content.contents().toArray()) : [];
  const pageHeading = blocks.find(
    (block) => block.type === "heading" && block.level === 1,
  );
  const title =
    (pageHeading?.type === "heading" && pageHeading.text) ||
    documentTitle ||
    url;
  return chunkDocument({ url, title, type: "page", pageCount: null, blocks }, title === url ? null : title);
}

function attachmentName(url: string): string {
  return posix.basename(new URL(url).pathname) || url;
}

function attachmentType(name: string): "pdf" | "docx" | "txt" {
  const extension = posix.extname(name).slice(1).toLowerCase();
  if (extension === "pdf" || extension === "docx" || extension === "txt") return extension;
  throw new Error(`Unsupported attachment type: ${name}`);
}

function attachmentBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lists: Array<{ indent: number; list: List }> = [];
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    blocks.push({ type: "paragraph", text: normalize(paragraph.join(" ")) });
    paragraph = [];
  };

  const lines = text.split(/\r\n?|\n/u);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const heading = /^\s*(#{1,6})\s+(.+?)\s*$/u.exec(line);
    const underline = !paragraph.length && line.trim() && /^\s*(={2,}|-{2,})\s*$/u.exec(lines[index + 1] ?? "");
    const marker = /^([ \t]*)([-+*•‣▪◦]|(\d{1,9})[.)])\s+(\S.*)$/u.exec(line);

    if (!line.trim()) {
      flushParagraph();
      lists.length = 0;
    } else if (heading || (underline && !marker)) {
      flushParagraph();
      lists.length = 0;
      const level = heading ? heading[1].length : underline && underline[1][0] === "=" ? 1 : 2;
      const headingText = heading ? heading[2].replace(/\s+#+$/u, "") : line;
      blocks.push({ type: "heading", level, text: normalize(headingText), anchor: null });
      if (!heading) index++;
    } else if (marker) {
      flushParagraph();
      const indent = marker[1].replace(/\t/g, "    ").length;
      const ordered = marker[3] !== undefined;
      while (lists.length && lists.at(-1)!.indent > indent) lists.pop();
      if (lists.at(-1)?.indent === indent && lists.at(-1)!.list.ordered !== ordered) lists.pop();
      let current = lists.at(-1);
      const ordinal = ordered ? Number(marker[3]) : (current?.indent === indent ? current.list.items.length : 0) + 1;
      if (current?.indent !== indent) {
        const list: List = { type: "list", ordered, start: ordinal, items: [] };
        const parent = current?.list.items.at(-1);
        if (parent) parent.blocks.push(list);
        else blocks.push(list);
        current = { indent, list };
        lists.push(current);
      }
      current.list.items.push({ ordinal, blocks: [{ type: "paragraph", text: normalize(marker[4]) }] });
    } else {
      lists.length = 0;
      paragraph.push(line);
    }
  }
  flushParagraph();
  return blocks;
}

export function transformAttachmentV2(url: string, text: string) {
  const blocks: Paragraph[] = text.split(/(?:\r?\n){2,}/u)
    .map(normalize).filter(Boolean).map(text => ({ type: "paragraph", text }));
  if (!blocks.length) throw new Error(`Empty attachment text for ${url}`);
  const title = new URL(url).pathname.split("/").pop() || url;
  return chunkDocument({ url, title, type: attachmentType(title), pageCount: null, blocks });
}

export function transformAttachment(url: string, text: string, pageCount: number | null = null) {
  const name = attachmentName(url);
  const type = attachmentType(name);
  let title = name;
  try { title = normalize(decodeURIComponent(name)) || name; } catch { /* Keep malformed URL escapes literal. */ }
  const blocks = attachmentBlocks(text);
  if (!blocks.length) throw new Error(`Empty attachment text for ${url}`);
  return chunkDocument({ url, title, type, pageCount, blocks });
}

async function chunkDocument(fields: Omit<Document, "id" | "contentHash">, contentTitle: string | null = null) {
  const { url, title, blocks } = fields;
  const contentHash = hash(JSON.stringify([contentTitle, blocks]));
  const document: Document = { id: hash(url), ...fields, contentHash };

  const tokenizer = await getTokenizer();
  const tokenCount = (text: string) =>
    tokenizer.encode(text, { add_special_tokens: true }).ids.length;
  const headings: Heading[] = [];
  const chunks: Chunk[] = [];
  const occurrences = new Map<string, number>();
  let lines: string[] = [];

  const flushSection = () => {
    if (!lines.length) return;
    const sectionPath = headings.map((heading) => heading.text);
    const anchor = [...headings].reverse().find(heading => heading.anchor)?.anchor ?? null;
    let prefix = (sectionPath.length ? sectionPath : [title]).join(" > ");
    if (tokenCount(prefix) > MAX_TOKENS - 4) {
      prefix = fitLine(prefix, (part) => tokenCount(part) <= MAX_TOKENS - 4)[0];
    }
    const render = (body: string) => `${prefix}\n\n${body}`;
    const fits = (body: string) => tokenCount(render(body)) <= MAX_TOKENS;
    const emit = (body: string) => {
      const text = render(body);
      const identityParts = [
        document.id,
        sectionPath,
        normalize(text),
      ] as const;
      const identity = JSON.stringify(identityParts);
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      chunks.push({
        id: hash(JSON.stringify([...identityParts, occurrence])),
        documentId: document.id,
        url,
        sectionPath,
        anchor,
        ordinal: chunks.length,
        text,
        tokenCount: tokenCount(text),
      });
    };
    let body = "";
    for (const line of lines) {
      for (const piece of fitLine(line, fits)) {
        const combined = body ? `${body}\n${piece}` : piece;
        if (body && !fits(combined)) {
          emit(body);
          body = piece;
        } else {
          body = combined;
        }
      }
    }
    if (body) emit(body);
    lines = [];
  };

  for (const block of blocks) {
    if (block.type === "heading") {
      flushSection();
      while (headings.length && headings.at(-1)!.level >= block.level)
        headings.pop();
      headings.push(block);
    } else {
      lines.push(...textLines(block));
    }
  }
  flushSection();
  return { document, chunks };
}
