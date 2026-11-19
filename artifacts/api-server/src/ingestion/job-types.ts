export const JOB_BATCH_SIZE = 10;
export const JOB_POLL_MS = 3_000;
export const JOB_HEARTBEAT_MS = 10_000;

export class JobCancelledError extends Error {
  constructor() { super("Cancellation requested"); this.name = "JobCancelledError"; }
}

export function isRecoverableDatabaseError(error: unknown): boolean {
  const e = error as { code?: string; message?: string; cause?: unknown };
  if (!e || typeof e !== "object") return false;
  return Boolean(e.code && (/^08/.test(e.code) || ["57P01", "57P02", "57P03", "53300", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"].includes(e.code)))
    || /connection (?:terminated|closed|lost)|database lock connection was lost|server closed the connection|connection error/i.test(e.message ?? "")
    || Boolean(e.cause && e.cause !== error && isRecoverableDatabaseError(e.cause));
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; aa += a[i] ** 2; bb += b[i] ** 2; }
  return aa && bb ? dot / Math.sqrt(aa * bb) : 0;
}
