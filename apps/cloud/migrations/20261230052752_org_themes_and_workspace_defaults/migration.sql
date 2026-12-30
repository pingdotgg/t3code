CREATE TABLE "cabricode_org_themes" (
	"id" text PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"theme_id" text NOT NULL,
	"label" text NOT NULL,
	"definition_json" text NOT NULL,
	"created_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_org_themes_theme_id" CHECK ("theme_id" ~ '^[a-z0-9][a-z0-9-]{0,62}$' and "theme_id" not in ('light', 'dark', 'system', 'ocean', 'grove', 'ember', 'iris', 'stock', 'default'))
);
--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_theme_id" text;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_theme_set_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "theme_locked" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_appearance" text;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_appearance_set_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_sidebar_row_layout_json" text;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_sidebar_row_layout_set_at" timestamp(3) with time zone;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "recommended_models_json" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "hidden_models_json" text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_provider" text;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD COLUMN "default_model" text;--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_org_themes_org_theme_uidx" ON "cabricode_org_themes" ("org_id","theme_id");--> statement-breakpoint
ALTER TABLE "cabricode_org_themes" ADD CONSTRAINT "cabricode_org_themes_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_org_themes" ADD CONSTRAINT "cabricode_org_themes_created_by_user_id_user_id_fkey" FOREIGN KEY ("created_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_default_appearance" CHECK ("default_appearance" is null or "default_appearance" in ('light', 'dark', 'system'));--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_theme_locked" CHECK (not "theme_locked" or "default_theme_id" is not null);--> statement-breakpoint
ALTER TABLE "cabricode_org_settings" ADD CONSTRAINT "cabricode_org_settings_default_model" CHECK ("default_model" is null or "default_provider" is not null);