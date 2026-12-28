import { sql } from "drizzle-orm";
import type {
  RelayAgentActivityAggregateState,
  RelayAgentActivityState,
  RelayAgentAwarenessPreferences,
  RelayHostRequestObserved,
  RelayHostRequestReported,
  RelayHostRequestStatus,
  RelayManagedEndpointOrigin,
} from "@t3tools/contracts/relay";
import {
  bigint,
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  varchar,
} from "drizzle-orm/pg-core";

export const relayMobileDevices = pgTable(
  "relay_mobile_devices",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    label: text("label").notNull().default("iOS device"),
    platform: varchar("platform", { length: 16 }).notNull().$type<"ios" | "android">(),
    iosMajorVersion: integer("ios_major_version"),
    androidApiLevel: integer("android_api_level"),
    appVersion: varchar("app_version", { length: 64 }),
    bundleId: varchar("bundle_id", { length: 255 }),
    apsEnvironment: varchar("aps_environment", { length: 16 }).$type<"sandbox" | "production">(),
    pushToken: text("push_token"),
    pushToStartToken: text("push_to_start_token"),
    preferencesJson: jsonb("preferences_json").notNull().$type<RelayAgentAwarenessPreferences>(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_mobile_devices_push_token").on(table.pushToken),
    uniqueIndex("idx_relay_mobile_devices_push_to_start_token").on(table.pushToStartToken),
  ],
);

export const relayLiveActivities = pgTable(
  "relay_live_activities",
  {
    userId: varchar("user_id", { length: 255 }).notNull(),
    deviceId: varchar("device_id", { length: 255 }).notNull(),
    activityPushToken: text("activity_push_token"),
    remoteStartQueuedAt: varchar("remote_start_queued_at", { length: 64 }),
    remoteStartedAt: varchar("remote_started_at", { length: 64 }),
    endedAt: varchar("ended_at", { length: 64 }),
    lastAggregateJson: jsonb("last_aggregate_json").$type<RelayAgentActivityAggregateState>(),
    lastLiveActivityDeliveryAt: varchar("last_live_activity_delivery_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.deviceId] }),
    uniqueIndex("idx_relay_live_activities_activity_push_token").on(table.activityPushToken),
  ],
);

export const relayEnvironmentLinks = pgTable(
  "relay_environment_links",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentLabel: text("environment_label").notNull().default("T3 Environment"),
    environmentPublicKey: text("environment_public_key").notNull(),
    endpointHttpBaseUrl: text("endpoint_http_base_url").notNull(),
    endpointWsBaseUrl: text("endpoint_ws_base_url").notNull(),
    endpointProviderKind: varchar("endpoint_provider_kind", { length: 32 }).notNull(),
    notificationsEnabled: boolean("notifications_enabled").notNull().default(true),
    liveActivitiesEnabled: boolean("live_activities_enabled").notNull().default(true),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull().default(false),
    holdWebhooksWhileOffline: boolean("hold_webhooks_while_offline").notNull().default(false),
    createdByDeviceId: varchar("created_by_device_id", { length: 191 }),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    index("idx_relay_environment_links_environment").on(table.environmentId, table.revokedAt),
  ],
);

export const relayManagedEndpointAllocations = pgTable(
  "relay_managed_endpoint_allocations",
  {
    userId: varchar("user_id", { length: 191 }).notNull(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    hostname: text("hostname").notNull(),
    tunnelId: varchar("tunnel_id", { length: 191 }),
    tunnelName: text("tunnel_name").notNull(),
    dnsRecordId: varchar("dns_record_id", { length: 191 }),
    readyAt: varchar("ready_at", { length: 64 }),
    recoveryEnabledAt: varchar("recovery_enabled_at", { length: 64 }),
    recoveryEnvironmentPublicKey: text("recovery_environment_public_key"),
    tunnelReleasedAt: varchar("tunnel_released_at", { length: 64 }),
    // Sealed with the Worker's connector token key; see ManagedEndpointConnectorTokens.ts.
    connectorToken: text("connector_token"),
    origin: jsonb("origin").$type<RelayManagedEndpointOrigin>(),
    generation: integer("generation").notNull().default(0),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.environmentId] }),
    uniqueIndex("idx_relay_managed_endpoint_allocations_hostname").on(table.hostname),
    uniqueIndex("idx_relay_managed_endpoint_allocations_tunnel_name").on(table.tunnelName),
  ],
);

