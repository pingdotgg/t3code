import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentLinkProofPayload,
  RelayEnvironmentLinkRequest,
  RelayManagedEndpoint,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { and, eq, isNotNull, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import { relayEnvironmentLinks, relayManagedEndpointAllocations } from "../persistence/schema.ts";

export interface RelayLinkedEnvironmentRecord extends RelayClientEnvironmentRecord {
  readonly registrationId: string;
  readonly environmentPublicKey: string;
}

/** The account's row for one environment, active or revoked. */
export interface EnvironmentRegistrationState {
  readonly registrationId: string;
  readonly revokedAt: string | null;
  readonly cleanupAllocationId: string | null;
}

// Ids are lowercase uuids as Postgres prints them. Anything else from a client never matches and
// must not reach a uuid cast.
const REGISTRATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

// The allocation of the link row being revoked, recorded so cleanup can remove only that one.
const revokedLinkAllocationId = sql`(${new QueryBuilder()
  .select({ allocationId: relayManagedEndpointAllocations.allocationId })
  .from(relayManagedEndpointAllocations)
  .where(
    and(
      eq(relayManagedEndpointAllocations.userId, relayEnvironmentLinks.userId),
      eq(relayManagedEndpointAllocations.environmentId, relayEnvironmentLinks.environmentId),
    ),
  )})`;

export interface AgentAwarenessDeliveryUserRecord {
  readonly userId: string;
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
}

export class EnvironmentLinkUpsertPersistenceError extends Schema.TaggedError<EnvironmentLinkUpsertPersistenceError>()(
  "EnvironmentLinkUpsertPersistenceError",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    deviceId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to persist environment link for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkUserListPersistenceError extends Schema.TaggedError<EnvironmentLinkUserListPersistenceError>()(
  "EnvironmentLinkUserListPersistenceError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Environment link user query 'list-delivery-users' failed for environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkListPersistenceError extends Schema.TaggedError<EnvironmentLinkListPersistenceError>()(
  "EnvironmentLinkListPersistenceError",
  {
    userId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to list environment links for user '${this.userId}'`;
  }
}

export class EnvironmentLinkLookupPersistenceError extends Schema.TaggedError<EnvironmentLinkLookupPersistenceError>()(
  "EnvironmentLinkLookupPersistenceError",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to look up environment link for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkEnvironmentLookupPersistenceError extends Schema.TaggedError<EnvironmentLinkEnvironmentLookupPersistenceError>()(
  "EnvironmentLinkEnvironmentLookupPersistenceError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to look up active managed links for environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkRevokePersistenceError extends Schema.TaggedError<EnvironmentLinkRevokePersistenceError>()(
  "EnvironmentLinkRevokePersistenceError",
  {
    userId: Schema.String,
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to revoke environment link for user '${this.userId}', environment '${this.environmentId}'`;
  }
}

export class EnvironmentLinkPrunePersistenceError extends Schema.TaggedError<EnvironmentLinkPrunePersistenceError>()(
  "EnvironmentLinkPrunePersistenceError",
  {
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return "Failed to prune revoked environment links";
  }
}

export const REVOKED_ENVIRONMENT_LINK_RETENTION_DAYS = 30;
const ENVIRONMENT_LINK_PRUNE_BATCH_SIZE = 1_000;

export class EnvironmentLinks extends Context.Service<
  EnvironmentLinks,
  {
    /**
     * `observedRegistrationId` is the active registration the caller read before provisioning, or
     * null. When it is set and that registration is no longer active, nothing is written and the
     * upsert fails, so a refresh never revives a link that was removed meanwhile.
     */
    readonly upsert: (input: {
      readonly userId: string;
      readonly request: RelayEnvironmentLinkRequest;
      readonly proof: RelayEnvironmentLinkProofPayload;
      readonly endpoint: RelayManagedEndpoint;
      readonly observedRegistrationId: string | null;
    }) => Effect.Effect<void, EnvironmentLinkUpsertPersistenceError>;
    readonly listDeliveryUsersForEnvironment: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
    }) => Effect.Effect<
      ReadonlyArray<AgentAwarenessDeliveryUserRecord>,
      EnvironmentLinkUserListPersistenceError
    >;
    readonly listForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<
      ReadonlyArray<RelayClientEnvironmentRecord>,
      EnvironmentLinkListPersistenceError
    >;
    readonly getForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
    }) => Effect.Effect<RelayLinkedEnvironmentRecord | null, EnvironmentLinkLookupPersistenceError>;
    /** Narrow by user or proven key: a public environment id alone does not authorize access to its links. */
    readonly findActiveManagedForEnvironment: (input: {
      readonly environmentId: string;
      readonly userId?: string;
      readonly environmentPublicKey?: string;
    }) => Effect.Effect<
      ReadonlyArray<
        RelayLinkedEnvironmentRecord & {
          readonly userId: string;
          readonly holdWebhooksWhileOffline: boolean;
        }
      >,
      EnvironmentLinkEnvironmentLookupPersistenceError
    >;
    readonly setHoldWebhooksWhileOffline: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly holdWebhooksWhileOffline: boolean;
    }) => Effect.Effect<void, EnvironmentLinkEnvironmentLookupPersistenceError>;
    readonly updateLiveActivityPreference: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly liveActivitiesEnabled: boolean;
    }) => Effect.Effect<boolean, EnvironmentLinkEnvironmentLookupPersistenceError>;
    readonly getRegistrationState: (input: {
      readonly userId: string;
      readonly environmentId: string;
    }) => Effect.Effect<EnvironmentRegistrationState | null, EnvironmentLinkLookupPersistenceError>;
    /** Records the allocation present at revocation; with `registrationId`, revokes only that one. */
    readonly revokeForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly registrationId?: string;
    }) => Effect.Effect<boolean, EnvironmentLinkRevokePersistenceError>;
    /** Deletes links revoked before the retention period; returns how many were removed. */
    readonly pruneRevoked: Effect.Effect<number, EnvironmentLinkPrunePersistenceError>;
  }
