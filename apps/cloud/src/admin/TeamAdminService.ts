import type {
  CabriCodeAdminTeam,
  CabriCodeAdminTeamCreateInput,
  CabriCodeAdminTeamMember,
  CabriCodeAdminTeamMemberAddInput,
  CabriCodeAdminTeamUpdateInput,
  CabriCodeTeamRole,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeConflictError,
  CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, count, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { recordAudit } from "../auth/audit.ts";
import { lockMembers } from "../auth/memberships.ts";
import { highestOrgRole, isActiveUser, toSlug } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import { isActiveGrant } from "../environments/EnvironmentGrants.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import * as Handoffs from "../multiplayer/Handoffs.ts";
import { member, user } from "../persistence/auth-schema.ts";
import {
  environmentGrants,
  environmentLinks,
  orgBudgets,
  orgSkills,
  teamMembers,
  teams,
  threadHandoffs,
} from "../persistence/schema.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  isRefusal,
  lockActiveOrg,
  lockCaller,
  lockTeam,
  makeRequireOrg,
  makeTransaction,
  managesOrg,
  notFound,
} from "./guards.ts";

type ReadError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type ChangeError = ReadError | CabriCodeConflictError;

interface TeamTarget {
  readonly orgId: CabriCodeOrgId;
  readonly teamId: string;
}
interface TeamMemberTarget extends TeamTarget {
  readonly userId: string;
}

/**
 * Groups of an org's members that environments can be shared with. Whoever manages the org manages
 * its teams, and nothing changes in them while it is suspended.
 */
export class TeamAdminService extends Context.Service<
  TeamAdminService,
  {
    readonly list: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminTeam>, ReadError>;
    readonly create: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeAdminTeamCreateInput,
    ) => Effect.Effect<CabriCodeAdminTeam, ChangeError | CabriCodeValidationError>;
    readonly update: (
      caller: AdminCaller,
      target: TeamTarget,
      input: CabriCodeAdminTeamUpdateInput,
    ) => Effect.Effect<CabriCodeAdminTeam, ChangeError | CabriCodeValidationError>;
    /** Drops its skills and its budget, revokes the grants to it, and ends the sessions machines gave out for them. */
    readonly delete: (caller: AdminCaller, target: TeamTarget) => Effect.Effect<void, ChangeError>;
    readonly listMembers: (
      caller: AdminCaller,
      target: TeamTarget,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminTeamMember>, ReadError>;
    /** Nobody adds themselves to a team that opens someone else's machine. */
    readonly addMember: (
      caller: AdminCaller,
      target: TeamTarget,
      input: CabriCodeAdminTeamMemberAddInput,
    ) => Effect.Effect<CabriCodeAdminTeamMember, ChangeError>;
    readonly setMemberRole: (
      caller: AdminCaller,
      target: TeamMemberTarget,
      role: CabriCodeTeamRole,
    ) => Effect.Effect<void, ChangeError>;
    /** Ends their sessions on the machines that were granted to the team. */
    readonly removeMember: (
      caller: AdminCaller,
      target: TeamMemberTarget,
    ) => Effect.Effect<void, ChangeError>;
  }
>()("@cabricode/cloud/admin/TeamAdminService") {}

const selectTeams = async (
  tx: CloudDb.CloudDatabase,
  match: SQL,
): Promise<ReadonlyArray<CabriCodeAdminTeam>> => {
  const rows = await tx
    .select({ team: teams, memberCount: count(teamMembers.userId) })
    .from(teams)
    .leftJoin(teamMembers, eq(teamMembers.teamId, teams.id))
    .where(match)
    .groupBy(teams.id)
    .orderBy(asc(teams.name), asc(teams.id));
  return rows.map(({ team, memberCount }) => ({
    id: team.id,
    orgId: team.orgId as CabriCodeOrgId,
    name: team.name,
    slug: team.slug,
    description: team.description,
    memberCount,
    createdAt: team.createdAt.toISOString(),
    updatedAt: team.updatedAt.toISOString(),
  }));
};

