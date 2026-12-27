CREATE TABLE "account" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "apikey" (
	"id" text PRIMARY KEY,
	"config_id" text DEFAULT 'default' NOT NULL,
	"name" text,
	"start" text,
	"reference_id" text NOT NULL,
	"prefix" text,
	"key" text NOT NULL,
	"refill_interval" integer,
	"refill_amount" integer,
	"last_refill_at" timestamp,
	"enabled" boolean DEFAULT true,
	"rate_limit_enabled" boolean DEFAULT true,
	"rate_limit_time_window" integer DEFAULT 60000,
	"rate_limit_max" integer DEFAULT 1200,
	"request_count" integer DEFAULT 0,
	"remaining" integer,
	"last_request" timestamp,
	"expires_at" timestamp,
	"created_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL,
	"permissions" text,
	"metadata" text
);
--> statement-breakpoint
CREATE TABLE "device_code" (
	"id" text PRIMARY KEY,
	"device_code" text NOT NULL,
	"user_code" text NOT NULL,
	"user_id" text,
	"expires_at" timestamp NOT NULL,
	"status" text NOT NULL,
	"last_polled_at" timestamp,
	"polling_interval" integer,
	"client_id" text,
	"scope" text,
	"resources" text[],
	"oauth_client_id" text
);
--> statement-breakpoint
CREATE TABLE "invitation" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"email" text NOT NULL,
	"role" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"inviter_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "jwks" (
	"id" text PRIMARY KEY,
	"public_key" text NOT NULL,
	"private_key" text NOT NULL,
	"created_at" timestamp NOT NULL,
	"expires_at" timestamp,
	"alg" text,
	"crv" text
);
--> statement-breakpoint
CREATE TABLE "member" (
	"id" text PRIMARY KEY,
	"organization_id" text NOT NULL,
	"user_id" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_access_token" (
	"id" text PRIMARY KEY,
	"token" text UNIQUE,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"refresh_id" text,
	"expires_at" timestamp,
	"created_at" timestamp,
	"revoked" timestamp,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client" (
	"id" text PRIMARY KEY,
	"client_id" text NOT NULL UNIQUE,
	"client_secret" text,
	"client_discovery_id" text,
	"disabled" boolean DEFAULT false,
	"skip_consent" boolean,
	"enable_end_session" boolean,
	"subject_type" text,
	"scopes" text[],
	"client_credentials_scopes" text[] DEFAULT '{}'::text[],
	"user_id" text,
	"created_at" timestamp,
	"updated_at" timestamp,
	"name" text,
	"uri" text,
	"icon" text,
	"contacts" text[],
	"tos" text,
	"policy" text,
	"software_id" text,
	"software_version" text,
	"software_statement" text,
	"redirect_uris" text[] NOT NULL,
	"post_logout_redirect_uris" text[],
	"backchannel_logout_uri" text,
	"backchannel_logout_session_required" boolean,
	"token_endpoint_auth_method" text,
	"application_type" text,
	"jwks" text,
	"jwks_uri" text,
	"grant_types" text[],
	"response_types" text[],
	"require_pkce" boolean,
	"dpop_bound_access_tokens" boolean DEFAULT false,
	"reference_id" text,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "oauth_client_assertion" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_client_resource" (
	"id" text PRIMARY KEY,
	"client_id" text NOT NULL,
	"resource_id" text NOT NULL,
	"metadata" jsonb,
	"created_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "oauth_consent" (
	"id" text PRIMARY KEY,
	"client_id" text NOT NULL,
	"user_id" text,
	"reference_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"scopes" text[] NOT NULL,
	"created_at" timestamp,
	"updated_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "oauth_refresh_token" (
	"id" text PRIMARY KEY,
	"token" text NOT NULL UNIQUE,
	"client_id" text NOT NULL,
	"session_id" text,
	"user_id" text NOT NULL,
	"reference_id" text,
	"authorization_code_id" text,
	"resources" text[],
	"requested_user_info_claims" text[],
	"expires_at" timestamp,
	"created_at" timestamp,
	"revoked" timestamp,
	"rotated_at" timestamp,
	"rotation_replay_response" text,
	"rotation_replay_expires_at" timestamp,
	"auth_time" timestamp,
	"confirmation" jsonb,
	"scopes" text[] NOT NULL
);
--> statement-breakpoint
CREATE TABLE "oauth_resource" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL UNIQUE,
	"name" text NOT NULL,
	"access_token_ttl" integer,
	"refresh_token_ttl" integer,
	"signing_algorithm" text,
	"signing_key_id" text,
	"allowed_scopes" text[],
	"custom_claims" jsonb,
	"dpop_bound_access_tokens_required" boolean DEFAULT false,
	"disabled" boolean DEFAULT false,
	"created_at" timestamp,
	"updated_at" timestamp,
	"policy_version" integer DEFAULT 1,
	"metadata" jsonb
);
--> statement-breakpoint
CREATE TABLE "organization" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"slug" text NOT NULL UNIQUE,
	"logo" text,
	"created_at" timestamp NOT NULL,
	"metadata" text,
	"suspended_at" timestamp
);
--> statement-breakpoint
CREATE TABLE "rate_limit" (
	"id" text PRIMARY KEY,
	"key" text NOT NULL UNIQUE,
	"count" integer NOT NULL,
	"last_request" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL UNIQUE,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	"active_organization_id" text,
	"impersonated_by" text
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY,
	"name" text NOT NULL,
	"email" text NOT NULL UNIQUE,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	"role" text,
	"banned" boolean DEFAULT false,
	"ban_reason" text,
	"ban_expires" timestamp
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text,
	"actor_user_id" text,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"ip_address" text,
	"user_agent" text,
	"metadata_json" jsonb NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_dpop_proofs" (
	"thumbprint" text,
	"jti" text,
	"iat" integer NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	CONSTRAINT "cabricode_dpop_proofs_pkey" PRIMARY KEY("thumbprint","jti")
);
--> statement-breakpoint
CREATE TABLE "cabricode_environment_credentials" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"link_id" uuid NOT NULL,
	"credential_hash" text NOT NULL UNIQUE,
	"revoked_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_environment_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"access_level" text NOT NULL,
	"granted_by_user_id" text,
	"revoked_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_environment_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"environment_label" text NOT NULL,
	"environment_public_key" text NOT NULL,
	"endpoint_key" text NOT NULL,
	"provider_kind" text NOT NULL,
	"http_base_url" text NOT NULL,
	"ws_base_url" text NOT NULL,
	"managed_tunnels_enabled" boolean NOT NULL,
	"revoked_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_host_requests" (
	"request_id" text PRIMARY KEY,
	"environment_id" text NOT NULL,
	"environment_public_key" text NOT NULL,
	"host_key_thumbprint" text NOT NULL,
	"address_digest" text NOT NULL,
	"network_digest" text NOT NULL,
	"managed_tunnels_enabled" boolean NOT NULL,
	"reported_json" jsonb NOT NULL,
	"status" text NOT NULL,
	"approver_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp(3) with time zone NOT NULL,
	"expires_at" timestamp(3) with time zone NOT NULL,
	"decided_at" timestamp(3) with time zone
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_assignees" (
	"issue_id" uuid,
	"user_id" text,
	CONSTRAINT "cabricode_issue_assignees_pkey" PRIMARY KEY("issue_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"issue_id" uuid NOT NULL,
	"author_user_id" text,
	"body" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"issue_id" uuid NOT NULL,
	"actor_user_id" text,
	"kind" text NOT NULL,
	"detail" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_label_assignments" (
	"issue_id" uuid,
	"label_id" uuid,
	CONSTRAINT "cabricode_issue_label_assignments_pkey" PRIMARY KEY("issue_id","label_id")
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_labels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"scope_id" uuid NOT NULL,
	"name" text NOT NULL,
	"color" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_reactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"issue_id" uuid NOT NULL,
	"comment_id" uuid,
	"user_id" text NOT NULL,
	"content" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_issue_reactions_once" UNIQUE NULLS NOT DISTINCT("issue_id","comment_id","user_id","content")
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_repo_bindings" (
	"org_id" text,
	"canonical_repo_key" text,
	"scope_id" uuid NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_issue_repo_bindings_pkey" PRIMARY KEY("org_id","canonical_repo_key")
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_scopes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"key" text NOT NULL UNIQUE,
	"name" text NOT NULL,
	"workflow_states_json" jsonb DEFAULT '[{"category":"open","name":"Backlog"},{"category":"open","name":"Todo"},{"category":"open","name":"In Progress"},{"category":"open","name":"In Review"},{"category":"closed","name":"Done","closeReason":"completed"},{"category":"closed","name":"Canceled","closeReason":"canceled"}]' NOT NULL,
	"next_issue_number" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_issue_scopes_org_id" UNIQUE("org_id","id")
);
--> statement-breakpoint
CREATE TABLE "cabricode_issue_thread_links" (
	"issue_id" uuid,
	"org_id" text NOT NULL,
	"environment_id" text,
	"thread_id" text,
	"canonical_repo_key" text,
	"source" text NOT NULL,
	"linked_by_user_id" text,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "cabricode_issue_thread_links_pkey" PRIMARY KEY("issue_id","environment_id","thread_id")
);
--> statement-breakpoint
CREATE TABLE "cabricode_issues" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"org_id" text NOT NULL,
	"scope_id" uuid NOT NULL,
	"number" integer NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"state_name" text NOT NULL,
	"state_category" text NOT NULL,
	"close_reason" text,
	"author_user_id" text,
	"external_links_json" jsonb DEFAULT '[]' NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"closed_at" timestamp(3) with time zone,
	"archived_at" timestamp(3) with time zone,
	CONSTRAINT "cabricode_issues_number" UNIQUE("scope_id","number")
);
--> statement-breakpoint
CREATE TABLE "cabricode_mint_keys" (
	"key_id" text PRIMARY KEY,
	"public_key" text NOT NULL,
	"private_key_encrypted" text NOT NULL,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"retired_at" timestamp(3) with time zone
);
--> statement-breakpoint
CREATE TABLE "cabricode_tunnel_allocations" (
	"endpoint_key" text PRIMARY KEY,
	"org_id" text NOT NULL,
	"environment_id" text NOT NULL,
	"hostname" text NOT NULL UNIQUE,
	"tunnel_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"generation" integer NOT NULL,
	"connector_token_hash" text NOT NULL,
	"origin_json" jsonb NOT NULL,
	"last_connected_at" timestamp(3) with time zone,
	"released_at" timestamp(3) with time zone,
	"created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" ("user_id");--> statement-breakpoint
CREATE INDEX "apikey_configId_idx" ON "apikey" ("config_id");--> statement-breakpoint
CREATE INDEX "apikey_referenceId_idx" ON "apikey" ("reference_id");--> statement-breakpoint
CREATE INDEX "apikey_key_idx" ON "apikey" ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "deviceCode_deviceCode_uidx" ON "device_code" ("device_code");--> statement-breakpoint
CREATE UNIQUE INDEX "deviceCode_userCode_uidx" ON "device_code" ("user_code");--> statement-breakpoint
CREATE INDEX "invitation_organizationId_idx" ON "invitation" ("organization_id");--> statement-breakpoint
CREATE INDEX "invitation_email_idx" ON "invitation" ("email");--> statement-breakpoint
CREATE INDEX "member_organizationId_idx" ON "member" ("organization_id");--> statement-breakpoint
CREATE INDEX "member_userId_idx" ON "member" ("user_id");--> statement-breakpoint
CREATE INDEX "oauthAccessToken_clientId_idx" ON "oauth_access_token" ("client_id");--> statement-breakpoint
CREATE INDEX "oauthAccessToken_sessionId_idx" ON "oauth_access_token" ("session_id");--> statement-breakpoint
CREATE INDEX "oauthAccessToken_userId_idx" ON "oauth_access_token" ("user_id");--> statement-breakpoint
CREATE INDEX "oauthAccessToken_authorizationCodeId_idx" ON "oauth_access_token" ("authorization_code_id");--> statement-breakpoint
CREATE INDEX "oauthAccessToken_refreshId_idx" ON "oauth_access_token" ("refresh_id");--> statement-breakpoint
CREATE INDEX "oauthClient_userId_idx" ON "oauth_client" ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "oauthClientResource_clientId_resourceId_uidx" ON "oauth_client_resource" ("client_id","resource_id");--> statement-breakpoint
CREATE INDEX "oauthClientResource_clientId_idx" ON "oauth_client_resource" ("client_id");--> statement-breakpoint
CREATE INDEX "oauthClientResource_resourceId_idx" ON "oauth_client_resource" ("resource_id");--> statement-breakpoint
CREATE INDEX "oauthConsent_clientId_idx" ON "oauth_consent" ("client_id");--> statement-breakpoint
CREATE INDEX "oauthConsent_userId_idx" ON "oauth_consent" ("user_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshToken_clientId_idx" ON "oauth_refresh_token" ("client_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshToken_sessionId_idx" ON "oauth_refresh_token" ("session_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshToken_userId_idx" ON "oauth_refresh_token" ("user_id");--> statement-breakpoint
CREATE INDEX "oauthRefreshToken_authorizationCodeId_idx" ON "oauth_refresh_token" ("authorization_code_id");--> statement-breakpoint
CREATE UNIQUE INDEX "organization_slug_uidx" ON "organization" ("slug");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" ("identifier");--> statement-breakpoint
CREATE INDEX "cabricode_audit_logs_org" ON "cabricode_audit_logs" ("org_id","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_dpop_proofs_expires" ON "cabricode_dpop_proofs" ("expires_at");--> statement-breakpoint
CREATE INDEX "cabricode_environment_credentials_link" ON "cabricode_environment_credentials" ("link_id");--> statement-breakpoint
CREATE INDEX "cabricode_environment_grants_environment" ON "cabricode_environment_grants" ("org_id","environment_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_environment_links_active" ON "cabricode_environment_links" ("owner_user_id","environment_id") WHERE "revoked_at" is null;--> statement-breakpoint
CREATE INDEX "cabricode_environment_links_endpoint" ON "cabricode_environment_links" ("endpoint_key");--> statement-breakpoint
CREATE INDEX "cabricode_environment_links_environment" ON "cabricode_environment_links" ("environment_id");--> statement-breakpoint
CREATE INDEX "cabricode_environment_links_org" ON "cabricode_environment_links" ("org_id");--> statement-breakpoint
CREATE INDEX "cabricode_host_requests_address" ON "cabricode_host_requests" ("address_digest","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_host_requests_active_key" ON "cabricode_host_requests" ("environment_id","host_key_thumbprint") WHERE "status" in ('pending', 'approved');--> statement-breakpoint
CREATE INDEX "cabricode_host_requests_expires" ON "cabricode_host_requests" ("expires_at");--> statement-breakpoint
CREATE INDEX "cabricode_issue_assignees_user" ON "cabricode_issue_assignees" ("user_id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_comments_page" ON "cabricode_issue_comments" ("issue_id","created_at","id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_events_issue" ON "cabricode_issue_events" ("issue_id","created_at");--> statement-breakpoint
CREATE INDEX "cabricode_issue_label_assignments_label" ON "cabricode_issue_label_assignments" ("label_id");--> statement-breakpoint
CREATE UNIQUE INDEX "cabricode_issue_labels_name" ON "cabricode_issue_labels" ("scope_id",lower("name"));--> statement-breakpoint
CREATE INDEX "cabricode_issue_scopes_org" ON "cabricode_issue_scopes" ("org_id");--> statement-breakpoint
CREATE INDEX "cabricode_issue_thread_links_environment" ON "cabricode_issue_thread_links" ("org_id","environment_id");--> statement-breakpoint
CREATE INDEX "cabricode_issues_updated" ON "cabricode_issues" ("scope_id","updated_at","number");--> statement-breakpoint
CREATE INDEX "cabricode_issues_created" ON "cabricode_issues" ("scope_id","created_at","number");--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "invitation" ADD CONSTRAINT "invitation_inviter_id_user_id_fkey" FOREIGN KEY ("inviter_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_organization_id_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organization"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "member" ADD CONSTRAINT "member_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_session_id_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_access_token" ADD CONSTRAINT "oauth_access_token_refresh_id_oauth_refresh_token_id_fkey" FOREIGN KEY ("refresh_id") REFERENCES "oauth_refresh_token"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_client" ADD CONSTRAINT "oauth_client_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD CONSTRAINT "oauth_client_resource_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_client_resource" ADD CONSTRAINT "oauth_client_resource_dn2L1gs9Dolm_fkey" FOREIGN KEY ("resource_id") REFERENCES "oauth_resource"("identifier") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_consent" ADD CONSTRAINT "oauth_consent_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_client_id_oauth_client_client_id_fkey" FOREIGN KEY ("client_id") REFERENCES "oauth_client"("client_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_session_id_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "session"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "oauth_refresh_token" ADD CONSTRAINT "oauth_refresh_token_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_environment_credentials" ADD CONSTRAINT "cabricode_environment_credentials_Ve5lYj7dFCRN_fkey" FOREIGN KEY ("link_id") REFERENCES "cabricode_environment_links"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_environment_grants" ADD CONSTRAINT "cabricode_environment_grants_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "cabricode_environment_grants" ADD CONSTRAINT "cabricode_environment_grants_granted_by_user_id_user_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD CONSTRAINT "cabricode_environment_links_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "cabricode_environment_links" ADD CONSTRAINT "cabricode_environment_links_owner_user_id_user_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_host_requests" ADD CONSTRAINT "cabricode_host_requests_approver_user_id_user_id_fkey" FOREIGN KEY ("approver_user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_assignees" ADD CONSTRAINT "cabricode_issue_assignees_issue_id_cabricode_issues_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "cabricode_issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_assignees" ADD CONSTRAINT "cabricode_issue_assignees_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_comments" ADD CONSTRAINT "cabricode_issue_comments_issue_id_cabricode_issues_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "cabricode_issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_comments" ADD CONSTRAINT "cabricode_issue_comments_author_user_id_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_events" ADD CONSTRAINT "cabricode_issue_events_issue_id_cabricode_issues_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "cabricode_issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_events" ADD CONSTRAINT "cabricode_issue_events_actor_user_id_user_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issue_label_assignments" ADD CONSTRAINT "cabricode_issue_label_assignments_GsaF1gROlalM_fkey" FOREIGN KEY ("issue_id") REFERENCES "cabricode_issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_label_assignments" ADD CONSTRAINT "cabricode_issue_label_assignments_ln0Qy6vx7IAA_fkey" FOREIGN KEY ("label_id") REFERENCES "cabricode_issue_labels"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_labels" ADD CONSTRAINT "cabricode_issue_labels_scope_id_cabricode_issue_scopes_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "cabricode_issue_scopes"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_reactions" ADD CONSTRAINT "cabricode_issue_reactions_issue_id_cabricode_issues_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "cabricode_issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_reactions" ADD CONSTRAINT "cabricode_issue_reactions_CUUk7o2rTDn9_fkey" FOREIGN KEY ("comment_id") REFERENCES "cabricode_issue_comments"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_reactions" ADD CONSTRAINT "cabricode_issue_reactions_user_id_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "user"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_repo_bindings" ADD CONSTRAINT "cabricode_issue_repo_bindings_scope" FOREIGN KEY ("org_id","scope_id") REFERENCES "cabricode_issue_scopes"("org_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_scopes" ADD CONSTRAINT "cabricode_issue_scopes_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "cabricode_issue_thread_links" ADD CONSTRAINT "cabricode_issue_thread_links_issue_id_cabricode_issues_id_fkey" FOREIGN KEY ("issue_id") REFERENCES "cabricode_issues"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "cabricode_issue_thread_links" ADD CONSTRAINT "cabricode_issue_thread_links_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "cabricode_issue_thread_links" ADD CONSTRAINT "cabricode_issue_thread_links_linked_by_user_id_user_id_fkey" FOREIGN KEY ("linked_by_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_issues" ADD CONSTRAINT "cabricode_issues_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");--> statement-breakpoint
ALTER TABLE "cabricode_issues" ADD CONSTRAINT "cabricode_issues_scope_id_cabricode_issue_scopes_id_fkey" FOREIGN KEY ("scope_id") REFERENCES "cabricode_issue_scopes"("id");--> statement-breakpoint
ALTER TABLE "cabricode_issues" ADD CONSTRAINT "cabricode_issues_author_user_id_user_id_fkey" FOREIGN KEY ("author_user_id") REFERENCES "user"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "cabricode_tunnel_allocations" ADD CONSTRAINT "cabricode_tunnel_allocations_org_id_organization_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id");