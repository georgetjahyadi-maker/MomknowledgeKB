import { pgTable, serial, text, timestamp, integer, real, primaryKey, index, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";
import { kbChunksTable } from "./kb-chunks";
import { kbDocumentsTable } from "./kb-documents";

export const kbGraphNodesTable = pgTable("kb_graph_nodes", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  type: text("type").notNull().default("Other"),
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("kb_graph_nodes_name_idx").on(table.name),
]);

export const kbGraphEdgesTable = pgTable("kb_graph_edges", {
  id: serial("id").primaryKey(),
  fromNodeId: integer("from_node_id")
    .notNull()
    .references(() => kbGraphNodesTable.id, { onDelete: "cascade" }),
  toNodeId: integer("to_node_id")
    .notNull()
    .references(() => kbGraphNodesTable.id, { onDelete: "cascade" }),
  relationship: text("relationship").notNull(),
  weight: real("weight").notNull().default(1.0),
  sourceDocumentId: integer("source_document_id")
    .references(() => kbDocumentsTable.id, { onDelete: "set null" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("kb_graph_edges_from_idx").on(table.fromNodeId),
  index("kb_graph_edges_to_idx").on(table.toNodeId),
  index("kb_graph_edges_source_doc_idx").on(table.sourceDocumentId),
  uniqueIndex("kb_graph_edges_unique_idx").on(table.fromNodeId, table.toNodeId, table.relationship),
]);

export const kbChunkEntitiesTable = pgTable("kb_chunk_entities", {
  chunkId: integer("chunk_id")
    .notNull()
    .references(() => kbChunksTable.id, { onDelete: "cascade" }),
  nodeId: integer("node_id")
    .notNull()
    .references(() => kbGraphNodesTable.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  primaryKey({ columns: [table.chunkId, table.nodeId] }),
]);

export const insertKbGraphNodeSchema = createInsertSchema(kbGraphNodesTable).omit({
  id: true,
  createdAt: true,
});
export const insertKbGraphEdgeSchema = createInsertSchema(kbGraphEdgesTable).omit({
  id: true,
  createdAt: true,
});
export const insertKbChunkEntitySchema = createInsertSchema(kbChunkEntitiesTable).omit({
  createdAt: true,
});

export type InsertKbGraphNode = z.infer<typeof insertKbGraphNodeSchema>;
export type KbGraphNode = typeof kbGraphNodesTable.$inferSelect;
export type InsertKbGraphEdge = z.infer<typeof insertKbGraphEdgeSchema>;
export type KbGraphEdge = typeof kbGraphEdgesTable.$inferSelect;
export type InsertKbChunkEntity = z.infer<typeof insertKbChunkEntitySchema>;
export type KbChunkEntity = typeof kbChunkEntitiesTable.$inferSelect;
