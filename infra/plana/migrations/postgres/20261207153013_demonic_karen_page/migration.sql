CREATE TABLE "plana_config_audit_log" (
	"id" varchar(128) PRIMARY KEY,
	"org_id" varchar(128) NOT NULL,
	"user_id" varchar(255),
	"scope" varchar(32) NOT NULL,
	"action" varchar(32) NOT NULL,
	"key" varchar(255) NOT NULL,
	"actor" varchar(255) NOT NULL,
	"summary" text NOT NULL,
	"created_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plana_org_policies" (
	"org_id" varchar(128) PRIMARY KEY,
	"version" integer DEFAULT 1 NOT NULL,
	"etag" varchar(64) NOT NULL,
	"document_json" jsonb NOT NULL,
	"updated_by" varchar(255) NOT NULL,
	"created_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plana_scoped_secrets" (
	"id" varchar(128) PRIMARY KEY,
	"org_id" varchar(128) NOT NULL,
	"user_id" varchar(255) DEFAULT '' NOT NULL,
	"name" varchar(128) NOT NULL,
	"kind" varchar(16) NOT NULL,
	"ciphertext" text,
	"iv" varchar(64),
	"key_version" integer DEFAULT 1 NOT NULL,
	"provider_ref_json" jsonb,
	"updated_by" varchar(255) NOT NULL,
	"created_at" varchar(64) NOT NULL,
	"updated_at" varchar(64) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "plana_user_settings" (
	"org_id" varchar(128),
	"user_id" varchar(255),
	"settings_json" jsonb NOT NULL,
	"updated_by" varchar(255) NOT NULL,
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "plana_user_settings_pkey" PRIMARY KEY("org_id","user_id")
);
--> statement-breakpoint
CREATE INDEX "idx_plana_config_audit_org_created" ON "plana_config_audit_log" ("org_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "idx_plana_scoped_secrets_scope_name" ON "plana_scoped_secrets" ("org_id","user_id","name");--> statement-breakpoint
CREATE INDEX "idx_plana_scoped_secrets_org" ON "plana_scoped_secrets" ("org_id");