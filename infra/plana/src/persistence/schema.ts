import type { ManagedPolicyDocument, SecretReference } from "@t3tools/contracts";
import { index, integer, jsonb, pgTable, text, uniqueIndex, varchar } from "drizzle-orm/pg-core";

export const orgPolicies = pgTable("plana_org_policies", {
  orgId: varchar("org_id", { length: 128 }).primaryKey(),
  version: integer("version").notNull().default(1),
  etag: varchar("etag", { length: 64 }).notNull(),
  documentJson: jsonb("document_json").notNull().$type<ManagedPolicyDocument>(),
  updatedBy: varchar("updated_by", { length: 255 }).notNull(),
  createdAt: varchar("created_at", { length: 64 }).notNull(),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

/**
 * An org's secrets. Ciphertext is AES-256-GCM encrypted with the control-plane key bound to `(orgId, name)` AAD, or
 * omitted when `kind === "reference"` delegates resolution to an external `SecretReference` (e.g. 1Password).
 */
export const scopedSecrets = pgTable(
  "plana_scoped_secrets",
  {
    id: varchar("id", { length: 128 }).primaryKey(),
    orgId: varchar("org_id", { length: 128 }).notNull(),
    name: varchar("name", { length: 128 }).notNull(),
    kind: varchar("kind", { length: 16 }).notNull().$type<"encrypted" | "reference">(),
    ciphertext: text("ciphertext"),
    iv: varchar("iv", { length: 64 }),
    keyVersion: integer("key_version").notNull().default(1),
    providerRefJson: jsonb("provider_ref_json").$type<SecretReference | null>(),
    updatedBy: varchar("updated_by", { length: 255 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_plana_scoped_secrets_org_name").on(table.orgId, table.name),
    index("idx_plana_scoped_secrets_org").on(table.orgId),
  ],
);

export const configAuditLog = pgTable(
  "plana_config_audit_log",
  {
    id: varchar("id", { length: 128 }).primaryKey(),
    orgId: varchar("org_id", { length: 128 }).notNull(),
    scope: varchar("scope", { length: 32 }).notNull().$type<"org_policy" | "org_secret">(),
    action: varchar("action", { length: 32 }).notNull(),
    key: varchar("key", { length: 255 }).notNull(),
    actor: varchar("actor", { length: 255 }).notNull(),
    summary: text("summary").notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [index("idx_plana_config_audit_org_created").on(table.orgId, table.createdAt)],
);
