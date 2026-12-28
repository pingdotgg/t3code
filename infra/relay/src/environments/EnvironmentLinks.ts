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
import {
  and,
  asc,
  count,
  eq,
  exists,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import {
  relayDpopProofs,
  relayEnvironmentLinks,
  relayManagedEndpointAllocations,
  type RelayEnvironmentLinkKind,
} from "../persistence/schema.ts";
import {
  allocationSelection,
  type ManagedEndpointAllocation,
} from "./ManagedEndpointAllocations.ts";

export interface RelayLinkedEnvironmentRecord extends RelayClientEnvironmentRecord {
  readonly environmentPublicKey: string;
}

export interface EnvironmentDeliveryPreferences {
  readonly notificationsEnabled: boolean;
  readonly liveActivitiesEnabled: boolean;
}

export interface AgentAwarenessDeliveryUserRecord extends EnvironmentDeliveryPreferences {
  readonly userId: string;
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

export class EnvironmentLinkUsagePersistenceError extends Schema.TaggedError<EnvironmentLinkUsagePersistenceError>()(
  "EnvironmentLinkUsagePersistenceError",
  {
    operation: Schema.Literals(["mark-used", "count-stale", "list-stale", "revoke-stale"]),
    environmentId: Schema.optionalKey(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Environment link usage query '${this.operation}' failed`;
  }
}

export interface StaleSandboxLink {
  readonly userId: string;
  readonly environmentId: string;
  readonly lastUsedAt: string;
}

export const REVOKED_ENVIRONMENT_LINK_RETENTION_DAYS = 30;
// Usage only has to be accurate to well inside the retention window, so most uses write nothing.
const LINK_USAGE_WRITE_INTERVAL_MINUTES = 60;
const ENVIRONMENT_LINK_PRUNE_BATCH_SIZE = 1_000;

export class EnvironmentLinks extends Context.Service<
  EnvironmentLinks,
  {
    readonly upsert: (input: {
      readonly userId: string;
      readonly request: RelayEnvironmentLinkRequest;
      readonly proof: RelayEnvironmentLinkProofPayload;
      readonly endpoint: RelayManagedEndpoint;
      readonly kind: RelayEnvironmentLinkKind;
    }) => Effect.Effect<void, EnvironmentLinkUpsertPersistenceError>;
    /**
     * Records that the environment was used: a client connected to it, or it published agent
     * activity. Narrowed like `findActiveManagedForEnvironment`. Writes at most hourly per link.
     */
    readonly markUsed: (input: {
      readonly environmentId: string;
      readonly userId?: string;
      readonly environmentPublicKey?: string;
    }) => Effect.Effect<void, EnvironmentLinkUsagePersistenceError>;
    /** Active sandbox links last used before `before`. */
    readonly countStaleSandbox: (input: {
      readonly before: string;
    }) => Effect.Effect<number, EnvironmentLinkUsagePersistenceError>;
    readonly listStaleSandbox: (input: {
      readonly before: string;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<StaleSandboxLink>, EnvironmentLinkUsagePersistenceError>;
    /**
     * Revokes the link only while it is still an unused sandbox link, so a use or a relink since
     * it was listed keeps it. Returns the revoked link's key, or null when it was kept.
     */
    readonly revokeStaleSandbox: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly before: string;
    }) => Effect.Effect<
      { readonly environmentPublicKey: string } | null,
      EnvironmentLinkUsagePersistenceError
    >;
    /** What each of these environments may deliver to the user, by environment id; unlinked ones are absent. */
    readonly listDeliveryPreferences: (input: {
      readonly userId: string;
      readonly environmentIds: ReadonlyArray<string>;
    }) => Effect.Effect<
      ReadonlyMap<string, EnvironmentDeliveryPreferences>,
      EnvironmentLinkListPersistenceError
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
    /**
     * One query for connect and status, which need both rows on every call. `proofSpent` says
     * whether `unspentProof` was used before, and is false without one.
     */
    readonly getWithAllocationForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly unspentProof?: { readonly thumbprint: string; readonly jti: string };
    }) => Effect.Effect<
      {
        readonly link: RelayLinkedEnvironmentRecord;
        readonly allocation: ManagedEndpointAllocation | null;
        readonly proofSpent: boolean;
      } | null,
      EnvironmentLinkLookupPersistenceError
    >;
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
    readonly revokeForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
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

// A null last use is never stale: it means no use was recorded, not that there was none.
const staleSandboxLink = (before: string) =>
  and(
    eq(relayEnvironmentLinks.linkKind, "sandbox"),
    isNull(relayEnvironmentLinks.revokedAt),
    lt(relayEnvironmentLinks.lastUsedAt, before),
  );

const linkSelection = {
  environmentId: relayEnvironmentLinks.environmentId,
  environmentLabel: relayEnvironmentLinks.environmentLabel,
  environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
  endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
  endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
  endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
  createdAt: relayEnvironmentLinks.createdAt,
};

const whereActiveLink = (input: { readonly userId: string; readonly environmentId: string }) =>
  and(
    eq(relayEnvironmentLinks.userId, input.userId),
    eq(relayEnvironmentLinks.environmentId, input.environmentId),
    isNull(relayEnvironmentLinks.revokedAt),
  );

function toLinkedEnvironment(
  row: Pick<typeof relayEnvironmentLinks.$inferSelect, keyof typeof linkSelection>,
): RelayLinkedEnvironmentRecord {
  return {
    environmentId: row.environmentId as RelayClientEnvironmentRecord["environmentId"],
    label: row.environmentLabel.trim().length > 0 ? row.environmentLabel : row.environmentId,
    endpoint: {
      httpBaseUrl: row.endpointHttpBaseUrl,
      wsBaseUrl: row.endpointWsBaseUrl,
      providerKind:
        row.endpointProviderKind as RelayClientEnvironmentRecord["endpoint"]["providerKind"],
    },
    environmentPublicKey: row.environmentPublicKey,
    linkedAt: row.createdAt,
  };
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
      yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            // Serialize account switches for the same proven environment identity.
            yield* db.execute(
              sql`select pg_advisory_xact_lock(hashtext(${environmentId}), hashtext(${proof.environmentPublicKey}))`,
            );
            yield* db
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
                linkKind: input.kind,
                lastUsedAt: now,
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
                  // Whoever links last decides: a sandbox someone links by hand is theirs to keep.
                  linkKind: input.kind,
                  lastUsedAt: now,
                  revokedAt: null,
                  updatedAt: now,
                  holdWebhooksWhileOffline: inheritedHoldWebhooks,
                },
              });
            yield* db
              .update(relayEnvironmentLinks)
              .set({ revokedAt: now, updatedAt: now })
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

    markUsed: Effect.fn("relay.environment_links.mark_used")(function* (input) {
      const now = yield* DateTime.now;
      const writtenBefore = DateTime.formatIso(
        DateTime.subtract(now, { minutes: LINK_USAGE_WRITE_INTERVAL_MINUTES }),
      );
      yield* db
        .update(relayEnvironmentLinks)
        .set({ lastUsedAt: DateTime.formatIso(now) })
        .where(
          and(
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
            input.userId === undefined ? undefined : eq(relayEnvironmentLinks.userId, input.userId),
            input.environmentPublicKey === undefined
              ? undefined
              : eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
            or(
              isNull(relayEnvironmentLinks.lastUsedAt),
              lt(relayEnvironmentLinks.lastUsedAt, writtenBefore),
            ),
          ),
        )
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkUsagePersistenceError({
                operation: "mark-used",
                environmentId: input.environmentId,
                cause,
              }),
          ),
        );
    }),

    countStaleSandbox: Effect.fn("relay.environment_links.count_stale_sandbox")(function* (input) {
      const rows = yield* db
        .select({ count: count() })
        .from(relayEnvironmentLinks)
        .where(staleSandboxLink(input.before))
        .pipe(
          Effect.mapError(
            (cause) =>
              new EnvironmentLinkUsagePersistenceError({ operation: "count-stale", cause }),
          ),
        );
      return rows[0]?.count ?? 0;
    }),

    listStaleSandbox: Effect.fn("relay.environment_links.list_stale_sandbox")(function* (input) {
      return yield* db
        .select({
          userId: relayEnvironmentLinks.userId,
          environmentId: relayEnvironmentLinks.environmentId,
          lastUsedAt: sql<string>`${relayEnvironmentLinks.lastUsedAt}`,
        })
        .from(relayEnvironmentLinks)
        .where(staleSandboxLink(input.before))
        .orderBy(asc(relayEnvironmentLinks.lastUsedAt))
        .limit(input.limit)
        .pipe(
          Effect.mapError(
            (cause) => new EnvironmentLinkUsagePersistenceError({ operation: "list-stale", cause }),
          ),
        );
    }),

    revokeStaleSandbox: Effect.fn("relay.environment_links.revoke_stale_sandbox")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
        const revokedAt = DateTime.formatIso(yield* DateTime.now);
        const rows = yield* db
          .update(relayEnvironmentLinks)
          .set({ revokedAt, updatedAt: revokedAt })
          .where(
            and(
              eq(relayEnvironmentLinks.userId, input.userId),
              eq(relayEnvironmentLinks.environmentId, input.environmentId),
              staleSandboxLink(input.before),
            ),
          )
          .returning({ environmentPublicKey: relayEnvironmentLinks.environmentPublicKey })
          .pipe(
            Effect.mapError(
              (cause) =>
                new EnvironmentLinkUsagePersistenceError({
                  operation: "revoke-stale",
                  environmentId: input.environmentId,
                  cause,
                }),
            ),
          );
        return rows[0] ?? null;
      },
    ),

    listDeliveryPreferences: Effect.fn("relay.environment_links.list_delivery_preferences")(
      function* (input) {
        return yield* db
          .select({
            environmentId: relayEnvironmentLinks.environmentId,
            notificationsEnabled: relayEnvironmentLinks.notificationsEnabled,
            liveActivitiesEnabled: relayEnvironmentLinks.liveActivitiesEnabled,
          })
          .from(relayEnvironmentLinks)
          .where(
            and(
              eq(relayEnvironmentLinks.userId, input.userId),
              inArray(relayEnvironmentLinks.environmentId, [...input.environmentIds]),
              isNull(relayEnvironmentLinks.revokedAt),
            ),
          )
          .pipe(
            Effect.map((rows) => new Map(rows.map((row) => [row.environmentId, row]))),
            Effect.mapError(
              (cause) => new EnvironmentLinkListPersistenceError({ userId: input.userId, cause }),
            ),
          );
      },
    ),

    listForUser: Effect.fn("relay.environment_links.list_for_user")(function* (input) {
      return yield* db
        .select({
          environmentId: relayEnvironmentLinks.environmentId,
          environmentLabel: relayEnvironmentLinks.environmentLabel,
          endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
          endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
          endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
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
        .select(linkSelection)
        .from(relayEnvironmentLinks)
        .where(whereActiveLink(input))
        .limit(1)
        .pipe(
          Effect.map((rows) => (rows[0] ? toLinkedEnvironment(rows[0]) : null)),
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

    getWithAllocationForUser: Effect.fn("relay.environment_links.get_with_allocation_for_user")(
      function* (input) {
        yield* Effect.annotateCurrentSpan({
          "relay.environment_id": input.environmentId,
        });
        const { unspentProof } = input;
        const proofSpent = unspentProof
          ? exists(
              new QueryBuilder()
                .select({ jti: relayDpopProofs.jti })
                .from(relayDpopProofs)
                .where(
                  and(
                    eq(relayDpopProofs.thumbprint, unspentProof.thumbprint),
                    eq(relayDpopProofs.jti, unspentProof.jti),
                  ),
                ),
            )
          : sql`false`;
        return yield* db
          .select({
            link: linkSelection,
            allocation: allocationSelection,
            proofSpent: sql<boolean>`${proofSpent}`,
          })
          .from(relayEnvironmentLinks)
          .leftJoin(
            relayManagedEndpointAllocations,
            and(
              eq(relayManagedEndpointAllocations.userId, relayEnvironmentLinks.userId),
              eq(
                relayManagedEndpointAllocations.environmentId,
                relayEnvironmentLinks.environmentId,
              ),
            ),
          )
          .where(whereActiveLink(input))
          .limit(1)
          .pipe(
            Effect.map((rows) =>
              rows[0]
                ? {
                    link: toLinkedEnvironment(rows[0].link),
                    allocation: rows[0].allocation,
                    proofSpent: rows[0].proofSpent,
                  }
                : null,
            ),
            Effect.mapError(
              (cause) =>
                new EnvironmentLinkLookupPersistenceError({
                  userId: input.userId,
                  environmentId: input.environmentId,
                  cause,
                }),
            ),
          );
      },
    ),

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

    revokeForUser: Effect.fn("relay.environment_links.revoke_for_user")(function* (input) {
      yield* Effect.annotateCurrentSpan({
        "relay.environment_id": input.environmentId,
      });
      const revokedAt = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* db
        .update(relayEnvironmentLinks)
        .set({
          revokedAt,
          updatedAt: revokedAt,
        })
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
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
