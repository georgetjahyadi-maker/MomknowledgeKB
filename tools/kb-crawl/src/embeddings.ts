import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const embeddingMetadata = {
  model: "Xenova/all-MiniLM-L6-v2",
  revision: "751bff37182d3f1213fa05d7196b954e230abad9",
  dimensions: 384,
} as const;

type EmbedText = (text: string) => Promise<{ data: Float32Array; dims: number[] }>;

async function loadModel(): Promise<EmbedText> {
  const { env, pipeline } = await import("@xenova/transformers");
  const cacheDirectory = resolve(
    process.env["KB_CRAWL_MODEL_CACHE"] ||
      join(process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache"), "kb-crawl", "models"),
  );
  const offline = process.env["KB_CRAWL_MODEL_OFFLINE"] === "1";
  // Transformers.js requires local model lookups when local_files_only is set.
  // Use a revision-specific path for those lookups as well as the model cache.
  env.allowLocalModels = offline;
  env.localModelPath = join(cacheDirectory, "revisions", embeddingMetadata.revision);
  env.useBrowserCache = false;
  const model = await pipeline("feature-extraction", embeddingMetadata.model, {
    revision: embeddingMetadata.revision,
    quantized: true,
    cache_dir: cacheDirectory,
    local_files_only: offline,
  });
  return async (text) => {
    const output = await model(text, { pooling: "mean", normalize: true });
    if (!(output.data instanceof Float32Array)) {
      throw new Error("Embedding model returned an unexpected tensor data type");
    }
    return { data: output.data, dims: output.dims };
  };
}

export function createEmbedTexts(load: () => Promise<EmbedText>) {
  let modelPromise: Promise<EmbedText> | undefined;
  return async (texts: string[]): Promise<number[][]> => {
    if (texts.length === 0) return [];
    const model = await (modelPromise ??= load().catch(error => { modelPromise = undefined; throw error; }));
    const vectors: number[][] = [];
    // Padded batch inference changes this quantized model's outputs. Embed one
    // text at a time so results match the live query embedder regardless of batch.
    for (const text of texts) {
      const { data, dims } = await model(text);
      if (
        dims.length !== 2 || dims[0] !== 1 || dims[1] !== embeddingMetadata.dimensions ||
        data.length !== embeddingMetadata.dimensions || data.some(value => !Number.isFinite(value))
      ) {
        throw new Error(`Expected a finite ${embeddingMetadata.dimensions}-dimensional embedding`);
      }
      vectors.push(Array.from(data));
    }
    return vectors;
  };
}

export const embedTexts = createEmbedTexts(loadModel);
