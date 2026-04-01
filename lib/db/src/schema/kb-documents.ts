import { pgTable, serial, text, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const kbDocumentsTable = pgTable("kb_documents", {
  id: serial("id").primaryKey(),
  url: text("url").notNull().unique(),
  title: text("title"),
  type: text("type").notNull().default("page"),
  contentHash: text("content_hash"),
  rawContent: text("raw_content"),
  pageCount: integer("page_count"),
  sourceId: integer("source_id"),
  lastCrawledAt: timestamp("last_crawled_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertKbDocumentSchema = createInsertSchema(kbDocumentsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertKbDocument = z.infer<typeof insertKbDocumentSchema>;
export type KbDocument = typeof kbDocumentsTable.$inferSelect;
