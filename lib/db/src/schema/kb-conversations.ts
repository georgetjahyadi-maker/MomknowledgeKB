import { pgTable, serial, text, timestamp, jsonb, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod/v4";

export interface MessageSource {
  url: string;
  excerpt: string;
  score: number;
  sectionHeading?: string | null;
}

export interface MessagePassage {
  url: string;
  sectionHeading?: string | null;
}

export const kbConversationsTable = pgTable("kb_conversations", {
  id: text("id").primaryKey().default(sql`gen_random_uuid()`),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const kbMessagesTable = pgTable("kb_messages", {
  id: serial("id").primaryKey(),
  conversationId: text("conversation_id")
    .notNull()
    .references(() => kbConversationsTable.id, { onDelete: "cascade" }),
  role: text("role").notNull(),
  content: text("content").notNull(),
  sources: jsonb("sources").$type<MessageSource[]>(),
  passages: jsonb("passages").$type<MessagePassage[]>(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("kb_messages_conversation_id_idx").on(table.conversationId),
]);

export const insertKbConversationSchema = createInsertSchema(kbConversationsTable).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

export const insertKbMessageSchema = createInsertSchema(kbMessagesTable).omit({
  id: true,
  createdAt: true,
});

export type InsertKbConversation = z.infer<typeof insertKbConversationSchema>;
export type KbConversation = typeof kbConversationsTable.$inferSelect;
export type InsertKbMessage = z.infer<typeof insertKbMessageSchema>;
export type KbMessage = typeof kbMessagesTable.$inferSelect;
