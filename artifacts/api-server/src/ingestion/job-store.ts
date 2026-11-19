import { pool, type KbJobItem } from "@workspace/db";
import type pg from "pg";

export type JobRow = {
  id: number; kind: "ingestion" | "graph"; status: string; phase: string;
  source_id: number | null; parent_job_id: number | null; owner: string | null;
  cancel_requested: boolean; error: string | null; created_at: Date; updated_at: Date;
};
export type ItemRow = {
  id: number; job_id: number; key: string; kind: string; status: string;
  phase: string; attempts: number; document_id: number | null; node_id: number | null;
  result: KbJobItem["result"]; error: string | null;
};

type Queryable = Pick<pg.PoolClient, "query">;

export async function insertJob(
  client: Queryable, kind: "ingestion" | "graph",
  items: { key: string; documentId?: number; nodeId?: number; kind?: string }[],
  sourceId?: number, parentJobId?: number,
): Promise<number> {
  const result = await client.query<{ id: number }>(
    "INSERT INTO kb_jobs(kind,source_id,parent_job_id) VALUES($1,$2,$3) RETURNING id",
    [kind, sourceId ?? null, parentJobId ?? null],
  );
  const id = result.rows[0].id;
  await insertItems(client, id, items, kind === "ingestion" ? "url" : "document");
  return id;
}

export async function insertItems(
  client: Queryable, jobId: number,
  items: { key: string; documentId?: number; nodeId?: number; kind?: string }[],
  defaultKind: string,
): Promise<void> {
  // One statement persists the complete selection atomically with its job.
  await client.query(
    `INSERT INTO kb_job_items(job_id,key,kind,document_id,node_id)
     SELECT $1, x.key, COALESCE(x.kind,$3), x."documentId", x."nodeId"
     FROM jsonb_to_recordset($2::jsonb) AS x(key text,kind text,"documentId" integer,"nodeId" integer)
     ON CONFLICT(job_id,kind,key) DO NOTHING`,
    [jobId, JSON.stringify(items), defaultKind],
  );
}

export async function createSavedJob(kind: "ingestion" | "graph", urls?: string[], sourceId?: number): Promise<number> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const items = kind === "ingestion"
      ? [...new Set(urls)].map(key => ({ key }))
      : (await client.query<{ id: number; url: string }>("SELECT id,url FROM kb_documents ORDER BY id")).rows
          .map(d => ({ key: d.url, documentId: d.id }));
    if (!items.length) throw new Error("No documents selected");
    const id = await insertJob(client, kind, items, sourceId);
    await client.query("COMMIT");
    return id;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

export async function jobSummary(id?: number) {
  const result = await pool.query(
    `SELECT j.*, count(i.id)::int AS total,
      count(i.id) FILTER(WHERE i.status='completed')::int AS completed,
      count(i.id) FILTER(WHERE i.status='failed')::int AS failed
     FROM kb_jobs j LEFT JOIN kb_job_items i ON i.job_id=j.id
     ${id === undefined ? "" : "WHERE j.id=$1"}
     GROUP BY j.id ORDER BY j.id DESC LIMIT 30`, id === undefined ? [] : [id],
  );
  return result.rows.map(r => ({
    id: r.id, kind: r.kind, status: r.status, phase: r.phase,
    parentJobId: r.parent_job_id, error: r.error,
    total: r.total, completed: r.completed, failed: r.failed,
    createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
  }));
}

export async function controlJob(id: number, action: "cancel" | "resume"): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows: [job] } = await client.query<JobRow>("SELECT * FROM kb_jobs WHERE id=$1 FOR UPDATE", [id]);
    if (!job) { await client.query("ROLLBACK"); return; }
    if (action === "cancel" && !["completed", "failed", "cancelled"].includes(job.status)) {
      await client.query(
        `UPDATE kb_jobs SET cancel_requested=true,status=CASE WHEN owner IS NULL THEN 'cancelled' ELSE 'cancelling' END,
         updated_at=now() WHERE id=$1`, [id],
      );
      if (job.owner === null) {
        await client.query(
          "UPDATE kb_job_items SET status='cancelled',phase='cancelled',updated_at=now() WHERE job_id=$1 AND status<>'completed'", [id],
        );
      }
    } else if (action === "resume" && ["failed", "cancelled"].includes(job.status)) {
      await client.query(
        "UPDATE kb_job_items SET status='queued',phase='queued',error=NULL,updated_at=now() WHERE job_id=$1 AND status<>'completed'", [id],
      );
      await client.query(
        "UPDATE kb_jobs SET status='queued',owner=NULL,cancel_requested=false,error=NULL,updated_at=now() WHERE id=$1", [id],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}

export async function interruptJob(id: number, owner: string, status: string) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rowCount } = await client.query(
      `UPDATE kb_jobs SET status=$3,owner=NULL,error=$4,updated_at=now()
       WHERE id=$1 AND owner=$2 RETURNING id`,
      [id, owner, status, status === "cancelled" ? null : status === "retrying"
        ? "Database connection interrupted. Waiting to reacquire the ingestion lock before resuming."
        : "Job interrupted. Resume to retry unfinished work."],
    );
    if (rowCount) {
      await client.query(
        `UPDATE kb_job_items SET status=$2,phase=$3,updated_at=now()
         WHERE job_id=$1 AND ${status === "cancelled" ? "status<>'completed'" : "status='running'"}`,
        [id, status === "cancelled" ? "cancelled" : "queued", status === "cancelled" ? "cancelled" : "queued"],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally { client.release(); }
}
