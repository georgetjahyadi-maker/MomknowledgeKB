import { pgTable, serial, text, timestamp, integer, boolean, jsonb, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const kbJobsTable = pgTable("kb_jobs", {
  id: serial("id").primaryKey(),
  kind: text("kind").notNull(),
  status: text("status").notNull().default("queued"),
  phase: text("phase").notNull().default("documents"),
  sourceId: integer("source_id"),
  parentJobId: integer("parent_job_id"),
  owner: text("owner"),
  cancelRequested: boolean("cancel_requested").notNull().default(false),
  error: text("error"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  index("kb_jobs_status_idx").on(t.status, t.id),
  uniqueIndex("kb_jobs_parent_idx").on(t.parentJobId),
]);

export const kbJobItemsTable = pgTable("kb_job_items", {
  id: serial("id").primaryKey(),
  jobId: integer("job_id").notNull().references(() => kbJobsTable.id, { onDelete: "cascade" }),
  key: text("key").notNull(),
  kind: text("kind").notNull().default("url"),
  status: text("status").notNull().default("queued"),
  attempts: integer("attempts").notNull().default(0),
  phase: text("phase").notNull().default("queued"),
  documentId: integer("document_id"),
  nodeId: integer("node_id"),
  result: jsonb("result").$type<{ vector?: number[]; chunkCount?: number }>(),
  error: text("error"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, (t) => [
  uniqueIndex("kb_job_items_key_idx").on(t.jobId, t.kind, t.key),
  index("kb_job_items_pending_idx").on(t.jobId, t.kind, t.status, t.id),
]);

export const insertKbJobSchema = createInsertSchema(kbJobsTable).omit({ id: true, createdAt: true, updatedAt: true });
export const insertKbJobItemSchema = createInsertSchema(kbJobItemsTable).omit({ id: true, updatedAt: true });
export type InsertKbJob = z.infer<typeof insertKbJobSchema>;
export type KbJob = typeof kbJobsTable.$inferSelect;
export type KbJobItem = typeof kbJobItemsTable.$inferSelect;
