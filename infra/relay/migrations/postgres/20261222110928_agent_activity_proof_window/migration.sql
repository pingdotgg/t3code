ALTER TABLE "relay_agent_activity_rows" ADD COLUMN "proof_window_start" integer;--> statement-breakpoint
ALTER TABLE "relay_agent_activity_rows" ADD COLUMN "proof_jtis" text[];--> statement-breakpoint
ALTER TABLE "relay_agent_activity_rows" ADD COLUMN "previous_proof_jtis" text[];