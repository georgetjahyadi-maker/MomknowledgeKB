import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import pg from "pg";
import { drizzle } from "drizzle-orm/node-postgres";
import * as schema from "../../../lib/db/src/schema/index.ts";

// Real PostgreSQL transactions in a disposable DEVELOPMENT schema. No website,
// AI-provider, production, or existing document content is accessed.
if (!process.env.DATABASE_URL || process.env.NODE_ENV === "production") {
  throw new Error("Run these integration checks with the development database only");
}
const namespace = `kb_job_test_${process.pid}_${Date.now()}`;
const require = createRequire(import.meta.url);
const bootstrap = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  options: `-c search_path=${namespace},public`,
});
const tables = ["kb_source_urls", "kb_sources", "kb_documents", "kb_chunks",
  "kb_graph_nodes", "kb_graph_edges", "kb_chunk_entities", "kb_ingestion_runs", "kb_jobs", "kb_job_items"];
let state;
globalThis.__kbJobTestPool = pool;
globalThis.__kbJobTestDb = drizzle(pool, { schema });
globalThis.__kbJobTestSchema = schema;
globalThis.__kbJobTestCrawl = async url => {
  state.crawls.push(url);
  if (state.failUrl === url) return null;
  return { page: { title: "Fixture", content: "Eligible employees have seven days of paid annual leave. ".repeat(12) } };
};
globalThis.__kbJobTestEmbed = async () => {
  state.embeddings++;
  if (state.hold) await state.hold;
  return Array(384).fill(0.1);
};
const stubs = {
  "@workspace/db": `
    export const pool=globalThis.__kbJobTestPool, db=globalThis.__kbJobTestDb;
    ${Object.keys(schema).filter(k => k.endsWith("Table")).map(k => `export const ${k}=globalThis.__kbJobTestSchema.${k};`).join("\n")}
  `,
  "./crawl.js": `export const crawlPage=(...a)=>globalThis.__kbJobTestCrawl(...a);export const isPdfUrl=()=>false;export const downloadPdf=async()=>null;`,
  "./embedder.js": `export const generateEmbedding=(...a)=>globalThis.__kbJobTestEmbed(...a);`,
  "./entity-extractor.js": `export const extractEntities=async()=>({entities:[{name:"paid leave",type:"Policy"},{name:"annual leave",type:"Policy"}],relationships:[]});`,
  "./pdf-extractor.js": `export const extractPdfText=async()=>null;`,
  "./vision-extractor.js": `export const extractTextViaVision=async()=>null;`,
  "./ssrf-guard.js": `export const assertSafeUrl=async()=>{};`,
  "../lib/logger.js": `export const logger={info(){},warn(){},error(){}};`,
  mammoth: `export default {};`,
};
const compiled = await build({
  stdin: {
    contents: `export * from "./job-worker.js";export * from "./job-store.js";`,
    resolveDir: new URL("../src/ingestion/", import.meta.url).pathname,
  },
  bundle: true, write: false, format: "esm", platform: "node",
  plugins: [{
    name: "isolated-job-fixtures",
    setup(b) {
      b.onResolve({ filter: /.*/ }, args => {
        if (Object.hasOwn(stubs, args.path)) return { path: args.path, namespace: "fixture" };
        if (args.path === "pg" || args.path.startsWith("drizzle-orm")) return { path: pathToFileURL(require.resolve(args.path)).href, external: true };
      });
      b.onLoad({ filter: /.*/, namespace: "fixture" }, args => ({ contents: stubs[args.path], loader: "js" }));
      b.onLoad({ filter: /ingestion-service\.ts$/ }, async args => ({
        contents: (await readFile(args.path, "utf8")).replace("BigInt(1_111_111_111)", `BigInt(${1_700_000_000 + process.pid})`),
        loader: "ts",
      }));
    },
  }],
});
const jobs = await import(`data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`);

