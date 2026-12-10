import { withLogContext, safeError } from "@workspace/integrations-anthropic-ai/log-context";
import crypto from "node:crypto";
import { pool } from "@workspace/db";
import type pg from "pg";
import {
  assertIngestionLockHealthy, tryAcquireIngestionLock, releaseIngestionLock,
  withIngestionClient, ingestSingleUrl, storeEntityGraphForDoc,
} from "./ingestion-service.js";
import { generateEmbedding } from "./embedder.js";
import { assertSafeUrl } from "./ssrf-guard.js";
import { insertItems, insertJob, interruptJob, type JobRow, type ItemRow } from "./job-store.js";
import {
  JOB_BATCH_SIZE, JOB_HEARTBEAT_MS, JOB_POLL_MS,
  JobCancelledError, isRecoverableDatabaseError,
} from "./job-types.js";
import { logger } from "../lib/logger.js";

const stageKind = (job: JobRow) => job.kind === "ingestion" ? "url"
  : job.phase === "documents" ? "document" : job.phase === "embeddings" ? "embedding" : "link";

async function runItem(client: pg.PoolClient, job: JobRow, item: ItemRow, check: () => void, phase: (s: string) => void) {
  if (item.kind === "url") {
    await assertSafeUrl(item.key);
    check();
    let documentId: number | undefined, chunkCount = 0, failure = "Document ingestion failed";
    const success = await withIngestionClient(client, check, () => ingestSingleUrl(item.key, event => {
      check();
      phase(event.type);
      if (event.type === "done") { documentId = event.docId; chunkCount = event.chunkCount ?? 0; }
      if (event.type === "failed") failure = event.message ?? failure;
    }, job.source_id, false));
    check();
    if (!success || !documentId) throw new Error(failure);
    return { documentId, result: { chunkCount } };
  }
  if (item.kind === "document") {
    phase("graphing");
    // Replace only this document's links, within the same transaction as the
    // checkpoint. Cancellation/restart rolls this back, preserving the old graph.
    await client.query("DELETE FROM kb_graph_edges WHERE source_document_id=$1", [item.document_id]);
    await client.query(
      "DELETE FROM kb_chunk_entities WHERE chunk_id IN (SELECT id FROM kb_chunks WHERE document_id=$1)", [item.document_id],
    );
    await withIngestionClient(client, check, () => storeEntityGraphForDoc(item.document_id!));
    return {};
  }
  if (item.kind === "embedding") {
    phase("embedding");
    const { rows: [node] } = await client.query("SELECT name,description FROM kb_graph_nodes WHERE id=$1", [item.node_id]);
    if (!node) return {};
    const vector = await generateEmbedding(node.description ? `${node.name}: ${node.description}` : node.name);
    check();
    return { result: { vector } };
  }
  phase("linking");
  // Compare persisted vectors inside PostgreSQL instead of transferring the
  // entire node/vector collection over the network for every single node.
  const { rows: related } = await client.query<{ id: number; score: number }>(
    `WITH own AS (
       SELECT n.type,((i.result->'vector')::text)::vector AS vec
       FROM kb_job_items i JOIN kb_graph_nodes n ON n.id=i.node_id
       WHERE i.job_id=$1 AND i.node_id=$2 AND i.kind='embedding'
         AND i.status='completed' AND i.result ? 'vector'
     ), candidates AS (
       SELECT i.node_id AS id,1-(((i.result->'vector')::text)::vector <=> own.vec) AS score
       FROM kb_job_items i JOIN kb_graph_nodes n ON n.id=i.node_id CROSS JOIN own
       WHERE i.job_id=$1 AND i.node_id<>$2 AND i.kind='embedding'
         AND i.status='completed' AND i.result ? 'vector' AND n.type=own.type
     ) SELECT id,score FROM candidates WHERE score>=0.88 ORDER BY score DESC,id LIMIT 5`,
    [job.id, item.node_id],
  );
  check();
  await client.query(
    "DELETE FROM kb_graph_edges WHERE from_node_id=$1 AND relationship='RELATED_TO' AND source_document_id IS NULL", [item.node_id],
  );
  for (const target of related) {
    check();
    await client.query(
      `INSERT INTO kb_graph_edges(from_node_id,to_node_id,relationship,weight)
       VALUES($1,$2,'RELATED_TO',$3) ON CONFLICT(from_node_id,to_node_id,relationship) DO NOTHING`,
      [item.node_id, target.id, target.score],
    );
  }
  return {};
}

