import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

type Level = "debug" | "info" | "warn" | "error";
type Fields = Record<string, unknown>;
type Sink = Record<Level, (fields: Fields, message: string) => void>;
const context = new AsyncLocalStorage<{
  fields: Fields;
  sink?: Sink;
  entryFields?: () => Fields;
}>();
const levels = ["trace", "debug", "info", "warn", "error", "fatal", "silent"];

export function withLogContext<T>(
  fields: Fields,
  work: () => T,
  sink?: Sink,
  entryFields?: () => Fields,
): T {
  const current = context.getStore();
  return context.run(
    {
      fields: { ...current?.fields, ...fields },
      sink: sink ?? current?.sink,
      entryFields: entryFields ?? current?.entryFields,
    },
    work,
  );
}

export function logContext(): Fields {
  const current = context.getStore();
  return { ...current?.entryFields?.(), ...current?.fields };
}

export function bindLogContext<T>(work: () => T): () => T {
  return AsyncLocalStorage.bind(work);
}

export function logEvent(
  level: Level,
  event: string,
  fields: Fields = {},
): void {
  const current = context.getStore();
  const record = { ...logContext(), ...fields, event };
  if (current?.sink) {
    current.sink[level](record, event);
    return;
  }
  const threshold = levels.indexOf(process.env.LOG_LEVEL ?? "info");
  if (levels.indexOf(level) >= (threshold < 0 ? 2 : threshold)) {
    process.stderr.write(
      JSON.stringify({
        time: new Date().toISOString(),
        level,
        pid: process.pid,
        ...record,
      }) + "\n",
    );
  }
}

export function safeSourceUrl(value: string): string | undefined {
  try {
    const { origin, pathname } = new URL(value);
    return origin + pathname;
  } catch {
    return undefined;
  }
}

export function safeError(error: unknown) {
  if (!(error instanceof Error)) return { errorType: "UnknownError" };
  return {
    errorType: error.name === "Error" ? error.constructor.name : error.name,
    ...("status" in error && typeof error.status === "number"
      ? { status: error.status }
      : {}),
    ...("code" in error && typeof error.code === "string"
      ? { errorCode: error.code }
      : {}),
  };
}

export async function logCliRun<T>(
  entrypoint: string,
  work: () => Promise<T>,
): Promise<T> {
  return withLogContext({ entrypoint, runId: randomUUID() }, async () => {
    const started = performance.now();
    logEvent("info", "cli.run.started");
    try {
      const result = await work();
      logEvent("info", "cli.run.finished", {
        outcome: "success",
        durationMs: Math.round(performance.now() - started),
      });
      return result;
    } catch (error) {
      logEvent("error", "cli.run.finished", {
        outcome: "failed",
        durationMs: Math.round(performance.now() - started),
        ...safeError(error),
      });
      throw error;
    }
  });
}

export async function logStage<T>(
  stage: string,
  work: () => Promise<T>,
  fields: Fields = {},
): Promise<T> {
  const started = performance.now();
  logEvent("info", "pipeline.stage.started", { stage, ...fields });
  try {
    const result = await work();
    logEvent("info", "pipeline.stage.finished", {
      stage,
      ...fields,
      outcome: "success",
      durationMs: Math.round(performance.now() - started),
    });
    return result;
  } catch (error) {
    logEvent("warn", "pipeline.stage.finished", {
      stage,
      ...fields,
      outcome: "failed",
      durationMs: Math.round(performance.now() - started),
      ...safeError(error),
    });
    throw error;
  }
}
