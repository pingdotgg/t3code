// oxlint-disable effecttsgo/node-builtin-import -- hashes inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  RelayManagedEndpoint,
  RelayManagedEndpointOrigin,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import { and, asc, eq, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { ensureDefaultOrg, findActiveOrg, isActiveUser } from "../auth/organizations.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import {
  environmentCredentials,
  environmentGrants,
  environmentLinks,
  tunnelAllocations,
} from "../persistence/schema.ts";
import * as TunnelRegistry from "../tunnel/TunnelRegistry.ts";
import * as EnvironmentSessions from "./EnvironmentSessions.ts";
import {
  endpointKeyFor,
  managedEndpoint,
  provisionTunnel,
  releaseTunnel,
} from "./TunnelAllocations.ts";

/** The environment is actively linked under another key; it must be unlinked first. */
export class EnvironmentKeyMismatch extends Schema.TaggedError<EnvironmentKeyMismatch>()(
  "EnvironmentKeyMismatch",
  { environmentId: Schema.String },
) {
  override get message(): string {
    return `Environment '${this.environmentId}' is already linked under another key`;
  }
}

const hashCredential = (credential: string) =>
  NodeCrypto.createHash("sha256").update(credential).digest("base64url");

/**
 * Links that still authorize something: not revoked, the owner not banned and still in the org,
 * the org not suspended. Every use of a link reads it through here.
 */
export const selectActiveLinks = (db: CloudDb.CloudDatabase, match: SQL) =>
  db
    .select({
      id: environmentLinks.id,
      orgId: environmentLinks.orgId,
      ownerUserId: environmentLinks.ownerUserId,
      environmentId: environmentLinks.environmentId,
      label: environmentLinks.environmentLabel,
      publicKey: environmentLinks.environmentPublicKey,
      endpointKey: environmentLinks.endpointKey,
      endpoint: {
        httpBaseUrl: environmentLinks.httpBaseUrl,
        wsBaseUrl: environmentLinks.wsBaseUrl,
        providerKind: environmentLinks.providerKind,
      },
      createdAt: environmentLinks.createdAt,
      allocation: {
        tunnelId: tunnelAllocations.tunnelId,
        generation: tunnelAllocations.generation,
        connectorTokenHash: tunnelAllocations.connectorTokenHash,
        hostname: tunnelAllocations.hostname,
        releasedAt: tunnelAllocations.releasedAt,
      },
    })
    .from(environmentLinks)
    .innerJoin(user, eq(user.id, environmentLinks.ownerUserId))
    .innerJoin(organization, eq(organization.id, environmentLinks.orgId))
    .innerJoin(
      member,
      and(
        eq(member.organizationId, environmentLinks.orgId),
        eq(member.userId, environmentLinks.ownerUserId),
      ),
    )
    .leftJoin(tunnelAllocations, eq(tunnelAllocations.endpointKey, environmentLinks.endpointKey))
    .where(
      and(
        match,
        isNull(environmentLinks.revokedAt),
        isActiveUser,
        isNull(organization.suspendedAt),
      ),
    )
    .orderBy(asc(environmentLinks.createdAt), asc(environmentLinks.id));

export type ActiveLink = Awaited<ReturnType<typeof selectActiveLinks>>[number];

export const forOwner = (userId: string, environmentId: string) =>
  and(eq(environmentLinks.ownerUserId, userId), eq(environmentLinks.environmentId, environmentId))!;

/**
 * Ends the grants on a machine that leaves the org or its owner. They name an environment id, so
 * they would otherwise hold for whichever machine is linked under it next.
 */
export const revokeGrantsOn = async (
  tx: CloudDb.CloudDatabase,
  { orgId, environmentId }: { readonly orgId: string; readonly environmentId: string },
) => {
  const revoked = await tx
    .update(environmentGrants)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        eq(environmentGrants.orgId, orgId),
        eq(environmentGrants.environmentId, environmentId),
        isNull(environmentGrants.revokedAt),
      ),
    )
    .returning({ id: environmentGrants.id });
  // For the audit entry of whatever ended them.
  return revoked.length > 0 ? { revokedGrants: revoked.length } : {};
};

