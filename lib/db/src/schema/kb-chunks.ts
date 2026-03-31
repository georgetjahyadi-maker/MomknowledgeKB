import { pgTable, serial, text, timestamp, integer, real, index } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { kbDocumentsTable } from "./kb-documents";
import { sql } from "drizzle-orm";

export const kbChunksTable = pgTable("kb_chunks", {
  id: serial("id").primaryKey(),
  documentId: integer("document_id")
    .notNull()
    .references(() => kbDocumentsTable.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  embedding: real("embedding").array(),
  chunkIndex: integer("chunk_index").notNull(),
  sectionHeading: text("section_heading"),
  url: text("url"),
  tsVector: text("ts_vector"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("kb_chunks_document_id_idx").on(table.documentId),
]);

export const insertKbChunkSchema = createInsertSchema(kbChunksTable).omit({
  id: true,
  createdAt: true,
});

export type InsertKbChunk = z.infer<typeof insertKbChunkSchema>;
export type KbChunk = typeof kbChunksTable.$inferSelect;
