CREATE TABLE "relay_login_sync_grants" (
	"user_id" varchar(191),
	"server_key" varchar(191),
	"version" integer NOT NULL,
	"environment_id" varchar(191) NOT NULL,
	"ciphertext" text NOT NULL,
	"revoked" boolean DEFAULT false NOT NULL,
	"updated_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_login_sync_grants_pkey" PRIMARY KEY("user_id","server_key")
);
--> statement-breakpoint
CREATE TABLE "relay_login_sync_wrap_keys" (
	"user_id" varchar(191),
	"environment_id" varchar(191),
	"public_key" text NOT NULL,
	"wrapped_key" text,
	CONSTRAINT "relay_login_sync_wrap_keys_pkey" PRIMARY KEY("user_id","environment_id")
);