export interface EnvironmentKey {
  readonly userId: string;
  readonly environmentId: string;
}

export class EnvironmentLinks extends Context.Service<
  EnvironmentLinks,
  {
    /** Where the user links machines: the org their session has active, or else their default org. */
    readonly findLinkingOrg: (input: {
      readonly userId: string;
      readonly activeOrganizationId: string | null;
    }) => Effect.Effect<string, CloudDb.CloudDbError>;
    readonly getForUser: (
      key: EnvironmentKey,
    ) => Effect.Effect<ActiveLink | null, CloudDb.CloudDbError>;
    readonly getByEndpointKey: (
      endpointKey: string,
    ) => Effect.Effect<ActiveLink | null, CloudDb.CloudDbError>;
    /** The link an environment credential was issued with. */
    readonly authenticate: (
      credential: string,
    ) => Effect.Effect<ActiveLink | null, CloudDb.CloudDbError>;
    /**
     * Links the machine and returns its new credential, plus a tunnel when `origin` is given. It
     * joins the org the session has active; without one it stays where it is linked, and a new
     * machine joins the user's default org.
     */
    readonly link: (
      input: EnvironmentKey & {
        readonly activeOrganizationId: string | null;
        readonly headers: AuditHeaders;
        readonly label: string;
        readonly publicKey: string;
        readonly origin: RelayManagedEndpointOrigin | null;
        /** Where a machine without a tunnel says it is reached. */
        readonly endpoint: RelayManagedEndpoint;
      },
    ) => Effect.Effect<
      {
        readonly endpoint: RelayManagedEndpoint;
        readonly runtime: RelayManagedEndpointRuntimeConfig | null;
        readonly credential: string;
      },
      EnvironmentKeyMismatch | CloudDb.CloudDbError
    >;
    /** False when nothing was linked. Live connections end once the revocation is stored. */
    readonly unlink: (
      key: EnvironmentKey & { readonly headers: AuditHeaders },
    ) => Effect.Effect<boolean, CloudDb.CloudDbError>;
    /**
     * Unlinks it for everyone in these orgs, or in all when null, and for the actor themselves. The
     * orgs are asked for inside the transaction, so they are those the actor manages by then.
     */
    readonly unlinkManaged: (input: {
      readonly environmentId: string;
      readonly actorUserId: string;
      readonly managedOrgIds: (tx: CloudDb.CloudDatabase) => Promise<ReadonlyArray<string> | null>;
      readonly headers: AuditHeaders;
    }) => Effect.Effect<boolean, CloudDb.CloudDbError>;
    /**
     * Ends the live tunnels of someone who no longer has access, in one org or in all, and before
     * that the sessions their machines gave to others.
     */
    readonly closeTunnelsOf: (input: {
      readonly ownerUserId: string;
      readonly orgId?: string;
      readonly endedByUserId: string;
      readonly headers: AuditHeaders;
    }) => Effect.Effect<void, CloudDb.CloudDbError>;
    readonly releaseTunnel: (
      key: EnvironmentKey & { readonly headers: AuditHeaders },
    ) => Effect.Effect<boolean, CloudDb.CloudDbError>;
    /** False when the host must ask for a new connector token instead. */
    readonly updateOrigin: (
      link: ActiveLink,
      input: { readonly tunnelId: string; readonly origin: RelayManagedEndpointOrigin },
    ) => Effect.Effect<boolean, CloudDb.CloudDbError>;
    /** Replaces the connector token. Null when the link was revoked meanwhile. */
    readonly recoverTunnel: (
      link: ActiveLink,
      input: { readonly origin: RelayManagedEndpointOrigin; readonly headers: AuditHeaders },
    ) => Effect.Effect<RelayManagedEndpointRuntimeConfig | null, CloudDb.CloudDbError>;
    readonly markConnected: (endpointKey: string) => Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/environments/EnvironmentLinks") {}

export const layer = Layer.effect(
  EnvironmentLinks,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const tunnels = yield* TunnelRegistry.TunnelRegistry;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;

    const findOne = (operation: string, match: SQL) =>
      db
        .run(operation, (tx) => selectActiveLinks(tx, match).limit(1))
        .pipe(Effect.map((rows) => rows[0] ?? null));

    const readUser = async (tx: CloudDb.CloudDatabase, userId: string) => {
      const [row] = await tx
        .select({ id: user.id, name: user.name })
        .from(user)
        .where(eq(user.id, userId));
      if (!row) throw new Error("The calling user no longer exists");
      return row;
    };

    /** False when nothing matched. Live connections end once the revocation is stored. */
    const revokeLinks = Effect.fnUntraced(function* (input: {
      readonly match: (tx: CloudDb.CloudDatabase) => Promise<SQL>;
      readonly actorUserId: string;
      readonly headers: AuditHeaders;
    }) {
      const revoked = yield* db.transaction("unlink-environment", async (tx) => {
        const match = await input.match(tx);
        const rows = await tx
          .update(environmentLinks)
          .set({ revokedAt: sql`now()`, updatedAt: sql`now()` })
          .where(and(match, isNull(environmentLinks.revokedAt)))
          .returning();
        for (const row of rows) {
          await tx
            .update(environmentCredentials)
            .set({ revokedAt: sql`now()` })
            .where(
              and(
                eq(environmentCredentials.linkId, row.id),
                isNull(environmentCredentials.revokedAt),
              ),
            );
          await releaseTunnel(tx, row.endpointKey);
          const ended = await revokeGrantsOn(tx, row);
          await recordAudit(tx, {
            action: "environment.unlinked",
            orgId: row.orgId,
            actorUserId: input.actorUserId,
            targetType: "environment",
            targetId: row.environmentId,
            metadata: { ownerUserId: row.ownerUserId, ...ended },
            headers: input.headers,
          });
        }
        return rows;
      });
      yield* sessions.endActorSessions({
        hosts: revoked.filter(({ managedTunnelsEnabled }) => managedTunnelsEnabled),
        endedByUserId: input.actorUserId,
        headers: input.headers,
      });
      for (const row of revoked) yield* tunnels.close(row.endpointKey, "revoked");
      return revoked.length > 0;
    }, EnvironmentSessions.finishAfterHangup);

    return EnvironmentLinks.of({
      findLinkingOrg: Effect.fn("EnvironmentLinks.findLinkingOrg")(
        ({ userId, activeOrganizationId }) =>
          db.run(
            "find-linking-org",
            async (tx) =>
              (await findActiveOrg(tx, userId, activeOrganizationId)) ??
              (await ensureDefaultOrg(tx, await readUser(tx, userId))),
          ),
      ),
      getForUser: Effect.fn("EnvironmentLinks.getForUser")(({ userId, environmentId }) =>
        findOne("get-link", forOwner(userId, environmentId)),
      ),
      getByEndpointKey: Effect.fn("EnvironmentLinks.getByEndpointKey")((endpointKey) =>
        findOne("get-link-by-endpoint", eq(environmentLinks.endpointKey, endpointKey)),
      ),
      authenticate: Effect.fn("EnvironmentLinks.authenticate")((credential) =>
        findOne(
          "authenticate-environment",
          sql`exists (${db.handle
            .select({ id: environmentCredentials.id })
            .from(environmentCredentials)
            .where(
              and(
                eq(environmentCredentials.linkId, environmentLinks.id),
                eq(environmentCredentials.credentialHash, hashCredential(credential)),
                isNull(environmentCredentials.revokedAt),
              ),
            )})`,
        ),
      ),

      link: Effect.fn("EnvironmentLinks.link")(function* (input) {
        const { userId, environmentId, headers } = input;
        const endpointKey = endpointKeyFor(userId, environmentId);
        const outcome = yield* db.transaction("link-environment", async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${environmentId}, 2))`,
          );
          const owner = await readUser(tx, userId);
          const [existing] = await tx
            .select()
            .from(environmentLinks)
            .where(and(forOwner(userId, environmentId), isNull(environmentLinks.revokedAt)))
            .for("update");
          // The account alone must not move an active link, its tunnel and its trust to another key.
          if (existing && existing.environmentPublicKey !== input.publicKey) return null;

          // The machine holds one credential, so signing in with another account moves its link.
          const moved = await tx
            .update(environmentLinks)
            .set({ revokedAt: sql`now()`, updatedAt: sql`now()` })
            .where(
              and(
                eq(environmentLinks.environmentId, environmentId),
                eq(environmentLinks.environmentPublicKey, input.publicKey),
                ne(environmentLinks.ownerUserId, userId),
                isNull(environmentLinks.revokedAt),
              ),
            )
            .returning({
              ...EnvironmentSessions.sessionHostColumns,
              managedTunnelsEnabled: environmentLinks.managedTunnelsEnabled,
            });
          for (const other of moved) {
            await releaseTunnel(tx, other.endpointKey);
            const ended = await revokeGrantsOn(tx, { orgId: other.orgId, environmentId });
            await recordAudit(tx, {
              action: "environment.taken_over",
              // In the log of the org that lost the machine.
              orgId: other.orgId,
              actorUserId: userId,
              targetType: "environment",
              targetId: environmentId,
              metadata: { previousOwnerUserId: other.ownerUserId, ...ended },
              headers,
            });
          }

          // Where it is linked already, unless its owner has left that org.
          const [current] = existing
            ? await tx
                .select({ orgId: member.organizationId })
                .from(member)
                .where(and(eq(member.organizationId, existing.orgId), eq(member.userId, userId)))
                .limit(1)
            : [];
          const orgId =
            (await findActiveOrg(tx, userId, input.activeOrganizationId)) ??
            current?.orgId ??
            (await ensureDefaultOrg(tx, owner));
          const left =
            existing && existing.orgId !== orgId
              ? {
                  previousOrgId: existing.orgId,
                  ...(await revokeGrantsOn(tx, { orgId: existing.orgId, environmentId })),
                }
              : {};
          const endpoint =
            input.origin === null ? input.endpoint : managedEndpoint(config, endpointKey);
          const row = {
            orgId,
            ownerUserId: userId,
            environmentId,
            environmentLabel: input.label,
            environmentPublicKey: input.publicKey,
            endpointKey,
            ...endpoint,
            managedTunnelsEnabled: input.origin !== null,
            updatedAt: sql`now()`,
          };
          const [link] = existing
            ? await tx
                .update(environmentLinks)
                .set(row)
                .where(eq(environmentLinks.id, existing.id))
                .returning({ id: environmentLinks.id })
            : await tx.insert(environmentLinks).values(row).returning({ id: environmentLinks.id });
          const linkId = link!.id;

          await tx
            .update(environmentCredentials)
            .set({ revokedAt: sql`now()` })
            .where(
              and(
                eq(environmentCredentials.linkId, linkId),
                isNull(environmentCredentials.revokedAt),
              ),
            );
          const credential = `t3env_${NodeCrypto.randomBytes(16).toString("hex")}_${NodeCrypto.randomBytes(32).toString("hex")}`;
          await tx
            .insert(environmentCredentials)
            .values({ linkId, credentialHash: hashCredential(credential) });

          if (input.origin === null) await releaseTunnel(tx, endpointKey);
          const runtime =
            input.origin === null
              ? null
              : await provisionTunnel(tx, config, {
                  orgId,
                  environmentId,
                  endpointKey,
                  origin: input.origin,
                });
          await recordAudit(tx, {
            action: "environment.linked",
            orgId,
            actorUserId: userId,
            targetType: "environment",
            targetId: environmentId,
            metadata: {
              label: input.label,
              managedTunnel: input.origin !== null,
              ...left,
            },
            headers,
          });
          // Its grants ended with the org it left, or its tunnel ends below.
          const reset =
            existing && (existing.orgId !== orgId || runtime === null) ? [existing] : [];
          return { endpoint, runtime, credential, moved, reset };
        });
        if (outcome === null) return yield* new EnvironmentKeyMismatch({ environmentId });
        const { moved, reset, ...result } = outcome;
        yield* sessions.endActorSessions({
          hosts: [...moved, ...reset].filter(({ managedTunnelsEnabled }) => managedTunnelsEnabled),
          endedByUserId: userId,
          headers,
        });
        for (const other of moved) yield* tunnels.close(other.endpointKey, "revoked");
        if (result.runtime === null) yield* tunnels.close(endpointKey, "revoked");
        return result;
      }, EnvironmentSessions.finishAfterHangup),

      unlink: Effect.fn("EnvironmentLinks.unlink")(({ userId, environmentId, headers }) =>
        revokeLinks({
          match: async () => forOwner(userId, environmentId),
          actorUserId: userId,
          headers,
        }),
      ),
      unlinkManaged: Effect.fn("EnvironmentLinks.unlinkManaged")(
        ({ environmentId, actorUserId, managedOrgIds, headers }) =>
          revokeLinks({
            match: async (tx) => {
              const orgIds = await managedOrgIds(tx);
              return and(
                eq(environmentLinks.environmentId, environmentId),
                orgIds === null
                  ? undefined
                  : or(
                      inArray(environmentLinks.orgId, [...orgIds]),
                      eq(environmentLinks.ownerUserId, actorUserId),
                    ),
              )!;
            },
            actorUserId,
            headers,
          }),
      ),

      closeTunnelsOf: Effect.fn("EnvironmentLinks.closeTunnelsOf")(function* (input) {
        const links = yield* db.run("list-owned-endpoints", (tx) =>
          tx
            .select(EnvironmentSessions.sessionHostColumns)
            .from(environmentLinks)
            .where(
              and(
                eq(environmentLinks.ownerUserId, input.ownerUserId),
                input.orgId === undefined ? undefined : eq(environmentLinks.orgId, input.orgId),
                isNull(environmentLinks.revokedAt),
              ),
            ),
        );
        const online = links.filter(({ endpointKey }) => tunnels.get(endpointKey) !== undefined);
        yield* sessions.endActorSessions({ hosts: online, ...input });
        for (const { endpointKey } of links) yield* tunnels.close(endpointKey, "revoked");
      }),

      releaseTunnel: Effect.fn("EnvironmentLinks.releaseTunnel")(function* (key) {
        const link = yield* findOne("get-link", forOwner(key.userId, key.environmentId));
        if (link === null) return false;
        yield* db.transaction("release-tunnel", async (tx) => {
          if (!(await releaseTunnel(tx, link.endpointKey))) return;
          await recordAudit(tx, {
            action: "tunnel.released",
            orgId: link.orgId,
            actorUserId: key.userId,
            targetType: "environment",
            targetId: link.environmentId,
            headers: key.headers,
          });
        });
        yield* tunnels.close(link.endpointKey, "superseded");
        return true;
      }),

      updateOrigin: Effect.fn("EnvironmentLinks.updateOrigin")(function* (link, input) {
        const rows = yield* db.run("update-tunnel-origin", (tx) =>
          tx
            .update(tunnelAllocations)
            .set({ origin: input.origin, updatedAt: sql`now()` })
            .where(
              and(
                eq(tunnelAllocations.endpointKey, link.endpointKey),
                sql`${tunnelAllocations.tunnelId}::text = ${input.tunnelId}`,
                isNull(tunnelAllocations.releasedAt),
              ),
            )
            .returning({ endpointKey: tunnelAllocations.endpointKey }),
        );
        return rows.length > 0;
      }),

      recoverTunnel: Effect.fn("EnvironmentLinks.recoverTunnel")((link, { origin, headers }) =>
        db.transaction("recover-tunnel", async (tx) => {
          const [active] = await tx
            .select({ id: environmentLinks.id })
            .from(environmentLinks)
            .where(and(eq(environmentLinks.id, link.id), isNull(environmentLinks.revokedAt)))
            .for("update");
          if (!active) return null;
          await recordAudit(tx, {
            action: "tunnel.recovered",
            orgId: link.orgId,
            // The machine asks by itself, as its owner.
            actorUserId: link.ownerUserId,
            targetType: "environment",
            targetId: link.environmentId,
            headers,
          });
          return provisionTunnel(tx, config, { ...link, origin });
        }),
      ),

      markConnected: Effect.fn("EnvironmentLinks.markConnected")((endpointKey) =>
        db
          .run("mark-tunnel-connected", (tx) =>
            tx
              .update(tunnelAllocations)
              .set({ lastConnectedAt: sql`now()` })
              .where(eq(tunnelAllocations.endpointKey, endpointKey)),
          )
          .pipe(Effect.asVoid),
      ),
    });
  }),
);
