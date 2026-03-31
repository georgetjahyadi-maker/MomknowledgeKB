import { pgTable, serial, text, timestamp, integer, index, customType } from "drizzle-orm/pg-core";
import { vector } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { sql } from "drizzle-orm";
import { kbDocumentsTable } from "./kb-documents";

const tsvector = customType<{ data: string; driverData: string }>({
  dataType() {
    return "tsvector";
  },
});

export const kbChunksTable = pgTable("kb_chunks", {
  id: serial("id").primaryKey(),
  documentId: integer("document_id")
    .notNull()
    .references(() => kbDocumentsTable.id, { onDelete: "cascade" }),
  content: text("content").notNull(),
  embedding: vector("embedding", { dimensions: 384 }),
  chunkIndex: integer("chunk_index").notNull(),
  sectionHeading: text("section_heading"),
  url: text("url"),
  searchVector: tsvector("search_vector").generatedAlwaysAs(
    sql`to_tsvector('english', content)`
  ),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("kb_chunks_document_id_idx").on(table.documentId),
  index("kb_chunks_search_vector_gin_idx").using("gin", table.searchVector),
]);

export const insertKbChunkSchema = createInsertSchema(kbChunksTable).omit({
  id: true,
  createdAt: true,
});

export type InsertKbChunk = z.infer<typeof insertKbChunkSchema>;
export type KbChunk = typeof kbChunksTable.$inferSelect;