async function advanceStage(client: pg.PoolClient, job: JobRow) {
  await client.query("BEGIN");
  try {
    // Hold the job row only for the short transition, never for model calls.
    const { rows: [current] } = await client.query<JobRow>("SELECT * FROM kb_jobs WHERE id=$1 FOR UPDATE", [job.id]);
    if (current.cancel_requested) throw new JobCancelledError();
    if (job.kind === "ingestion") {
      const { rows } = await client.query<{ document_id: number; key: string }>(
        "SELECT document_id,key FROM kb_job_items WHERE job_id=$1 AND status='completed' ORDER BY id", [job.id],
      );
      if (rows.length) {
        await insertJob(client, "graph", rows.map(r => ({ key: r.key, documentId: r.document_id })), job.source_id ?? undefined, job.id);
      }
      await client.query("UPDATE kb_jobs SET status='completed',owner=NULL,error=NULL,updated_at=now() WHERE id=$1", [job.id]);
    } else if (job.phase === "documents") {
      const { rows } = await client.query<{ id: number }>(
        "SELECT DISTINCT node_id AS id FROM kb_chunk_entities ORDER BY node_id",
      );
      await insertItems(client, job.id, rows.map(n => ({ key: String(n.id), nodeId: n.id })), "embedding");
      await client.query("UPDATE kb_jobs SET phase='embeddings',status='queued',owner=NULL,updated_at=now() WHERE id=$1", [job.id]);
    } else if (job.phase === "embeddings") {
      const { rows } = await client.query<{ node_id: number }>(
        "SELECT node_id FROM kb_job_items WHERE job_id=$1 AND kind='embedding' AND status='completed' ORDER BY id", [job.id],
      );
      await insertItems(client, job.id, rows.map(n => ({ key: String(n.node_id), nodeId: n.node_id })), "link");
      await client.query("UPDATE kb_jobs SET phase='links',status='queued',owner=NULL,updated_at=now() WHERE id=$1", [job.id]);
    } else {
      await client.query("UPDATE kb_jobs SET status='completed',owner=NULL,error=NULL,updated_at=now() WHERE id=$1", [job.id]);
    }
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK").catch(() => {}); throw error; }
}

// Exported for deterministic integration tests. One pass owns the existing
// global advisory lock and processes at most ten units before releasing it.
export async function processJobBatch(): Promise<boolean> {
  const client = await tryAcquireIngestionLock();
  if (!client) return false; // Never steal a lock from legacy ingestion/regraph.
  let job: JobRow | undefined;
  let token: string | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let heartbeatFlight: Promise<void> | undefined;
  let interruption: Error | undefined;
  let currentItem: ItemRow | undefined;
  let currentPhase = "queued";
  const check = () => {
    assertIngestionLockHealthy(client);
    if (interruption) throw interruption;
  };
  const checkControl = async () => {
    check();
    const { rows: [state] } = await pool.query<JobRow>("SELECT owner,cancel_requested FROM kb_jobs WHERE id=$1", [job!.id]);
    if (!state || state.owner !== token) throw new Error("Job ownership changed; stopping worker");
    if (state.cancel_requested) throw new JobCancelledError();
    check();
  };
  try {
    // The real lock is free: previous running owners have no authority to write
    // content. Their scoped connections have died or released the lock.
    const selection = await client.query<JobRow>(
      `SELECT * FROM kb_jobs WHERE status IN ('queued','running','retrying','cancelling')
       AND (status<>'retrying' OR updated_at < now()-interval '10 seconds')
       ORDER BY CASE WHEN owner IS NOT NULL THEN 0 ELSE 1 END,id LIMIT 1`,
    );
    job = selection.rows[0];
    if (!job) return false;
    if (job.cancel_requested) {
      await client.query("UPDATE kb_job_items SET status='cancelled',phase='cancelled' WHERE job_id=$1 AND status<>'completed'", [job.id]);
      await client.query("UPDATE kb_jobs SET status='cancelled',owner=NULL,updated_at=now() WHERE id=$1", [job.id]);
      return true;
    }
    token = crypto.randomUUID();
    await client.query("UPDATE kb_jobs SET owner=$2,status='running',error=NULL,updated_at=now() WHERE id=$1", [job.id, token]);
    await client.query("UPDATE kb_job_items SET status='queued',phase='queued' WHERE job_id=$1 AND status='running'", [job.id]);
    logger.info({ jobId: job.id, kind: job.kind, phase: job.phase }, "Background KB batch started");
    heartbeat = setInterval(() => {
      if (heartbeatFlight) return;
      heartbeatFlight = (async () => {
        await client.query("SELECT 1"); // Keep the lock connection active during model calls.
        await checkControl();
        await pool.query("UPDATE kb_jobs SET updated_at=now() WHERE id=$1 AND owner=$2", [job!.id, token]);
        if (currentItem) {
          await pool.query("UPDATE kb_job_items SET phase=$2,updated_at=now() WHERE id=$1 AND status='running'", [currentItem.id, currentPhase]);
        }
      })().catch(error => { interruption = error instanceof Error ? error : new Error(String(error)); })
        .finally(() => { heartbeatFlight = undefined; });
    }, JOB_HEARTBEAT_MS);
    heartbeat.unref();
    const batchStarted = performance.now();
    const { rows: items } = await client.query<ItemRow>(
      "SELECT * FROM kb_job_items WHERE job_id=$1 AND kind=$2 AND status='queued' ORDER BY id LIMIT $3",
      [job.id, stageKind(job), JOB_BATCH_SIZE],
    );
    for (const item of items) {
      await checkControl();
      currentItem = item;
      currentPhase = "starting";
      await client.query(
        "UPDATE kb_job_items SET status='running',phase='starting',attempts=attempts+1,error=NULL,updated_at=now() WHERE id=$1", [item.id],
      );
      const itemStarted = performance.now();
      const itemContext = { entrypoint: "kb.job", jobId: job.id, itemId: item.id, jobKind: job.kind };
      await client.query("BEGIN");
      try {
        const selectedJob = job;
        const result = await withLogContext(itemContext, () =>
          runItem(client, selectedJob, item, check, p => { currentPhase = p; }), logger);
        await checkControl();
        await client.query(
          `UPDATE kb_job_items SET status='completed',phase='completed',document_id=COALESCE($2,document_id),
           result=$3,error=NULL,updated_at=now() WHERE id=$1`, [item.id, result.documentId ?? null, JSON.stringify(result.result ?? null)],
        );
        await client.query("COMMIT"); // Content and its checkpoint commit together.
        logger.info({ ...itemContext, phase: currentPhase, durationMs: Math.round(performance.now() - itemStarted) }, "KB job item completed");
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        if (error instanceof JobCancelledError || interruption || isRecoverableDatabaseError(error)) throw error;
        await client.query(
          "UPDATE kb_job_items SET status='failed',phase='failed',error=$2,updated_at=now() WHERE id=$1",
          [item.id, error instanceof Error ? error.message.slice(0, 1000) : "Processing failed"],
        );
        logger.warn({ ...itemContext, phase: currentPhase, durationMs: Math.round(performance.now() - itemStarted), ...safeError(error) }, "KB job item failed");
      }
      currentItem = undefined;
    }
    await checkControl();
    const { rows: [counts] } = await client.query<{ pending: number; failed: number }>(
      `SELECT count(*) FILTER(WHERE status='queued')::int AS pending,
       count(*) FILTER(WHERE status='failed')::int AS failed FROM kb_job_items WHERE job_id=$1 AND kind=$2`,
      [job.id, stageKind(job)],
    );
    if (counts.pending) {
      await client.query("UPDATE kb_jobs SET status='queued',owner=NULL,updated_at=now() WHERE id=$1", [job.id]);
    } else if (counts.failed) {
      await client.query(
        "UPDATE kb_jobs SET status='failed',owner=NULL,error='Some items failed. Resume to retry unfinished items.',updated_at=now() WHERE id=$1", [job.id],
      );
    } else {
      await advanceStage(client, job);
    }
    logger.info({ jobId: job.id, pending: counts.pending, failed: counts.failed, itemCount: items.length, durationMs: Math.round(performance.now() - batchStarted) }, "KB job batch finished");
    return true;
  } catch (error) {
    // Use a fresh connection only for fenced job metadata, NEVER for content.
    // If even this fails, the next owner recovers running items from checkpoints.
    if (job && token) {
      const cause = interruption ?? error;
      const status = cause instanceof JobCancelledError ? "cancelled"
        : isRecoverableDatabaseError(cause) ? "retrying" : "failed";
      await interruptJob(job.id, token, status)
        .catch(err => logger.error({ err, jobId: job!.id }, "Could not persist interrupted job state"));
      logger.warn({ err: error, jobId: job.id, status }, "Background KB batch interrupted");
    } else { logger.warn({ err: error }, "Background KB worker could not acquire work"); }
    return false;
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    if (heartbeatFlight) await heartbeatFlight;
    await releaseIngestionLock(client);
  }
}

let timer: ReturnType<typeof setTimeout> | undefined;
let stopped = true;
let busy = false;
export function startJobWorker() {
  if (!stopped) return;
  stopped = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try { await processJobBatch(); }
    catch (error) { logger.warn({ err: error }, "KB job worker will retry after polling delay"); }
    finally {
      busy = false;
      if (!stopped) { timer = setTimeout(tick, JOB_POLL_MS); timer.unref(); }
    }
  };
  timer = setTimeout(tick, JOB_POLL_MS);
  timer.unref();
}
export function stopJobWorker() { stopped = true; if (timer) clearTimeout(timer); }
