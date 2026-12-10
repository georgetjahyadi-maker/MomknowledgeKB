import { logCliRun, safeError } from "@workspace/integrations-anthropic-ai/log-context";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { buildSnapshot } from "./snapshot.js";

const usage = `Usage:
  pnpm kb:crawl crawl --config <file> --out <new-dir> [--capture <new-dir>]
  pnpm kb:crawl build --input <capture-dir> --out <new-dir> [--prepare]`;

function required(value: string | undefined, flag: string): string {
  if (!value) throw new Error(`Missing required option ${flag}\n${usage}`);
  return value;
}

function contains(directory: string, path: string): boolean {
  const difference = relative(directory, path);
  return (
    !isAbsolute(difference) &&
    difference !== ".." &&
    !difference.startsWith(`..${sep}`)
  );
}

async function main([command, ...args]: string[]): Promise<void> {
  if (command === "--help" || command === "-h") {
    process.stdout.write(`${usage}\n`);
    return;
  }
  const options = {
    out: { type: "string" },
    help: { type: "boolean", short: "h" },
  } as const;

  if (command === "build") {
    const { values } = parseArgs({
      args,
      options: {
        ...options,
        input: { type: "string" },
        prepare: { type: "boolean" },
      },
    });
    if (values.help) {
      process.stdout.write(`${usage}\n`);
      return;
    }
    await buildSnapshot(
      required(values.input, "--input"),
      required(values.out, "--out"),
      { prepare: values.prepare },
    );
    return;
  }

  if (command === "crawl") {
    const { values } = parseArgs({
      args,
      options: {
        ...options,
        config: { type: "string" },
        capture: { type: "string" },
      },
    });
    if (values.help) {
      process.stdout.write(`${usage}\n`);
      return;
    }
    const config = required(values.config, "--config");
    const output = resolve(required(values.out, "--out"));
    const capture = resolve(values.capture ?? `${output}.capture`);
    if (contains(capture, output) || contains(output, capture)) {
      throw new Error(
        "Capture and snapshot output must be separate directories",
      );
    }
    await buildSnapshot(capture, output, {
      prepare: true,
      acquire: async () => {
        const { acquire } = await import("./acquire.js");
        await acquire(config, capture);
      },
    });
    return;
  }

  throw new Error(usage);
}

const args = process.argv.slice(2);
const command = args[0];
const isHelp = args.slice(1).some(arg => arg === "--help" || arg === "-h");
const run = !isHelp && (command === "crawl" || command === "build")
  ? logCliRun(`kb:crawl ${command}`, () => main(args))
  : main(args);

run.catch((error: unknown) => {
  const messages: string[] = [];
  let cause = error;
  while (cause instanceof Error) {
    const details = safeError(cause);
    messages.push(details.status !== undefined || /^API(Connection|UserAbort)/.test(cause.name)
      ? `${details.errorType}${details.status ? ` (${details.status})` : ""}` : cause.message);
    cause = cause.cause;
  }
  const message = messages.join("\n") || String(error);
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
