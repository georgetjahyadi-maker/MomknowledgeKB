import { pgTable, serial, text, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const kbIngestionRunsTable = pgTable("kb_ingestion_runs", {
  id: serial("id").primaryKey(),
  startedAt: timestamp("started_at").defaultNow().notNull(),
  completedAt: timestamp("completed_at"),
  docsCrawled: integer("docs_crawled").notNull().default(0),
  docsIngested: integer("docs_ingested").notNull().default(0),
  chunksCreated: integer("chunks_created").notNull().default(0),
  status: text("status").notNull().default("running"),
});

export const insertKbIngestionRunSchema = createInsertSchema(kbIngestionRunsTable).omit({
  id: true,
  startedAt: true,
});

export type InsertKbIngestionRun = z.infer<typeof insertKbIngestionRunSchema>;
export type KbIngestionRun = typeof kbIngestionRunsTable.$inferSelect;
