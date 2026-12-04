import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { embeddingMetadata, embedTexts } from "./embeddings.js";
import {
  extractGraphChunk,
  getGraphExtractionMetadata,
  validateGraphExtraction,
  type GraphChunk,
} from "./graph-extraction.js";

function digest(input: string) {
  return createHash("sha256").update(input).digest("hex");
}

async function readRecord(file: string): Promise<unknown> {
  if (!(await lstat(file)).isFile())
    throw new Error(`Expected a regular capture file: ${file}`);
  return JSON.parse(await readFile(file, "utf8"));
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function publish(file: string, value: unknown) {
  const temp = file + "." + randomUUID();
  const handle = await open(temp, "wx");
  try {
    await handle.writeFile(JSON.stringify(value));
    // A concurrent preparer may finish first. Both builds use the winning record.
    await link(temp, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await handle.close();
    await rm(temp, { force: true });
  }
}

function vector(value: unknown): number[] {
  if (
    !Array.isArray(value) ||
    value.length !== embeddingMetadata.dimensions ||
    !value.every((v) => typeof v === "number" && Number.isFinite(v)) ||
    !value.some((v) => v !== 0)
  ) {
    throw new Error("Invalid captured embedding vector");
  }
  return value;
}

export async function captureAnalysis(capture: string, prepare: boolean) {
  const directory = join(capture, "analysis-v1");
  if (prepare) {
    try {
      await mkdir(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  const absent = () =>
    new Error(
      "Capture has incomplete model results. Run build --prepare to finish preprocessing.",
    );
  const info = await lstat(directory).catch((error) => {
    if (missing(error)) throw absent();
    throw error;
  });
  if (!info.isDirectory())
    throw new Error("Expected a model results directory in capture");

  const settingsFile = join(directory, "graph-model.json");
  const configured = getGraphExtractionMetadata();
  if (prepare) await publish(settingsFile, configured);
  const settings = await readRecord(settingsFile).catch((error) => {
    if (missing(error)) throw absent();
    throw error;
  });
  if (
    !settings ||
    typeof settings !== "object" ||
    !("model" in settings) ||
    typeof settings.model !== "string" ||
    !("promptVersion" in settings) ||
    settings.promptVersion !== configured.promptVersion
  ) {
    throw new Error("Unsupported captured graph model settings");
  }
  const graphModel = {
    model: settings.model,
    promptVersion: configured.promptVersion,
  };
  if (prepare && graphModel.model !== configured.model) {
    throw new Error(
      `Capture uses graph model ${graphModel.model}. Set KB_CRAWL_GRAPH_MODEL to that model to resume.`,
    );
  }

  async function result<T>(
    key: unknown[],
    validate: (value: unknown) => T,
    produce: () => Promise<T>,
  ): Promise<T> {
    const id = digest(JSON.stringify(key));
    const file = join(directory, id + ".json");
    const read = async () => {
      const record = await readRecord(file);
      if (
        !record ||
        typeof record !== "object" ||
        !("value" in record) ||
        !("sha256" in record) ||
        digest(JSON.stringify([id, record.value])) !== record.sha256
      ) {
        throw new Error(`Capture model result checksum mismatch: ${id}`);
      }
      return validate(record.value);
    };
    try {
      return await read();
    } catch (error) {
      if (!missing(error)) throw error;
      if (!prepare) throw absent();
    }
    const value = validate(await produce());
    await publish(file, { value, sha256: digest(JSON.stringify([id, value])) });
    return read();
  }

  return {
    result,
    graphModel,
    async embed(texts: string[]) {
      const vectors: number[][] = [];
      for (const text of texts) {
        vectors.push(
          await result(
            ["embedding", embeddingMetadata, text],
            vector,
            async () => (await embedTexts([text]))[0],
          ),
        );
      }
      return vectors;
    },
    async extract(chunk: GraphChunk) {
      return result(
        ["graph", graphModel, chunk.text],
        validateGraphExtraction,
        () => extractGraphChunk(chunk),
      );
    },
  };
}
