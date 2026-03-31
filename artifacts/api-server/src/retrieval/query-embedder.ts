type EmbedFn = (text: string, opts: Record<string, unknown>) => Promise<{ data: Float32Array }>;
let embedderInstance: EmbedFn | null = null;

export async function embedQuery(text: string): Promise<number[]> {
  if (!embedderInstance) {
    const { pipeline, env } = await import("@xenova/transformers");
    env.allowLocalModels = false;
    env.useBrowserCache = false;
    const pipe = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", {
      quantized: true,
    });
    embedderInstance = pipe as unknown as EmbedFn;
  }

  const output = await embedderInstance(text, { pooling: "mean", normalize: true });
  return Array.from(output.data);
}
