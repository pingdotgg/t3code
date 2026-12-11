CREATE TABLE "relay_spacetime_hosts" (
	"user_id" varchar(191),
	"environment_id" varchar(191),
	"server" text NOT NULL,
	"control_database" varchar(64) NOT NULL,
	"host_identity" varchar(66) NOT NULL,
	"created_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_spacetime_hosts_pkey" PRIMARY KEY("user_id","environment_id")
);
--> statement-breakpoint
CREATE TABLE "relay_spacetime_tunnels" (
	"user_id" varchar(191),
	"environment_id" varchar(191),
	"client_proof_key_thumbprint" varchar(128),
	"database" varchar(64) NOT NULL,
	"allowed_until" varchar(64) NOT NULL,
	"created_at" varchar(64) NOT NULL,
	CONSTRAINT "relay_spacetime_tunnels_pkey" PRIMARY KEY("user_id","environment_id","client_proof_key_thumbprint")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "idx_relay_spacetime_tunnels_database" ON "relay_spacetime_tunnels" ("database");--> statement-breakpoint
CREATE INDEX "idx_relay_spacetime_tunnels_allowed_until" ON "relay_spacetime_tunnels" ("allowed_until");