import type { ManagedPolicyDocument } from "@t3tools/contracts";
import { index, integer, jsonb, pgTable, text, varchar } from "drizzle-orm/pg-core";

export const orgPolicies = pgTable("plana_org_policies", {
  orgId: varchar("org_id", { length: 128 }).primaryKey(),
  version: integer("version").notNull().default(1),
  etag: varchar("etag", { length: 64 }).notNull(),
  documentJson: jsonb("document_json").notNull().$type<ManagedPolicyDocument>(),
  updatedBy: varchar("updated_by", { length: 255 }).notNull(),
  createdAt: varchar("created_at", { length: 64 }).notNull(),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

export const configAuditLog = pgTable(
  "plana_config_audit_log",
  {
    id: varchar("id", { length: 128 }).primaryKey(),
    orgId: varchar("org_id", { length: 128 }).notNull(),
    scope: varchar("scope", { length: 32 }).notNull(),
    action: varchar("action", { length: 32 }).notNull(),
    key: varchar("key", { length: 255 }).notNull(),
    actor: varchar("actor", { length: 255 }).notNull(),
    summary: text("summary").notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [index("idx_plana_config_audit_org_created").on(table.orgId, table.createdAt)],
);
