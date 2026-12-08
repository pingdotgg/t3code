DROP TABLE "plana_user_settings";--> statement-breakpoint
DROP INDEX "idx_plana_scoped_secrets_scope_name";--> statement-breakpoint
ALTER TABLE "plana_config_audit_log" DROP COLUMN "user_id";--> statement-breakpoint
ALTER TABLE "plana_scoped_secrets" DROP COLUMN "user_id";--> statement-breakpoint
CREATE UNIQUE INDEX "idx_plana_scoped_secrets_org_name" ON "plana_scoped_secrets" ("org_id","name");