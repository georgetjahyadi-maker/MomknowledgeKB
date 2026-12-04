type EmbedFn = (text: string, opts: Record<string, unknown>) => Promise<{ data: Float32Array }>;
let embedderPromise: Promise<EmbedFn> | undefined;

async function loadEmbedder(): Promise<EmbedFn> {
  const { pipeline, env } = await import("@xenova/transformers");
  env.allowLocalModels = false;
  env.useBrowserCache = false;

  const pipe = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", {
    revision: "751bff37182d3f1213fa05d7196b954e230abad9",
    quantized: true,
  });

  return pipe as unknown as EmbedFn;
}

function getEmbedder(): Promise<EmbedFn> {
  return (embedderPromise ??= loadEmbedder().catch((error: unknown) => {
    embedderPromise = undefined;
    throw error;
  }));
}

export async function generateEmbedding(text: string): Promise<number[]> {
  const embedder = await getEmbedder();
  const output = await embedder(text, { pooling: "mean", normalize: true });
  return Array.from(output.data as Float32Array);
}

export async function generateEmbeddings(texts: string[]): Promise<number[][]> {
  const results: number[][] = [];
  for (const text of texts) {
    const emb = await generateEmbedding(text);
    results.push(emb);
  }
  return results;
}