// One row per upstream API whose rate limit is shared by every Worker
// isolate, so a 429 seen by one isolate pauses the rest.
export const relayUpstreamApiPauses = pgTable("relay_upstream_api_pauses", {
  api: varchar("api", { length: 64 }).primaryKey(),
  pausedUntilMs: bigint("paused_until_ms", { mode: "number" }).notNull(),
});

export const relayManagedTunnelLimits = pgTable("relay_managed_tunnel_limits", {
  userId: varchar("user_id", { length: 191 }).primaryKey(),
  maxTunnels: integer("max_tunnels").notNull(),
  createdAt: varchar("created_at", { length: 64 }).notNull(),
  updatedAt: varchar("updated_at", { length: 64 }).notNull(),
});

export const relayEnvironmentCredentials = pgTable(
  "relay_environment_credentials",
  {
    credentialId: varchar("credential_id", { length: 64 }).primaryKey(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    credentialHash: varchar("credential_hash", { length: 191 }).notNull(),
    revokedAt: varchar("revoked_at", { length: 64 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
  },
  (table) => [
    uniqueIndex("idx_relay_environment_credentials_hash").on(table.credentialHash),
    index("idx_relay_environment_credentials_environment_key").on(
      table.environmentId,
      table.environmentPublicKey,
      table.revokedAt,
    ),
  ],
);

// The outbox that keeps account activity objects up to date: which version of its permissions each
// account is at, and which version its object has. See docs/internals/19_connect-activity.md.
export const relayActivityAccounts = pgTable(
  "relay_activity_accounts",
  {
    userId: varchar("user_id", { length: 255 }).primaryKey(),
    mode: varchar("mode", { length: 16 })
      .notNull()
      .$type<"off" | "shadow" | "active" | "returning" | "deleted">(),
    generation: integer("generation").notNull(),
    deliveredGeneration: integer("delivered_generation").notNull().default(0),
    // The last generation that took a permission away; the feed sends those accounts first.
    revokedGeneration: integer("revoked_generation").notNull().default(0),
    changedAt: varchar("changed_at", { length: 64 }).notNull(),
    rolloutPlace: integer("rollout_place").notNull(),
    // When the sender last changed, and the generation that told the object.
    movedAt: varchar("moved_at", { length: 64 }),
    moveGeneration: integer("move_generation").notNull().default(0),
  },
  (table) => [
    index("idx_relay_activity_accounts_pending")
      .on(table.changedAt)
      .where(sql`${table.mode} <> 'off' and ${table.deliveredGeneration} < ${table.generation}`),
    index("idx_relay_activity_accounts_rollout").on(table.mode, table.rolloutPlace),
  ],
);

export const relayAgentActivityRows = pgTable(
  "relay_agent_activity_rows",
  {
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    threadId: varchar("thread_id", { length: 512 }).notNull(),
    // JSON null is a tombstone, kept so a replayed older publish cannot recreate the thread.
    stateJson: jsonb("state_json").notNull().$type<RelayAgentActivityState | null>(),
    updatedAt: varchar("updated_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    // Every publish proof `jti` applied in the current and previous window, by the relay's clock.
    // Null on rows last written before these columns existed.
    proofWindowStart: integer("proof_window_start"),
    proofJtis: text("proof_jtis").array(),
    previousProofJtis: text("previous_proof_jtis").array(),
  },
  (table) => [
    primaryKey({ columns: [table.environmentId, table.environmentPublicKey, table.threadId] }),
  ],
);

export const relayDeliveryAttempts = pgTable(
  "relay_delivery_attempts",
  {
    id: varchar("id", { length: 36 }).primaryKey(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    userId: varchar("user_id", { length: 255 }),
    environmentId: varchar("environment_id", { length: 191 }),
    threadId: varchar("thread_id", { length: 512 }),
    deviceId: varchar("device_id", { length: 255 }),
    kind: varchar("kind", { length: 64 }).notNull(),
    sourceJobId: varchar("source_job_id", { length: 64 }),
    tokenSuffix: varchar("token_suffix", { length: 16 }),
    apnsStatus: integer("apns_status"),
    apnsReason: text("apns_reason"),
    apnsId: varchar("apns_id", { length: 128 }),
    transportError: text("transport_error"),
  },
  (table) => [
    index("idx_relay_delivery_attempts_created").on(table.createdAt),
    index("idx_relay_delivery_attempts_user").on(table.userId),
    uniqueIndex("idx_relay_delivery_attempts_source_job").on(table.sourceJobId),
  ],
);

export const relayDpopProofs = pgTable(
  "relay_dpop_proofs",
  {
    thumbprint: varchar("thumbprint", { length: 128 }).notNull(),
    jti: varchar("jti", { length: 255 }).notNull(),
    iat: integer("iat").notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
  },
  (table) => [
    // No index on expires_at: pruning a few minutes of proofs is cheaper as a scan than
    // maintaining a second index on every request's insert.
    primaryKey({ columns: [table.thumbprint, table.jti] }),
  ],
);

// Clerk account deletions: pending until a pass succeeds after every relay token issued before
// the request has expired, then kept as the record of what was deleted and when. Re-run after a
// backup restore by clearing completed_at.
export const relayAccountDeletions = pgTable(
  "relay_account_deletions",
  {
    userId: varchar("user_id", { length: 255 }).primaryKey(),
    requestedAt: varchar("requested_at", { length: 64 }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    completedAt: varchar("completed_at", { length: 64 }),
    // Where to send the deletion notice. Cleared once it is sent, or given up on.
    notifyEmail: varchar("notify_email", { length: 320 }),
    // When sending the notice last failed, so the next sweep tries untried notices first.
    notifyFailedAt: varchar("notify_failed_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_account_deletions_pending")
      .on(table.attempts, table.requestedAt)
      .where(sql`${table.completedAt} is null`),
  ],
);

// Machines asking to join an account without holding its credentials. Rows store a digest of the
// intended address, never the address. `linked` means the approval was claimed once; it is terminal.
// The cron deletes rows a week after they expire.
export const relayHostRequests = pgTable(
  "relay_host_requests",
  {
    requestId: varchar("request_id", { length: 64 }).primaryKey(),
    environmentId: varchar("environment_id", { length: 191 }).notNull(),
    environmentPublicKey: text("environment_public_key").notNull(),
    hostKeyThumbprint: varchar("host_key_thumbprint", { length: 64 }).notNull(),
    addressDigest: varchar("address_digest", { length: 64 }).notNull(),
    networkDigest: varchar("network_digest", { length: 64 }),
    managedTunnelsEnabled: boolean("managed_tunnels_enabled").notNull(),
    reportedJson: jsonb("reported_json").notNull().$type<RelayHostRequestReported>(),
    observedJson: jsonb("observed_json").$type<RelayHostRequestObserved>(),
    status: varchar("status", { length: 16 }).notNull().$type<RelayHostRequestStatus>(),
    approverUserId: varchar("approver_user_id", { length: 255 }),
    createdAt: varchar("created_at", { length: 64 }).notNull(),
    lastSeenAt: varchar("last_seen_at", { length: 64 }).notNull(),
    expiresAt: varchar("expires_at", { length: 64 }).notNull(),
    decidedAt: varchar("decided_at", { length: 64 }),
  },
  (table) => [
    index("idx_relay_host_requests_address").on(table.addressDigest, table.createdAt),
    uniqueIndex("idx_relay_host_requests_active_key")
      .on(table.environmentId, table.hostKeyThumbprint)
      .where(sql`${table.status} in ('pending', 'approved')`),
    index("idx_relay_host_requests_expires").on(table.expiresAt),
  ],
);

export const relayHostRequestAddresses = pgTable("relay_host_request_addresses", {
  userId: varchar("user_id", { length: 255 }).primaryKey(),
  digests: jsonb("digests").notNull().$type<string[]>(),
  expiresAt: varchar("expires_at", { length: 64 }).notNull(),
});
