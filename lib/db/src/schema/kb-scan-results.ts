import { pgTable, serial, text, timestamp, integer } from "drizzle-orm/pg-core";

export const kbScanResultsTable = pgTable("kb_scan_results", {
  id: serial("id").primaryKey(),
  scannedUrl: text("scanned_url").notNull(),
  url: text("url").notNull(),
  title: text("title"),
  resourceType: text("resource_type").notNull().default("page"),
  contentLength: integer("content_length"),
  sourceId: integer("source_id"),
  scannedAt: timestamp("scanned_at").defaultNow().notNull(),
});

export type KbScanResult = typeof kbScanResultsTable.$inferSelect;