await test("durable ingestion and graph lifecycle on isolated PostgreSQL", async t => {
  try {
    await bootstrap.query(`CREATE SCHEMA ${namespace}`);
    for (const table of tables) {
      await bootstrap.query(`CREATE TABLE ${namespace}.${table} (LIKE public.${table} INCLUDING ALL)`);
      if (table !== "kb_chunk_entities") {
        await bootstrap.query(`CREATE SEQUENCE ${namespace}.${table}_test_id`);
        await bootstrap.query(`ALTER TABLE ${namespace}.${table} ALTER COLUMN id SET DEFAULT nextval('${namespace}.${table}_test_id')`);
      }
    }
    const reset = async () => {
      for (const table of [...tables].reverse()) await pool.query(`TRUNCATE ${table}`);
      state = { crawls: [], embeddings: 0 };
    };
    const rawJob = async id => (await pool.query("SELECT * FROM kb_jobs WHERE id=$1", [id])).rows[0];
    const itemCounts = async id => (await pool.query(
      "SELECT status,count(*)::int AS n FROM kb_job_items WHERE job_id=$1 GROUP BY status", [id],
    )).rows;
    const until = async predicate => {
      for (let i = 0; i < 100; i++) { if (await predicate()) return; await new Promise(r => setTimeout(r, 10)); }
      assert.fail("Timed out waiting for test checkpoint");
    };

    await t.test("selection persists before processing; ten-item batches checkpoint without repeating", async () => {
      await reset();
      const urls = Array.from({ length: 12 }, (_, i) => `https://example.test/faq/${i}`);
      const id = await jobs.createSavedJob("ingestion", [...urls, urls[0]]);
      assert.equal((await jobs.jobSummary(id))[0].total, 12);
      assert.equal(state.crawls.length, 0);
      await jobs.processJobBatch();
      assert.equal(state.crawls.length, 10);
      assert.equal((await rawJob(id)).status, "queued");
      await jobs.processJobBatch();
      assert.equal(state.crawls.length, 12);
      assert.equal((await rawJob(id)).status, "completed");
      assert.deepEqual(await itemCounts(id), [{ status: "completed", n: 12 }]);
      const children = await pool.query("SELECT * FROM kb_jobs WHERE parent_job_id=$1", [id]);
      assert.equal(children.rows.length, 1);
      assert.equal(children.rows[0].kind, "graph");
    });

    await t.test("failed URL is retryable without re-fetching completed URLs", async () => {
      await reset();
      const good = "https://example.test/good", bad = "https://example.test/bad";
      state.failUrl = bad;
      const id = await jobs.createSavedJob("ingestion", [good, bad]);
      await jobs.processJobBatch();
      assert.equal((await rawJob(id)).status, "failed");
      state.failUrl = undefined;
      await jobs.controlJob(id, "resume");
      await jobs.controlJob(id, "resume");
      await jobs.processJobBatch();
      assert.deepEqual(state.crawls, [good, bad, bad]);
      assert.equal((await rawJob(id)).status, "completed");
    });

    await t.test("queued cancellation persists, resumes explicitly, and never removes completed data", async () => {
      await reset();
      const id = await jobs.createSavedJob("ingestion", ["https://example.test/cancel"]);
      await jobs.controlJob(id, "cancel");
      assert.equal((await rawJob(id)).status, "cancelled");
      await jobs.processJobBatch();
      assert.equal(state.crawls.length, 0);
      await jobs.controlJob(id, "resume");
      await jobs.processJobBatch();
      assert.equal((await rawJob(id)).status, "completed");
      await jobs.controlJob(id, "cancel");
      assert.equal((await rawJob(id)).status, "completed");
    });

    await t.test("cancelling an active URL rolls back its unfinished document and chunks", async () => {
      await reset();
      let release;
      state.hold = new Promise(r => { release = r; });
      const id = await jobs.createSavedJob("ingestion", ["https://example.test/active"]);
      const batch = jobs.processJobBatch();
      await until(() => state.embeddings > 0);
      await jobs.controlJob(id, "cancel");
      release();
      await batch;
      assert.equal((await rawJob(id)).status, "cancelled");
      assert.equal(Number((await pool.query("SELECT count(*) FROM kb_documents")).rows[0].count), 0);
      assert.equal(Number((await pool.query("SELECT count(*) FROM kb_chunks")).rows[0].count), 0);
      state.hold = undefined;
      await jobs.controlJob(id, "resume");
      await jobs.processJobBatch();
      assert.equal((await rawJob(id)).status, "completed");
    });

    await t.test("another worker cannot process work while the real advisory lock is held", async () => {
      await reset();
      let release;
      state.hold = new Promise(r => { release = r; });
      await jobs.createSavedJob("ingestion", ["https://example.test/one-owner"]);
      const batch = jobs.processJobBatch();
      await until(() => state.embeddings > 0);
      assert.equal(await jobs.processJobBatch(), false);
      release();
      await batch;
      assert.equal(state.crawls.length, 1);
    });

    await t.test("database lock-connection loss rolls back, then resumes after reacquiring", async () => {
      await reset();
      let release;
      state.hold = new Promise(r => { release = r; });
      const id = await jobs.createSavedJob("ingestion", ["https://example.test/disconnect"]);
      const batch = jobs.processJobBatch();
      await until(() => state.embeddings > 0);
      // Terminate ONLY this test's captured lock-owning PostgreSQL session.
      const pid = (await bootstrap.query(
        "SELECT pid FROM pg_locks WHERE locktype='advisory' AND objid=$1 AND granted",
        [1_700_000_000 + process.pid],
      )).rows[0]?.pid;
      assert.ok(Number.isInteger(pid));
      await bootstrap.query("SELECT pg_terminate_backend($1)", [pid]);
      await new Promise(r => setTimeout(r, 30));
      release();
      await batch;
      assert.equal((await rawJob(id)).status, "retrying");
      assert.equal(Number((await pool.query("SELECT count(*) FROM kb_documents")).rows[0].count), 0);
      state.hold = undefined;
      await pool.query("UPDATE kb_jobs SET updated_at=now()-interval '20 seconds' WHERE id=$1", [id]);
      await jobs.processJobBatch();
      assert.equal((await rawJob(id)).status, "completed");
      assert.equal(Number((await pool.query("SELECT count(*) FROM kb_documents")).rows[0].count), 1);
    });

    await t.test("a stale running owner is recovered from committed checkpoints after a restart", async () => {
      await reset();
      const id = await jobs.createSavedJob("ingestion", ["https://example.test/restart"]);
      await pool.query("UPDATE kb_jobs SET status='running',owner='dead-process' WHERE id=$1", [id]);
      await pool.query("UPDATE kb_job_items SET status='running' WHERE job_id=$1", [id]);
      await jobs.processJobBatch();
      assert.equal((await rawJob(id)).status, "completed");
      assert.equal(state.crawls.length, 1);
    });

    await t.test("graph job checkpoints document extraction, node embeddings, then links separately", async () => {
      await reset();
      const parent = await jobs.createSavedJob("ingestion", ["https://example.test/graph"]);
      await jobs.processJobBatch();
      const graphId = (await pool.query("SELECT id FROM kb_jobs WHERE parent_job_id=$1", [parent])).rows[0].id;
      await jobs.processJobBatch();
      assert.equal((await rawJob(graphId)).phase, "embeddings");
      await jobs.processJobBatch();
      const embedded = state.embeddings;
      assert.equal((await rawJob(graphId)).phase, "links");
      await jobs.processJobBatch();
      assert.equal((await rawJob(graphId)).status, "completed");
      assert.equal(state.embeddings, embedded);
      assert.equal(Number((await pool.query("SELECT count(*) FROM kb_graph_edges WHERE relationship='RELATED_TO'")).rows[0].count), 2);
      await jobs.controlJob(graphId, "resume");
      assert.equal((await rawJob(graphId)).status, "completed");
    });
  } finally {
    await pool.end();
    await bootstrap.query(`DROP SCHEMA IF EXISTS ${namespace} CASCADE`);
    await bootstrap.end();
    for (const key of Object.keys(globalThis).filter(k => k.startsWith("__kbJobTest"))) delete globalThis[key];
  }
});
