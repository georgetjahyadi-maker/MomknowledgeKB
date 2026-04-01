import { pgTable, serial, text, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const kbSourceUrlsTable = pgTable("kb_source_urls", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  url: text("url").notNull().unique(),
  defaultDepth: integer("default_depth").notNull().default(2),
  lastScannedAt: timestamp("last_scanned_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertKbSourceUrlSchema = createInsertSchema(kbSourceUrlsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertKbSourceUrl = z.infer<typeof insertKbSourceUrlSchema>;
export type KbSourceUrl = typeof kbSourceUrlsTable.$inferSelect;
