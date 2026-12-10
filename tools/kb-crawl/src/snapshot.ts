import { logEvent, logStage, safeSourceUrl, withLogContext } from "@workspace/integrations-anthropic-ai/log-context";
import { createHash, type Hash } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import {
  attachmentType,
  extractAttachmentData,
  InvalidAttachment,
} from "./acquire-attachment.js";
import { captureAnalysis } from "./capture-analysis.js";
import { embeddingMetadata } from "./embeddings.js";
import { buildGraph, type GraphChunk } from "./graph.js";
import {
  tokenizerMetadata,
  transform,
  transformAttachment,
  transformAttachmentV2,
} from "./transform.js";

interface CapturePage {
  url: string;
  file: string;
}

interface HtmlPage extends CapturePage {
  sha256?: string;
  rawFile?: string;
  rawSha256?: string;
}

interface Attachment extends CapturePage {
  sha256: string;
  textFile: string;
  textSha256: string;
}

interface Capture {
  version: 1 | 2 | 3;
  configDigest: string;
  pages: HtmlPage[];
  attachments: (
    | Attachment
    | (CapturePage & { contentType: string; sha256: string })
  )[];
  legacyUrls: string[];
}

interface FileDigest {
  sha256: string;
  bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function isDigest(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function isCapturePage(value: unknown): value is CapturePage {
  return (
    isRecord(value) && isHttpUrl(value.url) && typeof value.file === "string"
  );
}

function parseCapture(value: unknown): Capture {
  if (
    !isRecord(value) ||
    (value.version !== 1 && value.version !== 2 && value.version !== 3) ||
    typeof value.configDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(value.configDigest) ||
    !Array.isArray(value.pages) ||
    (value.version !== 1 && !value.pages.length) ||
    !value.pages.every(isCapturePage) ||
    !Array.isArray(value.attachments)
  )
    throw new Error("Invalid capture.json");

  const pages = value.pages.map((page): HtmlPage => {
    const { url, file } = page;
    if (value.version === 1) return { url, file };
    if (
      !isRecord(page) ||
      !isDigest(page.sha256) ||
      !isDigest(page.rawSha256) ||
      typeof page.rawFile !== "string"
    ) {
      throw new Error("Missing page integrity information in capture.json");
    }
    return {
      url,
      file,
      sha256: page.sha256,
      rawFile: page.rawFile,
      rawSha256: page.rawSha256,
    };
  });
  const legacyUrls: string[] = [];
  const attachments: (
    | Attachment
    | (CapturePage & { contentType: string; sha256: string })
  )[] = [];
  for (const item of value.attachments) {
    if (value.version === 1 && isHttpUrl(item)) legacyUrls.push(item);
    else if (
      value.version === 3 &&
      isRecord(item) &&
      isCapturePage(item) &&
      isDigest(item.sha256) &&
      typeof item.contentType === "string" &&
      attachmentType(new URL(item.url))
    )
      attachments.push({
        url: item.url,
        file: item.file,
        sha256: item.sha256,
        contentType: item.contentType,
      });
    else if (
      value.version === 2 &&
      isRecord(item) &&
      isCapturePage(item) &&
      typeof item.textFile === "string" &&
      isDigest(item.sha256) &&
      isDigest(item.textSha256)
    ) {
      attachments.push({
        url: item.url,
        file: item.file,
        textFile: item.textFile,
        sha256: item.sha256,
        textSha256: item.textSha256,
      });
    } else throw new Error("Invalid attachment in capture.json");
  }

  const urls = new Set<string>();
  for (const { url } of [...value.pages, ...attachments]) {
    if (urls.has(url))
      throw new Error(`Duplicate capture document URL: ${url}`);
    urls.add(url);
  }
  return {
    version: value.version,
    configDigest: value.configDigest,
    pages,
    attachments,
    legacyUrls,
  };
}

async function resolveCapturePage(
  captureDir: string,
  file: string,
): Promise<string> {
  const segments = file.split("/");
  if (
    file.includes("\\") ||
    segments.some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new Error(`Invalid capture page path: ${file}`);
  }

  const path = await realpath(resolve(captureDir, file));
  const pathFromCapture = relative(captureDir, path);
  if (
    !pathFromCapture ||
    pathFromCapture === ".." ||
    pathFromCapture.startsWith(`..${sep}`) ||
    isAbsolute(pathFromCapture) ||
    !(await lstat(path)).isFile()
  ) {
    throw new Error(
      `Capture page must be a regular file inside the capture directory: ${file}`,
    );
  }
  return path;
}

async function readCapturedFile(
  directory: string,
  file: string,
  expected?: string,
) {
  const bytes = await readFile(await resolveCapturePage(directory, file));
  if (
    expected &&
    createHash("sha256").update(bytes).digest("hex") !== expected
  ) {
    throw new Error(`Capture checksum mismatch: ${file}`);
  }
  return bytes;
}

async function requireMissing(path: string): Promise<void> {
  try {
    await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Snapshot output already exists: ${path}`);
}

function compareStrings(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function jsonLines(records: unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

async function writeData(
  directory: string,
  file: string,
  contents: string,
): Promise<FileDigest> {
  const bytes = Buffer.from(contents);
  await writeFile(join(directory, file), bytes, { flag: "wx" });
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    bytes: bytes.length,
  };
}

async function writeJsonLine(
  file: FileHandle,
  hash: Hash,
  record: unknown,
): Promise<number> {
  const line = Buffer.from(`${JSON.stringify(record)}\n`);
  await file.writeFile(line);
  hash.update(line);
  return line.length;
}

async function verifyFile(path: string, expected: FileDigest): Promise<void> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const data of createReadStream(path)) {
    hash.update(data);
    bytes += data.length;
  }
  if (hash.digest("hex") !== expected.sha256 || bytes !== expected.bytes) {
    throw new Error(`Snapshot checksum or byte length mismatch: ${path}`);
  }
}

async function writeRows(
  stage: string,
  name: string,
  rows: Iterable<unknown> | AsyncIterable<unknown>,
): Promise<FileDigest> {
  const file = await open(join(stage, name), "wx");
  const hash = createHash("sha256");
  let bytes = 0;
  try {
    for await (const row of rows) bytes += await writeJsonLine(file, hash, row);
  } finally {
    await file.close();
  }
  return { sha256: hash.digest("hex"), bytes };
}

async function populateSnapshot(
  input: string,
  stage: string,
  prepare: boolean,
): Promise<void> {
  const captureDir = await realpath(input);
  const index = await resolveCapturePage(captureDir, "capture.json");
  const capture = parseCapture(JSON.parse(await readFile(index, "utf8")));
  if (capture.version === 1 && prepare) {
    throw new Error(
      "Version 1 captures contain attachment URLs only. Run crawl to prepare a full version 3 snapshot.",
    );
  }
  const sources = [...capture.pages, ...capture.attachments].sort(
    (left, right) => compareStrings(left.url, right.url),
  );
  const attachments: Array<{
    url: string;
    warning?: string;
    documentId?: string;
    file?: string;
    sha256?: string;
    bytes?: number;
  }> = [...new Set(capture.legacyUrls)]
    .sort(compareStrings)
    .map((url) => ({ url }));
  const analysis =
    capture.version === 1 ? null : await captureAnalysis(captureDir, prepare);
  const graphChunks: GraphChunk[] = [];
  const documentIds = new Set<string>();
  const chunkIds = new Set<string>();
  const documentHash = createHash("sha256");
  const chunkHash = createHash("sha256");
  let documentBytes = 0;
  let chunkBytes = 0;

  const documentFile = await open(join(stage, "documents.jsonl"), "wx");
  let chunkFile: FileHandle | undefined;
  try {
    chunkFile = await open(join(stage, "chunks.jsonl"), "wx");
    for (const page of sources) {
      const bytes = await readCapturedFile(captureDir, page.file, page.sha256);
      if ("rawFile" in page && page.rawFile) {
        if (page.rawFile !== page.file)
          await readCapturedFile(captureDir, page.rawFile, page.rawSha256);
        else if (page.rawSha256 !== page.sha256)
          throw new Error(`Inconsistent page digests for ${page.url}`);
      }
      let transformed;
      if ("contentType" in page && analysis) {
        type Outcome =
          | { text: string; pageCount: number | null }
          | { warning: string };
        const validate = (v: unknown): Outcome => {
          if (isRecord(v) && typeof v.warning === "string")
            return { warning: v.warning };
          if (
            isRecord(v) &&
            typeof v.text === "string" &&
            (v.pageCount === null || typeof v.pageCount === "number")
          )
            return { text: v.text, pageCount: v.pageCount };
          throw new Error("Invalid captured attachment extraction");
        };
        const type = attachmentType(new URL(page.url))!;
        const extracted = await analysis.result(
          ["attachment-v1", type, page.sha256, page.contentType],
          validate,
          async () => {
            try {
              return await withLogContext({ sourceUrl: safeSourceUrl(page.url) }, () => extractAttachmentData(
                type,
                bytes,
                page.contentType,
                AbortSignal.timeout(45 * 60_000),
                analysis.result,
                page.sha256,
              ));
            } catch (error) {
              if (error instanceof InvalidAttachment)
                return { warning: error.message };
              throw error;
            }
          },
        );
        if ("warning" in extracted) {
          logEvent("warn", "crawl.attachment.skipped", { sourceUrl: safeSourceUrl(page.url), reason: "invalid_attachment" });
          attachments.push({
            url: page.url,
            file: page.file,
            sha256: page.sha256,
            bytes: bytes.length,
            warning: extracted.warning,
          });
          continue;
        }
        transformed = await transformAttachment(
          page.url,
          extracted.text,
          extracted.pageCount,
        );
      } else if ("textFile" in page) {
        transformed = await transformAttachmentV2(
          page.url,
          (
            await readCapturedFile(captureDir, page.textFile, page.textSha256)
          ).toString("utf8"),
        );
      } else transformed = await transform(page.url, bytes.toString("utf8"));
      const { document, chunks } = transformed;
      if ("textFile" in page || "contentType" in page) {
        attachments.push({
          url: page.url,
          documentId: document.id,
          file: page.file,
          sha256: page.sha256,
          bytes: bytes.length,
        });
      }
      if (
        !document.id ||
        documentIds.has(document.id) ||
        document.url !== page.url
      ) {
        throw new Error(
          `Invalid document ID or URL for ${page.url}: ${document.id}`,
        );
      }
      documentIds.add(document.id);
      documentBytes += await writeJsonLine(
        documentFile,
        documentHash,
        capture.version < 3
          ? {
              id: document.id,
              url: document.url,
              title: document.title,
              blocks: document.blocks,
              ...(capture.version === 2
                ? { contentHash: document.contentHash }
                : {}),
            }
          : document,
      );
      for (const chunk of chunks) {
        if (
          !chunk.id ||
          chunkIds.has(chunk.id) ||
          chunk.documentId !== document.id ||
          chunk.url !== document.url
        ) {
          throw new Error(
            `Invalid chunk ID or document reference for ${page.url}: ${chunk.id}`,
          );
        }
        chunkIds.add(chunk.id);
        if (analysis)
          graphChunks.push({
            id: chunk.id,
            documentId: chunk.documentId,
            text: chunk.text,
          });
        chunkBytes += await writeJsonLine(chunkFile, chunkHash, chunk);
      }
    }
  } finally {
    await Promise.all([documentFile.close(), chunkFile?.close()]);
  }

  const files: Record<string, FileDigest> = {
    "documents.jsonl": {
      sha256: documentHash.digest("hex"),
      bytes: documentBytes,
    },
    "chunks.jsonl": { sha256: chunkHash.digest("hex"), bytes: chunkBytes },
    "attachments.jsonl": await writeData(
      stage,
      "attachments.jsonl",
      jsonLines(attachments),
    ),
  };
  const counts: Record<string, number> = {
    documents: documentIds.size,
    chunks: chunkIds.size,
    attachments: attachments.length,
  };
  let embeddings = null;
  let graphModel;
  if (analysis) {
    if (!graphChunks.length)
      throw new Error("Capture contains no indexable chunks");

    async function* chunkVectors() {
      for (const chunk of graphChunks) {
        const [embedding] = await analysis!.embed([chunk.text]);
        yield { chunkId: chunk.id, embedding };
      }
    }
    files["embeddings.jsonl"] = await writeRows(
      stage,
      "embeddings.jsonl",
      chunkVectors(),
    );
    embeddings = {
      file: "embeddings.jsonl",
      ...embeddingMetadata,
      count: chunkIds.size,
    };
    counts.embeddings = chunkIds.size;
    const graph = await logStage("snapshot.graph", () => buildGraph(graphChunks, analysis.embed, analysis.extract), { chunks: graphChunks.length });
    graphModel = analysis.graphModel;
    for (const [key, rows] of Object.entries({
      graph_nodes: graph.nodes,
      graph_edges:
        capture.version === 3
          ? graph.edges.map(
              ({ source_document, source_documents, ...edge }) => ({
                ...edge,
                sourceDocumentId: source_document,
                sourceDocumentIds: source_documents,
              }),
            )
          : graph.edges,
      chunk_entities: graph.chunkEntities,
    })) {
      const filename = key + ".jsonl";
      files[filename] = await writeRows(stage, filename, rows);
      counts[key] = rows.length;
    }
  }
  const manifest = {
    version: capture.version,
    pipelineVersion: capture.version === 3 ? 3 : 2,
    tokenizer: tokenizerMetadata,
    configDigest: capture.configDigest,
    files,
    counts,
    embeddings,
    graphModel,
  };

  for (const [file, digest] of Object.entries(files))
    await verifyFile(join(stage, file), digest);
  const manifestDigest = await writeData(
    stage,
    "manifest.json",
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  await verifyFile(join(stage, "manifest.json"), manifestDigest);
  logEvent("info", "snapshot.prepared", { counts, captureVersion: capture.version });
}

export async function buildSnapshot(
  input: string,
  output: string,
  options: { acquire?: () => Promise<void>; prepare?: boolean } = {},
): Promise<void> {
  const target = resolve(output);
  const parent = dirname(target);
  await requireMissing(target);
  await mkdir(parent, { recursive: true });
  const lock = join(parent, `.${basename(target)}.lock`);
  try {
    await mkdir(lock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      throw new Error(`Snapshot output is locked: ${target}`);
    }
    throw error;
  }
  try {
    await requireMissing(target);
    if (options.acquire) await logStage("crawl.acquire", options.acquire);
    const stage = await mkdtemp(join(parent, `.${basename(target)}.stage-`));
    try {
      await logStage("snapshot.build", () => populateSnapshot(resolve(input), stage, options.prepare === true), { prepare: options.prepare === true });
      await requireMissing(target);
      await rename(stage, target);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  } finally {
    await rmdir(lock);
  }
}
