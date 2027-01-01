import { CabriCodeGrantAccessLevel } from "@t3tools/contracts/cabricodeEnvironment";
import {
  and,
  asc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNull,
  lte,
  ne,
  not,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { recordAudit } from "../auth/audit.ts";
import { holdsRole, isActiveUser } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import { member, user } from "../persistence/auth-schema.ts";
import {
  environmentGrants,
  environmentLinks,
  orgSettings,
  teamMembers,
  teams,
} from "../persistence/schema.ts";
import { type ActiveLink, forOwner, selectActiveLinks } from "./EnvironmentLinks.ts";
import * as EnvironmentSessions from "./EnvironmentSessions.ts";

export interface EnvironmentAccess {
  readonly link: ActiveLink;
  readonly isOwner: boolean;
  /** Null for the owner, who needs no grant. */
  readonly grantedAccessLevel: CabriCodeGrantAccessLevel | null;
}

/** One whose time is up counts no more, whether or not the sweep has revoked it. */
export const isActiveGrant = and(
  isNull(environmentGrants.revokedAt),
  or(isNull(environmentGrants.expiresAt), gt(environmentGrants.expiresAt, sql`now()`)),
)!;

/** Lets its holder run things on the machine, as every level but `connect` does. */
export const isOperatingGrant = ne(environmentGrants.accessLevel, "connect");

/**
 * An active grant that opens something now. An org with `enforceSandboxOnlySharing` honors none
 * that lets its holder run things, on any machine: that one is a sandbox is only what its
 * provisioner says.
 */
export const isHonoredGrant = (db: CloudDb.CloudDatabase) =>
  and(
    isActiveGrant,
    or(
      not(isOperatingGrant),
      notExists(
        db
          .select({ orgId: orgSettings.orgId })
          .from(orgSettings)
          .where(
            and(
              eq(orgSettings.orgId, environmentGrants.orgId),
              eq(orgSettings.enforceSandboxOnlySharing, true),
            ),
          ),
      ),
    ),
  )!;
const isOverdueGrant = and(
  isNull(environmentGrants.revokedAt),
  lte(environmentGrants.expiresAt, sql`now()`),
);

/**
 * Whose sessions a grant's end ends. Who held a role or was in a team since is unknown, so for
 * those it is everyone's who has a grant.
 */
export const actorOf = (grant: { readonly subjectType: string; readonly subjectId: string }) =>
  grant.subjectType === "user" ? { actorUserId: grant.subjectId } : {};

/** The grants that hold for a user now: by their id, their role in the org, or a team they are in. */
const selectHeldGrants = (db: CloudDb.CloudDatabase, userId: string, match: SQL) =>
  db
    .select({
      orgId: environmentGrants.orgId,
      environmentId: environmentGrants.environmentId,
      accessLevel: environmentGrants.accessLevel,
    })
    .from(environmentGrants)
    .innerJoin(
      member,
      and(eq(member.organizationId, environmentGrants.orgId), eq(member.userId, userId)),
    )
    .innerJoin(user, eq(user.id, member.userId))
    .where(
      and(
        match,
        isHonoredGrant(db),
        isActiveUser,
        or(
          and(
            eq(environmentGrants.subjectType, "user"),
            eq(environmentGrants.subjectId, userId),
            // Someone who left and came back does not get their old access with it.
            gte(environmentGrants.createdAt, sql`${member.createdAt} at time zone 'utc'`),
          ),
          and(
            eq(environmentGrants.subjectType, "role"),
            holdsRole(member.role, environmentGrants.subjectId),
          ),
          and(
            eq(environmentGrants.subjectType, "team"),
            exists(
              db
                .select({ id: teams.id })
                .from(teamMembers)
                .innerJoin(teams, eq(teams.id, teamMembers.teamId))
                .where(
                  and(
                    eq(teamMembers.userId, userId),
                    eq(teams.orgId, environmentGrants.orgId),
                    // The column also holds names of roles, which are no uuids.
                    sql`${teams.id}::text = ${environmentGrants.subjectId}`,
                  ),
                ),
            ),
          ),
        ),
      ),
    );
type HeldGrant = Awaited<ReturnType<typeof selectHeldGrants>>[number];

const accessTo = (
  link: ActiveLink,
  userId: string,
  grants: ReadonlyArray<HeldGrant>,
): EnvironmentAccess | null => {
  if (link.ownerUserId === userId) return { link, isOwner: true, grantedAccessLevel: null };
  const levels = grants
    .filter((grant) => grant.orgId === link.orgId && grant.environmentId === link.environmentId)
    .map((grant) => grant.accessLevel);
  const highest = CabriCodeGrantAccessLevel.literals.findLast((level) => levels.includes(level));
  return highest ? { link, isOwner: false, grantedAccessLevel: highest } : null;
};

/** Own link first, then the oldest: linking someone's environment id again must not divert. */
const findAccess = async (
  tx: CloudDb.CloudDatabase,
  userId: string,
  grants: ReadonlyArray<HeldGrant>,
  own: SQL,
) => {
  const links = await selectActiveLinks(
    tx,
    or(
      own,
      and(
        inArray(environmentLinks.orgId, [...new Set(grants.map(({ orgId }) => orgId))]),
        inArray(environmentLinks.environmentId, [
          ...new Set(grants.map(({ environmentId }) => environmentId)),
        ]),
      ),
    )!,
  );
  const found = new Map<string, EnvironmentAccess>();
  for (const link of links) {
    const access = accessTo(link, userId, grants);
    if (access && (access.isOwner || !found.has(link.environmentId))) {
      found.set(link.environmentId, access);
    }
  }
  return [...found.values()];
};

/** Null when the user may not reach it, or nothing is linked under this id. */
export const findEnvironmentAccess = async (
  tx: CloudDb.CloudDatabase,
  userId: string,
  environmentId: string,
): Promise<EnvironmentAccess | null> => {
  const grants = await selectHeldGrants(
    tx,
    userId,
    eq(environmentGrants.environmentId, environmentId),
  );
  const [access] = await findAccess(tx, userId, grants, forOwner(userId, environmentId));
  return access ?? null;
};

/** The same for one org's machine, whatever else is linked under the id elsewhere. */
export const findOrgEnvironmentAccess = async (
  tx: CloudDb.CloudDatabase,
  { userId, orgId, environmentId }: Record<"userId" | "orgId" | "environmentId", string>,
): Promise<EnvironmentAccess | null> => {
  const grants = await selectHeldGrants(
    tx,
    userId,
    and(eq(environmentGrants.orgId, orgId), eq(environmentGrants.environmentId, environmentId))!,
  );
  const own = and(forOwner(userId, environmentId), eq(environmentLinks.orgId, orgId))!;
  return (await findAccess(tx, userId, grants, own))[0] ?? null;
};

/**
 * Decides who may reach a linked machine: its owner, and the members of its org who hold a grant.
 * Read on every use, so revoking a grant or a membership, or banning the user, counts at once.
 */
export class EnvironmentGrants extends Context.Service<
  EnvironmentGrants,
  {
    /** The user's own machines in the org and those shared with them, one entry each. */
    readonly listAccessibleEnvironments: (
      userId: string,
      orgId: string,
    ) => Effect.Effect<ReadonlyArray<EnvironmentAccess>, CloudDb.CloudDbError>;
    /** Null when the user may not reach it, or nothing is linked under this id. */
    readonly authorizeEnvironmentAccess: (
      userId: string,
      environmentId: string,
    ) => Effect.Effect<EnvironmentAccess | null, CloudDb.CloudDbError>;
    /**
     * Revokes the grants whose time is up, and ends the sessions machines gave out for them. New
     * connections stop without it, at the moment a grant expires.
     */
    readonly sweepExpiredGrants: Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/environments/EnvironmentGrants") {}

export const layer = Layer.effect(
  EnvironmentGrants,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;

    /** One grant to a transaction, so none of them locks several machines. */
    const expire = Effect.fnUntraced(function* (found: {
      readonly id: string;
      readonly orgId: string;
      readonly environmentId: string;
    }) {
      const queued = yield* db.transaction("expire-grant", async (tx) => {
        const machine = and(
          eq(environmentLinks.orgId, found.orgId),
          eq(environmentLinks.environmentId, found.environmentId),
        );
        await tx
          .select({ id: environmentLinks.id })
          .from(environmentLinks)
          .where(and(machine, isNull(environmentLinks.revokedAt)))
          .orderBy(asc(environmentLinks.id))
          .for("share");
        // Unless it was revoked or replaced meanwhile.
        const [expired] = await tx
          .update(environmentGrants)
          .set({ revokedAt: sql`now()` })
          .where(and(eq(environmentGrants.id, found.id), isOverdueGrant))
          .returning();
        if (!expired) return [];
        await recordAudit(tx, {
          action: "environment_grant.expired",
          orgId: expired.orgId,
          targetType: "environment",
          targetId: expired.environmentId,
          metadata: {
            grantId: expired.id,
            subjectType: expired.subjectType,
            subjectId: expired.subjectId,
            accessLevel: expired.accessLevel,
            expiresAt: expired.expiresAt!.toISOString(),
          },
        });
        return EnvironmentSessions.queueRevocations(tx, {
          hosts: await EnvironmentSessions.selectHosts(tx, machine),
          ...actorOf(expired),
          reason: "environment_grant.expired",
        });
      });
      yield* sessions.deliver({ queued, endedByUserId: null, headers: null });
    });

    return EnvironmentGrants.of({
      listAccessibleEnvironments: Effect.fn("EnvironmentGrants.listAccessibleEnvironments")(
        (userId, orgId) =>
          db.run("list-accessible-environments", async (tx) => {
            const grants = await selectHeldGrants(tx, userId, eq(environmentGrants.orgId, orgId));
            const own = and(
              eq(environmentLinks.ownerUserId, userId),
              eq(environmentLinks.orgId, orgId),
            )!;
            return findAccess(tx, userId, grants, own);
          }),
      ),
      authorizeEnvironmentAccess: Effect.fn("EnvironmentGrants.authorizeEnvironmentAccess")(
        (userId, environmentId) =>
          db.run("authorize-environment-access", (tx) =>
            findEnvironmentAccess(tx, userId, environmentId),
          ),
      ),
      sweepExpiredGrants: db
        .run("find-expired-grants", (tx) =>
          tx
            .select({
              id: environmentGrants.id,
              orgId: environmentGrants.orgId,
              environmentId: environmentGrants.environmentId,
            })
            .from(environmentGrants)
            .where(isOverdueGrant)
            .orderBy(asc(environmentGrants.expiresAt), asc(environmentGrants.id)),
        )
        .pipe(
          Effect.flatMap(Effect.forEach(expire, { discard: true })),
          Effect.withSpan("EnvironmentGrants.sweepExpiredGrants"),
        ),
    });
  }),
);