const selectTeamMembers = async (
  tx: CloudDb.CloudDatabase,
  team: TeamRow,
  match?: SQL,
): Promise<ReadonlyArray<CabriCodeAdminTeamMember>> => {
  const rows = await tx
    .select({
      userId: user.id,
      email: user.email,
      name: user.name,
      banned: sql<boolean>`${isActiveUser} is not true`,
      orgRole: member.role,
      role: teamMembers.role,
      createdAt: teamMembers.createdAt,
    })
    .from(teamMembers)
    .innerJoin(user, eq(user.id, teamMembers.userId))
    .innerJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, team.orgId)))
    .where(and(eq(teamMembers.teamId, team.id), match))
    .orderBy(asc(teamMembers.createdAt), asc(user.id));
  return rows.map(({ createdAt, orgRole, ...row }) => ({
    ...row,
    orgRole: highestOrgRole(orgRole) ?? "viewer",
    addedAt: createdAt.toISOString(),
  }));
};

type TeamRow = Pick<typeof teams.$inferSelect, "id" | "orgId">;

/** Also those whose time is up, until the sweep has ended their sessions. */
const unrevokedGrantsTo = (team: TeamRow) =>
  and(
    eq(environmentGrants.orgId, team.orgId),
    eq(environmentGrants.subjectType, "team"),
    eq(environmentGrants.subjectId, team.id),
    isNull(environmentGrants.revokedAt),
  )!;

const isMember = (teamId: string, userId: string) =>
  and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId))!;

const opensAnothersMachine = async (tx: CloudDb.CloudDatabase, team: TeamRow, userId: string) => {
  const found = await tx
    .select({ id: environmentGrants.id })
    .from(environmentGrants)
    .innerJoin(
      environmentLinks,
      and(
        eq(environmentLinks.orgId, environmentGrants.orgId),
        eq(environmentLinks.environmentId, environmentGrants.environmentId),
        isNull(environmentLinks.revokedAt),
        ne(environmentLinks.ownerUserId, userId),
      ),
    )
    .where(and(unrevokedGrantsTo(team), isActiveGrant))
    .limit(1);
  return found.length > 0;
};

/**
 * All of the org's members, which is also the lock on its teams and on who is in them: whoever
 * leaves the org takes it as well.
 */
const lockOrgMembers = async (tx: CloudDb.CloudDatabase, orgId: string) =>
  (await lockActiveOrg(tx, orgId)) ?? (await lockMembers(tx, [orgId]));

/** The team after the members and before the caller, for the lock order in TRD.md. */
const lockTeamForChange = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  target: TeamTarget,
) => {
  const members = await lockOrgMembers(tx, target.orgId);
  if (isRefusal(members)) return members;
  const team = await lockTeam(tx, target, "update");
  const current = await lockCaller(tx, caller, managesOrg(target.orgId));
  if (isForbidden(current)) return current;
  return team ? { members, team } : notFound("Team");
};

/** Refuses a slug that another team of the org has. Lock the org's members first. */
const refuseTakenSlug = async (tx: CloudDb.CloudDatabase, orgId: string, slug: string) => {
  const holders = await tx
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.orgId, orgId), eq(teams.slug, slug)));
  return holders.length > 0
    ? conflict(`Another team has the slug "${slug}". Choose a different one.`)
    : undefined;
};

const parseSlug = (text: string) => {
  const slug = toSlug(text);
  return slug === ""
    ? Effect.fail(invalid("Enter a slug with at least one letter from a to z, or a digit."))
    : Effect.succeed(slug);
};

const by = ({ principal, headers }: AdminCaller) => ({ endedByUserId: principal.userId, headers });

