import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  readFile,
  readdir,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

test("crawl, offline replay and failed crawl through the CLI", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "kb-pipeline-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url!);
    if (req.url === "/gone.pdf") {
      res.statusCode = 404;
      return res.end();
    }
    if (req.url === "/v1/messages") {
      const attempt = requests.filter((url) => url === "/v1/messages").length;
      if (attempt === 1) {
        res.writeHead(429, { "retry-after": "0" });
        return res.end("{}");
      }
      if (attempt === 2) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(
          JSON.stringify({
            error: { message: "Unsupported disable_parallel_tool_use" },
          }),
        );
      }
      if (attempt === 3)
        return res.end(
          JSON.stringify({
            stop_reason: "end_turn",
            content: [{ type: "text", text: "truncated" }],
          }),
        );
      res.setHeader("content-type", "application/json");
      const input = {
        entities: [
          {
            name: "leave",
            type: "Topic",
            description: "Time away from work.",
          },
          {
            name: "approval",
            type: "Requirement",
            description: "Employer approval.",
          },
        ],
        relationships: [
          {
            subject: "missing",
            predicate: "REQUIRES",
            object: "approval",
          },
          {
            subject: "leave",
            predicate: "REQUIRES",
            object: "approval",
          },
        ],
      };
      const block =
        attempt <= 4
          ? {
              type: "text",
              text:
                "\x60\x60\x60json\n" + JSON.stringify(input) + "\n\x60\x60\x60",
            }
          : { type: "tool_use", name: "submit_result", id: "fixture", input };
      return res.end(
        JSON.stringify({ stop_reason: "end_turn", content: [block] }),
      );
    }
    if (req.url === "/file.txt") {
      res.setHeader("content-type", "text/plain");
      return res.end("Attachment paragraph about leave.");
    }
    if (req.url === "/robots.txt")
      return res.end("User-agent: *\nDisallow: /private");
    if (req.url === "/missing") {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader("content-type", "text/html");
    return res.end(`<main><h1>Leave</h1><h2 id="faq">FAQ</h2><p>Yes.</p>
      <ul><li>Parent<ul><li>Child</li></ul></li></ul>
      <p>Repeated.</p><p>Repeated.</p><p>${"leave entitlement ".repeat(400)}</p>
      <a href="/second">Second</a><a href="/second">Again</a><a href="/file.txt">TXT</a><a href="/gone.pdf">Gone</a><a href="/list.zip">ZIP</a><a href="/z.pdf">Over budget</a></main>`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const port = (server.address() as AddressInfo).port;
  // Redirect the HTTP client to the fixture *only in the test process*.
  const preload = join(dir, "transport.mjs");
  const fixtureModel = join(dir, "fixture-model.mjs");
  await writeFile(
    fixtureModel,
    `
    export const env = {};
    export async function pipeline() {
      if (process.env.REPLAY === "1") throw new Error("Model used during replay");
      return async () => ({ data: new Float32Array(384).fill(1 / Math.sqrt(384)), dims: [1, 384] });
    }
  `,
  );
  await writeFile(
    preload,
    `
    import { registerHooks } from "node:module";
    import { pathToFileURL } from "node:url";
    import axios from ${JSON.stringify(import.meta.resolve("axios"))};
    registerHooks({ resolve(specifier, context, next) {
      if (specifier === "@xenova/transformers") return { shortCircuit: true, url: pathToFileURL(${JSON.stringify(fixtureModel)}).href };
      return next(specifier, context);
    } });
    if (process.env.REPLAY === "1") globalThis.fetch = () => { throw new Error("Network used during replay"); };
    axios.defaults.adapter = async (config) => {
      if (process.env.REPLAY === "1") throw new Error("Network used during replay");
      const url = new URL(config.url);
      if (url.origin !== "https://fixture.example") throw new Error("Unexpected host");
      const res = await fetch("http://127.0.0.1:${port}" + url.pathname);
      return { data: Buffer.from(await res.arrayBuffer()), status: res.status,
        headers: Object.fromEntries(res.headers), config };
    };
  `,
  );
  async function cli(args: string[], replay = false) {
    const child = spawn(
      process.execPath,
      ["--import", preload, "--import", "tsx", "src/cli.ts", ...args],
      {
        cwd: fileURLToPath(new URL("../", import.meta.url)),
        env: {
          ...process.env,
          AI_INTEGRATIONS_ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          AI_INTEGRATIONS_ANTHROPIC_API_KEY: "fixture",
          REPLAY: replay ? "1" : "0",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stderr.on("data", (data) => {
      output += data;
    });
    child.stdout.on("data", (data) => {
      output += data;
    });
    const status = await new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    return { status, output };
  }
  const configPath = join(dir, "config.json");
  const origin = "https://fixture.example";
  const config = {
    version: 1,
    seeds: [origin + "/"],
    scopes: [{ origin, pathPrefixes: ["/"], attachmentPathPrefixes: ["/"] }],
    maxPages: 2,
    maxAttachments: 2,
    maxDepth: 1,
    delayMs: 1000,
  };
  await writeFile(configPath, JSON.stringify(config));
  const out = join(dir, "snapshot");
  const first = await cli(["crawl", "--config", configPath, "--out", out]);
  assert.equal(first.status, 0, first.output);
  const logs = first.output.split("\n").filter(line => line.startsWith("{")).map(line => JSON.parse(line));
  const runId = logs.find(row => row.event === "cli.run.started")?.runId;
  assert.ok(runId);
  const graphCalls = logs.filter(row => row.operation === "crawl.graph_extract");
  assert.ok(graphCalls.length > 0);
  assert.ok(graphCalls.every(row => row.runId === runId && row.entrypoint === "kb:crawl crawl" && row.chunkId));
  assert.ok(graphCalls.some(row => row.event === "anthropic.attempt.finished" && row.status === 200));
  assert.equal(requests.filter((path) => path === "/second").length, 1);
  const diagnostics = await readFile(
    join(out + ".capture", "diagnostics.json"),
    "utf8",
  );
  assert.equal(diagnostics.match(/Unsupported attachment type/g)?.length, 1);
  assert.match(diagnostics, /Attachment limit/);
  assert.match(diagnostics, /404/);
  assert.ok(!requests.includes("/z.pdf"));
  const replay = join(dir, "replay");
  const second = await cli(
    ["build", "--input", out + ".capture", "--out", replay],
    true,
  );
  assert.equal(second.status, 0, second.output);
  const manifestBytes = await readFile(join(out, "manifest.json"));
  const manifest = JSON.parse(manifestBytes.toString());
  assert.equal(manifest.version, 3);
  assert.equal(manifest.counts.documents, 3);
  assert.equal(requests.filter((path) => path === "/file.txt").length, 1);
  assert.ok(requests.includes("/v1/messages"));
  assert.deepEqual(
    Object.keys(manifest.files).sort(),
    [
      "documents.jsonl",
      "chunks.jsonl",
      "attachments.jsonl",
      "embeddings.jsonl",
      "graph_nodes.jsonl",
      "graph_edges.jsonl",
      "chunk_entities.jsonl",
    ].sort(),
  );
  assert.equal(manifest.counts.attachments, 1);
  for (const file of await readdir(out)) {
    const bytes = await readFile(join(out, file));
    assert.deepEqual(await readFile(join(replay, file)), bytes);
    if (file !== "manifest.json")
      assert.equal(manifest.files[file].bytes, bytes.length);
    if (file !== "manifest.json")
      assert.equal(
        manifest.files[file].sha256,
        createHash("sha256").update(bytes).digest("hex"),
      );
  }
  const records = async (file: string) =>
    (await readFile(join(out, file), "utf8"))
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  const documents = await records("documents.jsonl");
  const chunks = await records("chunks.jsonl");
  const vectors = await records("embeddings.jsonl");
  assert.deepEqual(
    vectors.map((v) => v.chunkId),
    chunks.map((c) => c.id),
  );
  assert.ok(vectors.every((v) => v.embedding.length === 384));
  assert.equal(manifest.embeddings.count, chunks.length);
  const [attachment] = await records("attachments.jsonl");
  const raw = await readFile(join(out + ".capture", attachment.file));
  assert.equal(attachment.bytes, raw.length);
  assert.equal(
    attachment.sha256,
    createHash("sha256").update(raw).digest("hex"),
  );
  assert.ok(
    chunks.some(
      (c) =>
        c.documentId === attachment.documentId &&
        c.text.includes(raw.toString()),
    ),
  );
  const captureDir = out + ".capture";
  const index = JSON.parse(
    await readFile(join(captureDir, "capture.json"), "utf8"),
  );
  // A format 2 capture has its own extracted text and shares the original model cache keys.
  const legacyText = "attachments/legacy.extracted.txt";
  await writeFile(join(captureDir, legacyText), raw);
  const legacyIndex = {
    ...index,
    version: 2,
    attachments: [
      {
        ...index.attachments[0],
        textFile: legacyText,
        textSha256: attachment.sha256,
      },
    ],
  };
  await writeFile(
    join(captureDir, "capture.json"),
    JSON.stringify(legacyIndex),
  );
  const legacyOut = join(dir, "legacy-format-2");
  const legacyRun = await cli(
    ["build", "--input", captureDir, "--out", legacyOut],
    true,
  );
  assert.equal(legacyRun.status, 0, legacyRun.output);
  const oldEdge = JSON.parse(
    (await readFile(join(legacyOut, "graph_edges.jsonl"), "utf8")).split(
      "\n",
    )[0],
  );
  assert.ok("source_document" in oldEdge);
  await writeFile(join(captureDir, "capture.json"), JSON.stringify(index));
  for (const input of [index.attachments[0].file, index.pages[0].file]) {
    const path = join(captureDir, input);
    const original = await readFile(path);
    await writeFile(path, "Changed after acquisition.");
    const failed = await cli(
      ["build", "--input", captureDir, "--out", join(dir, "damaged")],
      true,
    );
    assert.notEqual(failed.status, 0);
    assert.match(failed.output, /Capture checksum mismatch/);
    await writeFile(path, original);
  }
  const links = await records("chunk_entities.jsonl");
  const nodes = await records("graph_nodes.jsonl");
  const edges = await records("graph_edges.jsonl");
  const nodeIds = new Set(nodes.map((n) => n.id));
  const docIds = new Set(documents.map((d) => d.id));
  const chunkIds = new Set(chunks.map((c) => c.id));
  assert.equal(new Set(links.map((l) => l.chunkId)).size, chunks.length);
  assert.ok(
    links.every((l) => chunkIds.has(l.chunkId) && nodeIds.has(l.nodeId)),
  );
  assert.ok(
    edges.every(
      (e) =>
        nodeIds.has(e.fromNodeId) &&
        nodeIds.has(e.toNodeId) &&
        (!e.sourceDocumentId || docIds.has(e.sourceDocumentId)),
    ),
  );
  assert.equal(manifest.counts.graph_nodes, nodes.length);
  assert.equal(manifest.counts.graph_edges, edges.length);
  assert.equal(manifest.counts.chunk_entities, links.length);
  assert.ok(edges.length > 0);
  const analysis = join(out + ".capture", "analysis-v1");
  const cached = (await readdir(analysis)).find(
    (file) => file !== "graph-model.json",
  )!;
  const saved = await readFile(join(analysis, cached));
  await writeFile(join(analysis, cached), '{"value":[],"sha256":"bad"}');
  const corruptedOutput = join(dir, "corrupted");
  assert.match(
    (
      await cli(
        ["build", "--input", out + ".capture", "--out", corruptedOutput],
        true,
      )
    ).output,
    /checksum mismatch/,
  );
  assert.ok(!(await readdir(dir)).includes("corrupted"));
  await unlink(join(analysis, cached));
  const missing = await cli(
    ["build", "--input", out + ".capture", "--out", corruptedOutput],
    true,
  );
  assert.notEqual(missing.status, 0);
  assert.match(missing.output, /--prepare/);
  const outputs = [corruptedOutput, join(dir, "concurrent")];
  const resumed = await Promise.all(
    outputs.map((output) =>
      cli(["build", "--prepare", "--input", captureDir, "--out", output]),
    ),
  );
  for (const run of resumed) assert.equal(run.status, 0, run.output);
  for (const output of outputs)
    assert.deepEqual(
      await readFile(join(output, "manifest.json")),
      manifestBytes,
    );
  assert.deepEqual(await readFile(join(analysis, cached)), saved);
  assert.equal(new Set(chunks.map((row) => row.id)).size, chunks.length);
  assert.ok(chunks.length > 2);
  assert.ok(
    chunks.every(
      (row) =>
        row.tokenCount <= 256 &&
        documents.some((doc) => doc.id === row.documentId),
    ),
  );
  assert.ok(
    chunks.some(
      (row) =>
        row.anchor === "faq" &&
        row.sectionPath.join("/") === "Leave/FAQ" &&
        row.text.includes("Yes."),
    ),
  );
  assert.ok(chunks.some((row) => row.text.includes("  - Child")));
  assert.ok(
    documents[0].blocks.filter(
      (block: { text?: string }) => block.text === "Repeated.",
    ).length === 2,
  );
  await writeFile(
    configPath,
    JSON.stringify({ ...config, seeds: [origin + "/missing"] }),
  );
  const failed = join(dir, "failed");
  assert.notEqual(
    (await cli(["crawl", "--config", configPath, "--out", failed])).status,
    0,
  );
  assert.ok(requests.includes("/missing"));
  assert.ok(!(await readdir(dir)).includes("failed"));
  assert.deepEqual(await readFile(join(out, "manifest.json")), manifestBytes);
});

test("older HTML-only captures still replay offline as format 1", async (t) => {
  const { buildSnapshot } = await import("../src/snapshot.js");
  const dir = await mkdtemp(join(tmpdir(), "kb-legacy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(
    join(dir, "capture.json"),
    JSON.stringify({
      version: 1,
      configDigest: "a".repeat(64),
      pages: [{ url: "https://fixture.example/", file: "page.html" }],
      attachments: ["https://fixture.example/file.pdf"],
    }),
  );
  await writeFile(join(dir, "page.html"), "<p>Legacy page.</p>");
  const out = join(dir, "out");
  await buildSnapshot(dir, out);
  const manifest = JSON.parse(
    await readFile(join(out, "manifest.json"), "utf8"),
  );
  assert.equal(manifest.version, 1);
  assert.equal(manifest.embeddings, null);
  assert.equal(manifest.counts.attachments, 1);
  await assert.rejects(
    buildSnapshot(dir, join(dir, "full"), { prepare: true }),
    /Version 1.*full version 3 snapshot/,
  );
});
