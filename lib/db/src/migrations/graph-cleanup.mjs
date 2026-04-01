/**
 * Migration: Graph Cleanup
 *
 * This idempotent migration:
 * 1. Merges duplicate graph nodes (case-insensitive by name), transferring all
 *    kb_chunk_entities and kb_graph_edges references to the canonical (lowest-id)
 *    representative before deleting duplicates.
 * 2. Normalises all remaining node names to lowercase.
 * 3. Deduplicates kb_graph_edges on (from_node_id, to_node_id, relationship),
 *    keeping the row with the lowest id in each group.
 *
 * Safe to run against a database that has already been cleaned — all statements
 * are no-ops when data is already canonical.
 *
 * IMPORTANT — run this BEFORE applying the schema push that adds the unique index
 * on kb_graph_edges (from_node_id, to_node_id, relationship). If duplicate edges
 * still exist when the unique index is created, the schema push will fail.
 *
 * Recommended order for fresh deployments:
 *   1. pnpm --filter @workspace/db run migrate-graph-cleanup
 *   2. pnpm --filter @workspace/db run push
 *
 * Usage: pnpm --filter @workspace/db run migrate-graph-cleanup
 */

import pg from "pg";

const { Pool } = pg;

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL must be set");
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function run() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // ---- Step 1: Merge duplicate nodes (case-insensitive by name) ----
    const duplicatesResult = await client.query(`
      SELECT LOWER(name) AS canonical_name, array_agg(id ORDER BY id) AS node_ids
      FROM kb_graph_nodes
      GROUP BY LOWER(name)
      HAVING COUNT(*) > 1
    `);

    let mergedCount = 0;
    for (const row of duplicatesResult.rows) {
      const [canonicalId, ...dupeIds] = row.node_ids;
      if (dupeIds.length === 0) continue;

      // Normalise canonical node name to lowercase
      await client.query(
        `UPDATE kb_graph_nodes SET name = LOWER(name) WHERE id = $1`,
        [canonicalId]
      );

      // Transfer kb_chunk_entities: remove rows that would duplicate canonical PK, then re-point
      await client.query(
        `DELETE FROM kb_chunk_entities
         WHERE node_id = ANY($1)
           AND chunk_id IN (SELECT chunk_id FROM kb_chunk_entities WHERE node_id = $2)`,
        [dupeIds, canonicalId]
      );
      await client.query(
        `UPDATE kb_chunk_entities SET node_id = $1 WHERE node_id = ANY($2)`,
        [canonicalId, dupeIds]
      );

      // Transfer kb_graph_edges from_node_id
      await client.query(
        `DELETE FROM kb_graph_edges e
         WHERE e.from_node_id = ANY($1)
           AND EXISTS (
             SELECT 1 FROM kb_graph_edges e2
             WHERE e2.from_node_id = $2
               AND e2.to_node_id = e.to_node_id
               AND e2.relationship = e.relationship
           )`,
        [dupeIds, canonicalId]
      );
      await client.query(
        `UPDATE kb_graph_edges SET from_node_id = $1 WHERE from_node_id = ANY($2)`,
        [canonicalId, dupeIds]
      );

      // Transfer kb_graph_edges to_node_id
      await client.query(
        `DELETE FROM kb_graph_edges e
         WHERE e.to_node_id = ANY($1)
           AND EXISTS (
             SELECT 1 FROM kb_graph_edges e2
             WHERE e2.to_node_id = $2
               AND e2.from_node_id = e.from_node_id
               AND e2.relationship = e.relationship
           )`,
        [dupeIds, canonicalId]
      );
      await client.query(
        `UPDATE kb_graph_edges SET to_node_id = $1 WHERE to_node_id = ANY($2)`,
        [canonicalId, dupeIds]
      );

      // Delete duplicate nodes (cascades any remaining dangling references)
      await client.query(
        `DELETE FROM kb_graph_nodes WHERE id = ANY($1)`,
        [dupeIds]
      );

      mergedCount += dupeIds.length;
    }

    // ---- Step 2: Normalise remaining uppercase node names ----
    const normalised = await client.query(
      `UPDATE kb_graph_nodes SET name = LOWER(name) WHERE name != LOWER(name)`
    );

    // ---- Step 3: Deduplicate kb_graph_edges ----
    const deduped = await client.query(`
      DELETE FROM kb_graph_edges
      WHERE id NOT IN (
        SELECT MIN(id)
        FROM kb_graph_edges
        GROUP BY from_node_id, to_node_id, relationship
      )
    `);

    await client.query("COMMIT");

    console.log(`[graph-cleanup] Merged ${mergedCount} duplicate node(s).`);
    console.log(`[graph-cleanup] Normalised ${normalised.rowCount ?? 0} node name(s) to lowercase.`);
    console.log(`[graph-cleanup] Removed ${deduped.rowCount ?? 0} duplicate edge(s).`);
    console.log("[graph-cleanup] Migration complete.");
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("[graph-cleanup] Migration failed — rolled back:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

run();
