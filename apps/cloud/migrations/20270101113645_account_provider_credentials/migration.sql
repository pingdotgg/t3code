CREATE TABLE "cabricode_account_provider_credentials" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"provider" text NOT NULL,
	"label" text NOT NULL,
	"env_var_name" text NOT NULL,
	"secret_encrypted" text NOT NULL,
	"secret_hint" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_account_provider_credentials_provider" CHECK ("provider" in ('anthropic', 'openai', 'google', 'openrouter', 'custom')),
	CONSTRAINT "cabricode_account_provider_credentials_label" CHECK (char_length("label") between 1 and 80),
	CONSTRAINT "cabricode_account_provider_credentials_env_form" CHECK ("env_var_name" ~ '^[A-Z][A-Z0-9_]{1,63}$'),
	CONSTRAINT "cabricode_account_provider_credentials_hint" CHECK (char_length("secret_hint") between 1 and 5)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_account_provider_credentials_env" ON "cabricode_account_provider_credentials" ("user_id","env_var_name");--> statement-breakpoint
ALTER TABLE "cabricode_account_provider_credentials" ADD CONSTRAINT "cabricode_account_provider_credentials_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;