>()("t3code-relay/environments/EnvironmentLinks") {}

export function agentAwarenessDeliveryUserKeyCondition(input: {
  readonly environmentId: string;
  readonly environmentPublicKey: string;
}) {
  return and(
    eq(relayEnvironmentLinks.environmentId, input.environmentId),
    isNull(relayEnvironmentLinks.revokedAt),
    or(
      eq(relayEnvironmentLinks.notificationsEnabled, true),
      eq(relayEnvironmentLinks.liveActivitiesEnabled, true),
    ),
    eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
  );
}

const make = Effect.gen(function* () {
  const db = yield* RelayDb.RelayDb;

  return EnvironmentLinks.of({
    upsert: Effect.fn("relay.environment_links.upsert")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.proof.environmentId,
      });
      const now = DateTime.formatIso(yield* DateTime.now);
      const { request, proof } = input;
      const environmentId = proof.environmentId;
      // Inherit opt-in only from links proven by the same key; anyone can claim the public environment id.
      const inheritedHoldWebhooks = sql<boolean>`EXISTS (
        SELECT 1 FROM ${relayEnvironmentLinks} AS other
        WHERE other.environment_id = ${environmentId}
          AND other.environment_public_key = ${proof.environmentPublicKey}
          AND other.revoked_at IS NULL
          AND other.hold_webhooks_while_offline
      )`;
      const { endpoint } = input;
      const wasRevoked = isNotNull(relayEnvironmentLinks.revokedAt);
      yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            // Serialize account switches for the same proven environment identity.
            yield* db.execute(
              sql`select pg_advisory_xact_lock(hashtext(${environmentId}), hashtext(${proof.environmentPublicKey}))`,
            );
            const written = yield* db
              .insert(relayEnvironmentLinks)
              .values({
                userId: input.userId,
                environmentId,
                holdWebhooksWhileOffline: inheritedHoldWebhooks,
                environmentLabel: proof.descriptor.label,
                environmentPublicKey: proof.environmentPublicKey,
                endpointHttpBaseUrl: endpoint.httpBaseUrl,
                endpointWsBaseUrl: endpoint.wsBaseUrl,
                endpointProviderKind: endpoint.providerKind,
                notificationsEnabled: request.notificationsEnabled,
                liveActivitiesEnabled: request.liveActivitiesEnabled,
                managedTunnelsEnabled: request.managedTunnelsEnabled,
                createdByDeviceId: request.deviceId ?? null,
                revokedAt: null,
                createdAt: now,
                updatedAt: now,
              })
              .onConflictDoUpdate({
                target: [relayEnvironmentLinks.userId, relayEnvironmentLinks.environmentId],
                set: {
                  environmentPublicKey: proof.environmentPublicKey,
                  environmentLabel: proof.descriptor.label,
                  endpointHttpBaseUrl: endpoint.httpBaseUrl,
                  endpointWsBaseUrl: endpoint.wsBaseUrl,
                  endpointProviderKind: endpoint.providerKind,
                  notificationsEnabled: request.notificationsEnabled,
                  liveActivitiesEnabled: request.liveActivitiesEnabled,
                  managedTunnelsEnabled: request.managedTunnelsEnabled,
                  createdByDeviceId: request.deviceId ?? null,
                  revokedAt: null,
                  // A revived link is a new registration; a refreshed one keeps its identity.
                  registrationId: sql`case when ${wasRevoked} then excluded.registration_id else ${relayEnvironmentLinks.registrationId} end`,
                  createdAt: sql`case when ${wasRevoked} then excluded.created_at else ${relayEnvironmentLinks.createdAt} end`,
                  cleanupAllocationId: null,
                  updatedAt: now,
                  holdWebhooksWhileOffline: inheritedHoldWebhooks,
                },
                ...(input.observedRegistrationId === null
                  ? {}
                  : {
                      setWhere: sql`${relayEnvironmentLinks.revokedAt} is null and ${relayEnvironmentLinks.registrationId} = ${input.observedRegistrationId}`,
                    }),
              })
              .returning({ environmentId: relayEnvironmentLinks.environmentId });
            if (written.length === 0) {
              return yield* Effect.fail("observed registration is no longer active");
            }
            yield* db
              .update(relayEnvironmentLinks)
              .set({ revokedAt: now, updatedAt: now, cleanupAllocationId: revokedLinkAllocationId })
              .where(
                and(
                  eq(relayEnvironmentLinks.environmentId, environmentId),
                  eq(relayEnvironmentLinks.environmentPublicKey, proof.environmentPublicKey),
                  ne(relayEnvironmentLinks.userId, input.userId),
                  isNull(relayEnvironmentLinks.revokedAt),
                ),
              );
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkUpsertPersistenceError({
                userId: input.userId,
                environmentId,
                ...(request.deviceId === undefined ? {} : { deviceId: request.deviceId }),
                cause,
              }),
          ),
        );
    }),

    listDeliveryUsersForEnvironment: Effect.fn(
      "relay.environment_links.list_delivery_users_for_environment",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      return yield* db
        .select({
          userId: relayEnvironmentLinks.userId,
          notificationsEnabled: relayEnvironmentLinks.notificationsEnabled,
          liveActivitiesEnabled: relayEnvironmentLinks.liveActivitiesEnabled,
        })
        .from(relayEnvironmentLinks)
        .where(agentAwarenessDeliveryUserKeyCondition(input))
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              userId: row.userId,
              notificationsEnabled: row.notificationsEnabled,
              liveActivitiesEnabled: row.liveActivitiesEnabled,
            })),
          ),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkUserListPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    listForUser: Effect.fn("relay.environment_links.list_for_user")(function* (input) {
      return yield* db
        .select({
          environmentId: relayEnvironmentLinks.environmentId,
          environmentLabel: relayEnvironmentLinks.environmentLabel,
          endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
          endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
          registrationId: relayEnvironmentLinks.registrationId,
          createdAt: relayEnvironmentLinks.createdAt,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              environmentId: row.environmentId as RelayClientEnvironmentRecord["environmentId"],
              label:
                row.environmentLabel.trim().length > 0 ? row.environmentLabel : row.environmentId,
              endpoint: {
                httpBaseUrl: row.endpointHttpBaseUrl,
                wsBaseUrl: row.endpointWsBaseUrl,
                providerKind:
                  row.endpointProviderKind as RelayClientEnvironmentRecord["endpoint"]["providerKind"],
              },
              registrationId: row.registrationId,
              linkedAt: row.createdAt,
            })),
          ),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkListPersistenceError({
                userId: input.userId,
                cause,
              }),
          ),
        );
    }),

    getForUser: Effect.fn("relay.environment_links.get_for_user")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
      });
      return yield* db
        .select({
          environmentId: relayEnvironmentLinks.environmentId,
          environmentLabel: relayEnvironmentLinks.environmentLabel,
          environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
          endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
          endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
          registrationId: relayEnvironmentLinks.registrationId,
          createdAt: relayEnvironmentLinks.createdAt,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .limit(1)
        .pipe(
          Effect.map((rows) => {
            const row = rows[0];
            return row
              ? {
                  environmentId: row.environmentId as RelayClientEnvironmentRecord["environmentId"],
                  label:
                    row.environmentLabel.trim().length > 0
                      ? row.environmentLabel
                      : row.environmentId,
                  endpoint: {
                    httpBaseUrl: row.endpointHttpBaseUrl,
                    wsBaseUrl: row.endpointWsBaseUrl,
                    providerKind:
                      row.endpointProviderKind as RelayClientEnvironmentRecord["endpoint"]["providerKind"],
                  },
                  environmentPublicKey: row.environmentPublicKey,
                  registrationId: row.registrationId,
                  linkedAt: row.createdAt,
                }
              : null;
          }),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkLookupPersistenceError({
                userId: input.userId,
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    findActiveManagedForEnvironment: Effect.fn(
      "relay.environment_links.find_active_managed_for_environment",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      return yield* db
        .select({
          userId: relayEnvironmentLinks.userId,
          environmentId: relayEnvironmentLinks.environmentId,
          environmentLabel: relayEnvironmentLinks.environmentLabel,
          environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
          endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
          endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
          registrationId: relayEnvironmentLinks.registrationId,
          createdAt: relayEnvironmentLinks.createdAt,
          holdWebhooksWhileOffline: relayEnvironmentLinks.holdWebhooksWhileOffline,
        })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
            eq(relayEnvironmentLinks.endpointProviderKind, "cloudflare_tunnel"),
            eq(relayEnvironmentLinks.managedTunnelsEnabled, true),
            input.userId === undefined ? undefined : eq(relayEnvironmentLinks.userId, input.userId),
            input.environmentPublicKey === undefined
              ? undefined
              : eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
          ),
        )
        .pipe(
          Effect.map((rows) =>
            rows.map((row) => ({
              userId: row.userId,
              environmentId: row.environmentId as RelayClientEnvironmentRecord["environmentId"],
              label:
                row.environmentLabel.trim().length > 0 ? row.environmentLabel : row.environmentId,
              endpoint: {
                httpBaseUrl: row.endpointHttpBaseUrl,
                wsBaseUrl: row.endpointWsBaseUrl,
                providerKind:
                  row.endpointProviderKind as RelayClientEnvironmentRecord["endpoint"]["providerKind"],
              },
              environmentPublicKey: row.environmentPublicKey,
              registrationId: row.registrationId,
              linkedAt: row.createdAt,
              holdWebhooksWhileOffline: row.holdWebhooksWhileOffline,
            })),
          ),
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkEnvironmentLookupPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    setHoldWebhooksWhileOffline: Effect.fn(
      "relay.environment_links.set_hold_webhooks_while_offline",
    )(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      yield* db
        .update(relayEnvironmentLinks)
        .set({ holdWebhooksWhileOffline: input.holdWebhooksWhileOffline })
        .where(
          and(
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkEnvironmentLookupPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    updateLiveActivityPreference: Effect.fn(
      "relay.environment_links.update_live_activity_preference",
    )(function* (input) {
      const rows = yield* db
        .update(relayEnvironmentLinks)
        .set({
          liveActivitiesEnabled: input.liveActivitiesEnabled,
          updatedAt: DateTime.formatIso(yield* DateTime.now),
        })
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .returning({ environmentId: relayEnvironmentLinks.environmentId })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkEnvironmentLookupPersistenceError({
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
      return rows.length > 0;
    }),

    getRegistrationState: Effect.fn("relay.environment_links.get_registration_state")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
        const rows = yield* db
          .select({
            registrationId: relayEnvironmentLinks.registrationId,
            revokedAt: relayEnvironmentLinks.revokedAt,
            cleanupAllocationId: relayEnvironmentLinks.cleanupAllocationId,
          })
          .from(relayEnvironmentLinks)
          .where(
            and(
              eq(relayEnvironmentLinks.userId, input.userId),
              eq(relayEnvironmentLinks.environmentId, input.environmentId),
            ),
          )
          .limit(1)
          .pipe(
            Effect.mapError(
              (cause) => new EnvironmentLinkLookupPersistenceError({ ...input, cause }),
            ),
          );
        return rows[0] ?? null;
      },
    ),

    revokeForUser: Effect.fn("relay.environment_links.revoke_for_user")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
      });
      const { registrationId } = input;
      if (registrationId !== undefined && !REGISTRATION_ID_PATTERN.test(registrationId)) {
        return false;
      }
      const revokedAt = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* db
        .update(relayEnvironmentLinks)
        .set({
          revokedAt,
          updatedAt: revokedAt,
          cleanupAllocationId: revokedLinkAllocationId,
        })
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            registrationId === undefined
              ? undefined
              : eq(relayEnvironmentLinks.registrationId, registrationId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .returning({ environmentId: relayEnvironmentLinks.environmentId })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkRevokePersistenceError({
                userId: input.userId,
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
      return rows.length > 0;
    }),

    pruneRevoked: Effect.gen(function* () {
      const before = DateTime.formatIso(
        DateTime.subtract(yield* DateTime.now, { days: REVOKED_ENVIRONMENT_LINK_RETENTION_DAYS }),
      );
      yield* Effect.annotateCurrentSpan({ "relay.environment_links_prune.before": before });
      // Tunnel limits read a revoked link to skip an allocation whose teardown is still owed.
      const prunable = and(
        lt(relayEnvironmentLinks.revokedAt, before),
        notExists(
          new QueryBuilder()
            .select({ userId: relayManagedEndpointAllocations.userId })
            .from(relayManagedEndpointAllocations)
            .where(
              and(
                eq(relayManagedEndpointAllocations.userId, relayEnvironmentLinks.userId),
                eq(
                  relayManagedEndpointAllocations.environmentId,
                  relayEnvironmentLinks.environmentId,
                ),
              ),
            ),
        ),
      );
      const keys = yield* db
        .select({
          userId: relayEnvironmentLinks.userId,
          environmentId: relayEnvironmentLinks.environmentId,
        })
        .from(relayEnvironmentLinks)
        .where(prunable)
        .limit(ENVIRONMENT_LINK_PRUNE_BATCH_SIZE);
      if (keys.length === 0) return 0;
      const deleted = yield* db
        .delete(relayEnvironmentLinks)
        .where(
          and(
            prunable,
            or(
              ...keys.map((key) =>
                and(
                  eq(relayEnvironmentLinks.userId, key.userId),
                  eq(relayEnvironmentLinks.environmentId, key.environmentId),
                ),
              ),
            ),
          ),
        )
        .returning({ environmentId: relayEnvironmentLinks.environmentId });
      yield* Effect.annotateCurrentSpan({
        "relay.environment_links_prune.deleted": deleted.length,
      });
      return deleted.length;
    }).pipe(
      Effect.mapError((cause) => new EnvironmentLinkPrunePersistenceError({ cause })),
      Effect.withSpan("relay.environment_links.prune_revoked"),
    ),
  });
});

export const layer = Layer.effect(EnvironmentLinks, make);
