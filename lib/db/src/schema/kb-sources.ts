import { pgTable, serial, text, timestamp, integer } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export const kbSourcesTable = pgTable("kb_sources", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  baseUrl: text("base_url").notNull().unique(),
  scanDepth: integer("scan_depth").notNull().default(2),
  lastScannedAt: timestamp("last_scanned_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertKbSourceSchema = createInsertSchema(kbSourcesTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export type InsertKbSource = z.infer<typeof insertKbSourceSchema>;
export type KbSource = typeof kbSourcesTable.$inferSelect;
