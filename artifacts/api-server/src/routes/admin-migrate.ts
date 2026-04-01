import { Router, type IRouter } from "express";
import pg from "pg";
import { pool } from "@workspace/db";
import { z } from "zod";

const router: IRouter = Router();

const migrateSchema = z.object({
  sourceDbUrl: z.string().min(1),
});

const COLS = {
  kb_source_urls: "id, name, url, default_depth, last_scanned_at, created_at, updated_at",
  kb_graph_nodes: "id, name, type, description, created_at",
  kb_documents:
    "id, url, title, type, content_hash, raw_content, page_count, last_crawled_at, created_at, updated_at, source_id",
  kb_chunks:
    "id, document_id, content, embedding, chunk_index, section_heading, url, created_at",
  kb_graph_edges:
    "id, from_node_id, to_node_id, relationship, weight, source_document_id, created_at",
  kb_chunk_entities: "chunk_id, node_id, created_at",
} as const;

type TableName = keyof typeof COLS;

router.post("/admin/migrate-from-dev", async (req, res) => {
  const token = req.headers.authorization?.replace("Bearer ", "").trim();
  const expected = process.env.MIGRATION_TOKEN;

  if (!expected || token !== expected) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const parsed = migrateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: "sourceDbUrl is required" });
    return;
  }

  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders();

  const send = (msg: string) => res.write(`data: ${msg}\n\n`);

  const src = new pg.Pool({ connectionString: parsed.data.sourceDbUrl, ssl: { rejectUnauthorized: false } });

  try {
    send("Connecting to source database...");
    await src.query("SELECT 1");
    send("Connected.");

    send("Clearing local KB tables (truncating in dependency order)...");
    await pool.query(`
      TRUNCATE kb_chunk_entities, kb_graph_edges, kb_chunks, kb_documents, kb_graph_nodes
      RESTART IDENTITY CASCADE
    `);

    for (const table of Object.keys(COLS) as TableName[]) {
      send(`Copying ${table}...`);
      const cols = COLS[table];
      const { rows } = await src.query(`SELECT ${cols} FROM ${table}`);
      if (rows.length === 0) {
        send(`  → ${table}: 0 rows, skipped.`);
        continue;
      }

      const colList = cols.split(", ");
      const batchSize = 500;
      let inserted = 0;

      for (let i = 0; i < rows.length; i += batchSize) {
        const batch = rows.slice(i, i + batchSize);
        const placeholders = batch
          .map(
            (_, ri) =>
              `(${colList.map((_, ci) => `$${ri * colList.length + ci + 1}`).join(", ")})`
          )
          .join(", ");
        const values = batch.flatMap((row) =>
          colList.map((col) => {
            const v = row[col];
            if (col === "embedding" && Array.isArray(v)) {
              return `[${v.join(",")}]`;
            }
            return v;
          })
        );

        const insertSql =
          table === "kb_source_urls"
            ? `INSERT INTO ${table} (${cols}) VALUES ${placeholders} ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, url = EXCLUDED.url, default_depth = EXCLUDED.default_depth`
            : `INSERT INTO ${table} (${cols}) VALUES ${placeholders} ON CONFLICT DO NOTHING`;

        await pool.query(insertSql, values);
        inserted += batch.length;
      }

      send(`  → ${table}: ${inserted} rows copied.`);
    }

    send("Resetting sequences...");
    for (const table of ["kb_source_urls", "kb_graph_nodes", "kb_documents", "kb_chunks", "kb_graph_edges"] as const) {
      await pool.query(`
        SELECT setval(
          pg_get_serial_sequence('${table}', 'id'),
          COALESCE((SELECT MAX(id) FROM ${table}), 0) + 1,
          false
        )
      `);
    }

    send("Migration complete!");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    send(`ERROR: ${msg}`);
  } finally {
    await src.end();
    res.end();
  }
});

export default router;
