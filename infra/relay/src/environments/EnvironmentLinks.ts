import type {
  RelayClientEnvironmentRecord,
  RelayEnvironmentLinkProofPayload,
  RelayEnvironmentLinkRequest,
  RelayEnvironmentRoute,
  RelayManagedEndpoint,
} from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { and, count, eq, exists, inArray, isNull, lt, ne, notExists, or, sql } from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";

import * as RelayDb from "../db.ts";
import {
  relayDpopProofs,
  relayEnvironmentLinks,
  relayManagedEndpointAllocations,
} from "../persistence/schema.ts";
import {
  allocationSelection,
  type ManagedEndpointAllocation,
} from "./ManagedEndpointAllocations.ts";

export interface RelayLinkedEnvironmentRecord extends Omit<
  RelayClientEnvironmentRecord,
  "routes" | "tunnelActive"
> {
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

export const REVOKED_ENVIRONMENT_LINK_RETENTION_DAYS = 30;
const ENVIRONMENT_LINK_PRUNE_BATCH_SIZE = 1_000;

export class EnvironmentLinks extends Context.Service<
  EnvironmentLinks,
  {
    /** False when the link it `renews` is gone, so nothing was saved. */
    readonly upsert: (input: {
      readonly userId: string;
      readonly request: RelayEnvironmentLinkRequest;
      readonly proof: RelayEnvironmentLinkProofPayload;
      readonly endpoint: RelayManagedEndpoint;
      readonly directAccess: boolean;
      /** The `linkedAt` of the only link this may change. Without it, any link is replaced. */
      readonly renews?: string | undefined;
    }) => Effect.Effect<boolean, EnvironmentLinkUpsertPersistenceError>;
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
    readonly countForUser: (input: {
      readonly userId: string;
    }) => Effect.Effect<number, EnvironmentLinkListPersistenceError>;
    /** False when the link is gone or only publishes agent activity, so nothing was saved. */
    readonly saveRoutes: (input: {
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly routes: ReadonlyArray<RelayEnvironmentRoute>;
    }) => Effect.Effect<boolean, EnvironmentLinkEnvironmentLookupPersistenceError>;
    /** False when the link is gone or its host does not accept devices without a tunnel. */
    readonly setTunnel: (input: {
      readonly userId: string;
      readonly environmentId: string;
      /** The tunnel's address, or null to turn the tunnel off. */
      readonly endpoint: RelayManagedEndpoint | null;
      /** The host asked, which only one that accepts devices without a tunnel can. */
      readonly fromHost?: boolean;
    }) => Effect.Effect<boolean, EnvironmentLinkEnvironmentLookupPersistenceError>;
    readonly updateLiveActivityPreference: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly environmentPublicKey: string;
      readonly liveActivitiesEnabled: boolean;
    }) => Effect.Effect<boolean, EnvironmentLinkEnvironmentLookupPersistenceError>;
    /** False when that link is gone, even if the machine was linked again since. */
    readonly revokeForUser: (input: {
      readonly userId: string;
      readonly environmentId: string;
      readonly linkedAt: string;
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

const linkSelection = {
  environmentId: relayEnvironmentLinks.environmentId,
  environmentLabel: relayEnvironmentLinks.environmentLabel,
  environmentPublicKey: relayEnvironmentLinks.environmentPublicKey,
  endpointHttpBaseUrl: relayEnvironmentLinks.endpointHttpBaseUrl,
  endpointWsBaseUrl: relayEnvironmentLinks.endpointWsBaseUrl,
  endpointProviderKind: relayEnvironmentLinks.endpointProviderKind,
  directAccess: relayEnvironmentLinks.directAccessEnabled,
  createdAt: relayEnvironmentLinks.createdAt,
};

const whereActiveLink = (input: { readonly userId: string; readonly environmentId: string }) =>
  and(
    eq(relayEnvironmentLinks.userId, input.userId),
    eq(relayEnvironmentLinks.environmentId, input.environmentId),
    isNull(relayEnvironmentLinks.revokedAt),
  );

function toLinkedEnvironment(
  row: Pick<
    typeof relayEnvironmentLinks.$inferSelect,
    Exclude<keyof typeof linkSelection, "directAccess">
  > & { readonly directAccess: boolean },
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
    directAccess: row.directAccess,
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
      return yield* db.$client
        .withTransaction(
          Effect.gen(function* () {
            // Serialize account switches for the same proven environment identity.
            yield* db.execute(
              sql`select pg_advisory_xact_lock(hashtext(${environmentId}), hashtext(${proof.environmentPublicKey}))`,
            );
            const changes = {
              environmentPublicKey: proof.environmentPublicKey,
              environmentLabel: proof.descriptor.label,
              endpointHttpBaseUrl: endpoint.httpBaseUrl,
              endpointWsBaseUrl: endpoint.wsBaseUrl,
              endpointProviderKind: endpoint.providerKind,
              notificationsEnabled: request.notificationsEnabled,
              liveActivitiesEnabled: request.liveActivitiesEnabled,
              managedTunnelsEnabled: request.managedTunnelsEnabled,
              directAccessEnabled: input.directAccess,
              // The host reports again once it is linked.
              routes: null,
              routesUpdatedAt: null,
              createdByDeviceId: request.deviceId ?? null,
              updatedAt: now,
              holdWebhooksWhileOffline: inheritedHoldWebhooks,
            };
            if (input.renews === undefined) {
              yield* db
                .insert(relayEnvironmentLinks)
                .values({ ...changes, userId: input.userId, environmentId, createdAt: now })
                .onConflictDoUpdate({
                  target: [relayEnvironmentLinks.userId, relayEnvironmentLinks.environmentId],
                  set: {
                    ...changes,
                    // A machine linked again gets a new `linkedAt`, so a removal confirmed for the
                    // old link cannot take the new one.
                    createdAt: sql`CASE WHEN ${relayEnvironmentLinks.revokedAt} IS NULL THEN ${relayEnvironmentLinks.createdAt} ELSE ${now} END`,
                    revokedAt: null,
                  },
                });
            } else {
              const renewed = yield* db
                .update(relayEnvironmentLinks)
                .set(changes)
                .where(
                  and(
                    eq(relayEnvironmentLinks.userId, input.userId),
                    eq(relayEnvironmentLinks.environmentId, environmentId),
                    eq(relayEnvironmentLinks.createdAt, input.renews),
                    isNull(relayEnvironmentLinks.revokedAt),
                  ),
                )
                .returning({ environmentId: relayEnvironmentLinks.environmentId });
              if (renewed.length === 0) return false;
            }
            yield* db
              .update(relayEnvironmentLinks)
              .set({ revokedAt: now, updatedAt: now, routes: null, routesUpdatedAt: null })
              .where(
                and(
                  eq(relayEnvironmentLinks.environmentId, environmentId),
                  eq(relayEnvironmentLinks.environmentPublicKey, proof.environmentPublicKey),
                  ne(relayEnvironmentLinks.userId, input.userId),
                  isNull(relayEnvironmentLinks.revokedAt),
                ),
              );
            return true;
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
          directAccess: relayEnvironmentLinks.directAccessEnabled,
          routes: relayEnvironmentLinks.routes,
          // Matches what the tunnel limit counts, so freeing a listed tunnel always frees a slot.
          tunnelActive: sql<boolean>`${relayEnvironmentLinks.managedTunnelsEnabled} AND ${relayManagedEndpointAllocations.tunnelId} IS NOT NULL AND ${relayManagedEndpointAllocations.tunnelReleasedAt} IS NULL`,
          createdAt: relayEnvironmentLinks.createdAt,
        })
        .from(relayEnvironmentLinks)
        .leftJoin(
          relayManagedEndpointAllocations,
          and(
            eq(relayManagedEndpointAllocations.userId, relayEnvironmentLinks.userId),
            eq(relayManagedEndpointAllocations.environmentId, relayEnvironmentLinks.environmentId),
          ),
        )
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
              directAccess: row.directAccess,
              tunnelActive: row.tunnelActive,
              routes: row.routes ?? [],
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
          directAccess: relayEnvironmentLinks.directAccessEnabled,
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
              directAccess: row.directAccess,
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

    countForUser: Effect.fn("relay.environment_links.count_for_user")(function* (input) {
      return yield* db
        .select({ links: count() })
        .from(relayEnvironmentLinks)
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            isNull(relayEnvironmentLinks.revokedAt),
          ),
        )
        .pipe(
          Effect.map((rows) => rows[0]?.links ?? 0),
          Effect.mapError(
            (cause) => new EnvironmentLinkListPersistenceError({ userId: input.userId, cause }),
          ),
        );
    }),

    // Neither write touches updatedAt unless the tunnel changes: the tunnel limit reads it as the
    // time the link last gave its tunnel up.
    saveRoutes: Effect.fn("relay.environment_links.save_routes")(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      const routesUpdatedAt = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* (
        db
          .update(relayEnvironmentLinks)
          // Only a host that accepts devices without a tunnel reports its routes.
          .set({ routes: input.routes, routesUpdatedAt, directAccessEnabled: true })
          .where(
            and(
              eq(relayEnvironmentLinks.environmentId, input.environmentId),
              eq(relayEnvironmentLinks.environmentPublicKey, input.environmentPublicKey),
              isNull(relayEnvironmentLinks.revokedAt),
              or(
                eq(relayEnvironmentLinks.managedTunnelsEnabled, true),
                eq(relayEnvironmentLinks.directAccessEnabled, true),
              ),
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
          )
      );
      return rows.length > 0;
    }),

    setTunnel: Effect.fn("relay.environment_links.set_tunnel")(function* (input) {
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": input.environmentId });
      const updatedAt = DateTime.formatIso(yield* DateTime.now);
      const rows = yield* db
        .update(relayEnvironmentLinks)
        .set(
          input.endpoint === null
            ? {
                endpointProviderKind: "manual",
                managedTunnelsEnabled: false,
                directAccessEnabled: true,
                updatedAt,
              }
            : {
                endpointHttpBaseUrl: input.endpoint.httpBaseUrl,
                endpointWsBaseUrl: input.endpoint.wsBaseUrl,
                endpointProviderKind: input.endpoint.providerKind,
                managedTunnelsEnabled: true,
                // A new device finds the machine through its tunnel now.
                routes: null,
                routesUpdatedAt: null,
                updatedAt,
              },
        )
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            isNull(relayEnvironmentLinks.revokedAt),
            or(
              eq(relayEnvironmentLinks.directAccessEnabled, true),
              input.fromHost ? eq(relayEnvironmentLinks.managedTunnelsEnabled, true) : undefined,
            ),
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
          routes: null,
          routesUpdatedAt: null,
        })
        .where(
          and(
            eq(relayEnvironmentLinks.userId, input.userId),
            eq(relayEnvironmentLinks.environmentId, input.environmentId),
            eq(relayEnvironmentLinks.createdAt, input.linkedAt),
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