export const layer = Layer.effect(
  TeamAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: "created" | "updated" | "deleted" | `member_${"added" | "role_changed" | "removed"}`,
      team: TeamRow,
      metadata: Readonly<Record<string, unknown>>,
    ) =>
      recordAudit(tx, {
        action: `team.${action}`,
        orgId: team.orgId,
        actorUserId: caller.principal.userId,
        targetType: "team",
        targetId: team.id,
        metadata,
        headers: caller.headers,
      });

    return TeamAdminService.of({
      list: Effect.fn("TeamAdminService.list")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        return yield* db.run("admin-list-teams", (tx) => selectTeams(tx, eq(teams.orgId, orgId)));
      }),

      create: Effect.fn("TeamAdminService.create")(function* (caller, orgId, input) {
        yield* requireOrg(caller, orgId);
        const { name, description = null } = input;
        const slug = yield* parseSlug(input.slug ?? name);
        return yield* transaction("admin-create-team", async (tx) => {
          const members = await lockOrgMembers(tx, orgId);
          if (isRefusal(members)) return members;
          const current = await lockCaller(tx, caller, managesOrg(orgId));
          if (isForbidden(current)) return current;
          const taken = await refuseTakenSlug(tx, orgId, slug);
          if (taken) return taken;
          const [row] = await tx
            .insert(teams)
            .values({ orgId, name, slug, description })
            .returning();
          const created = row!;
          await audit(tx, caller, "created", created, { name, slug });
          return (await selectTeams(tx, eq(teams.id, created.id)))[0]!;
        });
      }),

      update: Effect.fn("TeamAdminService.update")(function* (caller, target, input) {
        yield* requireOrg(caller, target.orgId);
        const slug = input.slug === undefined ? undefined : yield* parseSlug(input.slug);
        return yield* transaction("admin-update-team", async (tx) => {
          const locked = await lockTeamForChange(tx, caller, target);
          if (isRefusal(locked)) return locked;
          const { team } = locked;
          const changed = Object.fromEntries(
            Object.entries({ ...input, slug }).filter(
              ([name, value]) => value !== undefined && value !== Reflect.get(team, name),
            ),
          );
          if (Object.keys(changed).length > 0) {
            const taken =
              slug !== undefined && slug !== team.slug
                ? await refuseTakenSlug(tx, team.orgId, slug)
                : undefined;
            if (taken) return taken;
            await tx
              .update(teams)
              .set({ ...changed, updatedAt: sql`now()` })
              .where(eq(teams.id, team.id));
            await audit(
              tx,
              caller,
              "updated",
              team,
              Object.fromEntries(
                Object.entries(changed).map(([name, to]) => [
                  name,
                  { from: Reflect.get(team, name), to },
                ]),
              ),
            );
          }
          return (await selectTeams(tx, eq(teams.id, team.id)))[0]!;
        });
      }),

      delete: Effect.fn("TeamAdminService.delete")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        const queued = yield* transaction("admin-delete-team", async (tx) => {
          const locked = await lockTeamForChange(tx, caller, target);
          if (isRefusal(locked)) return locked;
          const { team } = locked;
          const removed = await tx
            .delete(teamMembers)
            .where(eq(teamMembers.teamId, team.id))
            .returning({ userId: teamMembers.userId });
          // They go with the team. In one order for everyone, or the cascade could deadlock.
          const deletedSkills = await tx
            .select({ id: orgSkills.id })
            .from(orgSkills)
            .where(eq(orgSkills.teamId, team.id))
            .orderBy(asc(orgSkills.id))
            .for("update");
          const granted = await tx
            .selectDistinct({ environmentId: environmentGrants.environmentId })
            .from(environmentGrants)
            .where(unrevokedGrantsTo(team));
          const revokedGrants = await EnvironmentLinks.revokeGrants(tx, unrevokedGrantsTo(team));
          await Handoffs.deleteOrdered(tx, eq(threadHandoffs.toTeamId, team.id));
          await tx.delete(teams).where(eq(teams.id, team.id));
          const removedBudgets = await tx
            .delete(orgBudgets)
            .where(
              and(
                eq(orgBudgets.orgId, team.orgId),
                eq(orgBudgets.scopeType, "team"),
                eq(orgBudgets.scopeId, team.id),
              ),
            )
            .returning({ id: orgBudgets.id });
          await audit(tx, caller, "deleted", team, {
            name: team.name,
            slug: team.slug,
            removedMembers: removed.length,
            revokedGrants,
            removedBudgets: removedBudgets.length,
            ...(deletedSkills.length > 0 && { deletedSkills: deletedSkills.length }),
          });
          return EnvironmentSessions.queueRevocations(tx, {
            hosts: await EnvironmentSessions.selectHosts(
              tx,
              and(
                eq(environmentLinks.orgId, team.orgId),
                inArray(
                  environmentLinks.environmentId,
                  granted.map(({ environmentId }) => environmentId),
                ),
              ),
            ),
            reason: "team.deleted",
          });
        });
        yield* sessions.deliver({ queued, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),

      listMembers: Effect.fn("TeamAdminService.listMembers")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        return yield* transaction("admin-list-team-members", async (tx) => {
          const team = await lockTeam(tx, target, "share");
          return team ? selectTeamMembers(tx, team) : notFound("Team");
        });
      }),
      addMember: Effect.fn("TeamAdminService.addMember")(function* (caller, target, input) {
        yield* requireOrg(caller, target.orgId);
        const { userId, role = "member" } = input;
        return yield* transaction("admin-add-team-member", async (tx) => {
          const locked = await lockTeamForChange(tx, caller, target);
          if (isRefusal(locked)) return locked;
          const { members, team } = locked;
          if (!members.some((row) => row.userId === userId)) return notFound("Member");
          const held = await tx
            .select({ userId: teamMembers.userId })
            .from(teamMembers)
            .where(isMember(team.id, userId));
          if (held.length > 0) return conflict("This person is already in the team.");
          if (
            userId === caller.principal.userId &&
            (await opensAnothersMachine(tx, team, userId))
          ) {
            return new CabriCodeForbiddenError({
              detail:
                "This team has access to someone else's machine, so you cannot add yourself. Ask another administrator.",
            });
          }
          await tx.insert(teamMembers).values({ teamId: team.id, userId, role });
          await audit(tx, caller, "member_added", team, { userId, role });
          return (await selectTeamMembers(tx, team, eq(user.id, userId)))[0]!;
        });
      }),
      setMemberRole: Effect.fn("TeamAdminService.setMemberRole")(function* (caller, target, role) {
        yield* requireOrg(caller, target.orgId);
        const { userId } = target;
        yield* transaction("admin-set-team-member-role", async (tx) => {
          const locked = await lockTeamForChange(tx, caller, target);
          if (isRefusal(locked)) return locked;
          const { team } = locked;
          const [held] = await tx
            .select({ role: teamMembers.role })
            .from(teamMembers)
            .where(isMember(team.id, userId));
          if (!held) return notFound("Team member");
          if (held.role === role) return undefined;
          await tx.update(teamMembers).set({ role }).where(isMember(team.id, userId));
          await audit(tx, caller, "member_role_changed", team, {
            userId,
            from: held.role,
            to: role,
          });
          return undefined;
        });
      }),
      removeMember: Effect.fn("TeamAdminService.removeMember")(function* (caller, target) {
        yield* requireOrg(caller, target.orgId);
        const { userId } = target;
        const queued = yield* transaction("admin-remove-team-member", async (tx) => {
          const locked = await lockTeamForChange(tx, caller, target);
          if (isRefusal(locked)) return locked;
          const { team } = locked;
          const removed = await tx
            .delete(teamMembers)
            .where(isMember(team.id, userId))
            .returning({ role: teamMembers.role });
          if (removed.length === 0) return notFound("Team member");
          await audit(tx, caller, "member_removed", team, { userId, role: removed[0]!.role });
          return EnvironmentSessions.queueRevocations(tx, {
            hosts: await EnvironmentSessions.selectHosts(
              tx,
              and(
                eq(environmentLinks.orgId, team.orgId),
                // Its owner is never a grantee.
                ne(environmentLinks.ownerUserId, userId),
                inArray(
                  environmentLinks.environmentId,
                  tx
                    .select({ environmentId: environmentGrants.environmentId })
                    .from(environmentGrants)
                    .where(unrevokedGrantsTo(team)),
                ),
              ),
            ),
            actorUserId: userId,
            reason: "team.member_removed",
          });
        });
        yield* sessions.deliver({ queued, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),
    });
  }),
);
