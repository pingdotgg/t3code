// oxlint-disable effecttsgo/node-builtin-import -- makes ids inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type {
  CabriCodeAdminBanInput,
  CabriCodeAdminEnvironment,
  CabriCodeAdminEnvironmentQuery,
  CabriCodeAdminInvitation,
  CabriCodeAdminInvitationCreated,
  CabriCodeAdminInvitationCreateInput,
  CabriCodeAdminMember,
  CabriCodeAdminOrg,
  CabriCodeAdminOrgCreateInput,
  CabriCodeAdminOverview,
  CabriCodeAdminUserPage,
  CabriCodeAdminUserQuery,
  CabriCodeAuditLog,
  CabriCodeAuditLogPage,
  CabriCodeAuditLogQuery,
  CabriCodeEnvironmentGrant,
  CabriCodeEnvironmentGrantCreateInput,
  CabriCodeInstanceRole,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeOrgRole,
  type CabriCodeSharedThreadListPage,
  type CabriCodeSharedThreadListQuery,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import {
  and,
  asc,
  count,
  countDistinct,
  desc,
  eq,
  gt,
  ilike,
  inArray,
  isNull,
  ne,
  or,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { type AuditHeaders, invitationRef, recordAudit } from "../auth/audit.ts";
import {
  createOrganization,
  highestOrgRole,
  holdsRole,
  isActiveUser,
  parseRoles,
} from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import {
  apikey,
  deviceCode,
  invitation,
  member,
  oauthAccessToken,
  oauthRefreshToken,
  organization,
  session,
  user,
} from "../persistence/auth-schema.ts";
import {
  decodeCursor,
  encodeCursor,
  InstantCursor,
  InstantText,
  likePattern,
} from "../persistence/paging.ts";
import {
  auditLogs,
  environmentGrants,
  environmentLinks,
  sharedThreadSnapshots,
  tunnelAllocations,
} from "../persistence/schema.ts";
import * as SharedThreads from "../sharing/SharedThreads.ts";
import * as TunnelRegistry from "../tunnel/TunnelRegistry.ts";
import {
  type AdminPrincipal,
  instanceRoleOf,
  isSuperadmin,
  loadAdminPrincipal,
  managedOrgIds,
} from "./AdminAuth.ts";

const DEFAULT_PAGE_SIZE = 50;
const OVERVIEW_AUDIT_LOGS = 10;
const INVITATION_DAYS = 7;

/** Who asks, and the request it goes into the audit log with. */
export interface AdminCaller {
  readonly principal: AdminPrincipal;
  readonly headers: AuditHeaders;
}
export interface GrantTarget {
  readonly orgId: CabriCodeOrgId;
  readonly environmentId: CabriCodeAdminEnvironment["environmentId"];
}

type AdminError = CabriCodeForbiddenError | CabriCodeNotFoundError | CloudDb.CloudDbError;
type GuardedError = AdminError | CabriCodeConflictError;
type PagedError = AdminError | CabriCodeValidationError;

/**
 * What the dashboard may do, and to whom. A superadmin reaches everything. An org's owners and
 * admins reach that org; any other org is not found.
 */
export class AdminService extends Context.Service<
  AdminService,
  {
    readonly overview: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId | undefined,
    ) => Effect.Effect<CabriCodeAdminOverview, AdminError>;

    readonly listOrgs: (
      caller: AdminCaller,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminOrg>, CloudDb.CloudDbError>;
    readonly createOrg: (
      caller: AdminCaller,
      input: CabriCodeAdminOrgCreateInput,
    ) => Effect.Effect<CabriCodeAdminOrg, AdminError>;
    readonly listMembers: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminMember>, AdminError>;
    readonly setMemberRole: (
      caller: AdminCaller,
      input: {
        readonly orgId: CabriCodeOrgId;
        readonly memberId: string;
        readonly role: CabriCodeOrgRole;
      },
    ) => Effect.Effect<void, GuardedError>;
    readonly removeMember: (
      caller: AdminCaller,
      input: { readonly orgId: CabriCodeOrgId; readonly memberId: string },
    ) => Effect.Effect<void, GuardedError>;
    readonly listInvitations: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminInvitation>, AdminError>;
    /** Replaces a pending invitation of the same address. */
    readonly invite: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeAdminInvitationCreateInput,
    ) => Effect.Effect<CabriCodeAdminInvitationCreated, GuardedError | CabriCodeValidationError>;
    readonly cancelInvitation: (
      caller: AdminCaller,
      input: { readonly orgId: CabriCodeOrgId; readonly invitationId: string },
    ) => Effect.Effect<void, AdminError>;

    // Superadmin only.
    readonly listUsers: (
      caller: AdminCaller,
      query: CabriCodeAdminUserQuery,
    ) => Effect.Effect<CabriCodeAdminUserPage, PagedError>;
    readonly setUserRole: (
      caller: AdminCaller,
      userId: string,
      role: CabriCodeInstanceRole,
    ) => Effect.Effect<void, GuardedError>;
    readonly banUser: (
      caller: AdminCaller,
      userId: string,
      input: CabriCodeAdminBanInput,
    ) => Effect.Effect<void, GuardedError>;
    readonly unbanUser: (caller: AdminCaller, userId: string) => Effect.Effect<void, AdminError>;
    /** Ends everything the user is signed in with: sessions, CLI tokens and API keys. */
    readonly revokeSessions: (
      caller: AdminCaller,
      userId: string,
    ) => Effect.Effect<void, AdminError>;

    readonly listEnvironments: (
      caller: AdminCaller,
      query: CabriCodeAdminEnvironmentQuery,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAdminEnvironment>, AdminError>;
    readonly unlinkEnvironment: (
      caller: AdminCaller,
      environmentId: string,
    ) => Effect.Effect<void, AdminError>;

    // Also for whoever owns the machine, without managing its org.
    readonly listGrants: (
      caller: AdminCaller,
      target: GrantTarget,
    ) => Effect.Effect<ReadonlyArray<CabriCodeEnvironmentGrant>, AdminError>;
    readonly revokeGrant: (
      caller: AdminCaller,
      target: GrantTarget & { readonly grantId: string },
    ) => Effect.Effect<void, AdminError>;
    /** Only an org owner opens an owner's machine, and nobody opens another's to themselves. */
    readonly createGrant: (
      caller: AdminCaller,
      target: GrantTarget,
      input: CabriCodeEnvironmentGrantCreateInput,
    ) => Effect.Effect<CabriCodeEnvironmentGrant, GuardedError>;

    readonly listAuditLogs: (
      caller: AdminCaller,
      query: CabriCodeAuditLogQuery,
    ) => Effect.Effect<CabriCodeAuditLogPage, PagedError>;

    // Never their content.
    readonly listSharedThreads: (
      caller: AdminCaller,
      query: CabriCodeSharedThreadListQuery & { readonly orgId?: CabriCodeOrgId | undefined },
    ) => Effect.Effect<CabriCodeSharedThreadListPage, PagedError>;
    readonly revokeSharedThread: (
      caller: AdminCaller,
      snapshotId: string,
    ) => Effect.Effect<void, AdminError>;
  }
>()("@cabricode/cloud/admin/AdminService") {}

// Refusals

const Refusal = Schema.Union([
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeConflictError,
]);
type Refusal = typeof Refusal.Type;
const isRefusal = Schema.is(Refusal);
const isForbidden = Schema.is(CabriCodeForbiddenError);

const notFound = (what: string) => new CabriCodeNotFoundError({ detail: `${what} not found.` });
const superadminsOnly = () =>
  new CabriCodeForbiddenError({ detail: "Only a superadmin can do this." });
const requireSuperadmin = ({ principal }: AdminCaller) =>
  isSuperadmin(principal) ? Effect.void : Effect.fail(superadminsOnly());
const ownersOnly = () =>
  new CabriCodeForbiddenError({ detail: "Only an owner can manage the organization's owners." });

// Rows

const UserCursor = Schema.fromJsonString(
  Schema.Struct({ v: Schema.Literal(1), at: InstantText, id: Schema.NonEmptyString }),
);
const encodeUserCursor = encodeCursor(UserCursor);
const encodeAuditCursor = encodeCursor(InstantCursor);

/** Null means everywhere, which only a superadmin gets; an empty list matches nothing. */
type Scope = ReadonlyArray<string> | null;
const within = (column: SQLWrapper, scope: Scope) =>
  scope === null ? undefined : inArray(column, [...scope]);

const instant = (date: Date) => date.toISOString();
const countMap = (rows: ReadonlyArray<{ readonly key: string; readonly total: number }>) => {
  const totals = new Map(rows.map(({ key, total }) => [key, total]));
  return (key: string) => totals.get(key) ?? 0;
};

const selectOrgs = async (
  db: CloudDb.CloudDatabase,
  scope: Scope,
): Promise<ReadonlyArray<CabriCodeAdminOrg>> => {
  const orgs = await db
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      createdAt: organization.createdAt,
      suspendedAt: organization.suspendedAt,
      suspendedReason: organization.suspendedReason,
    })
    .from(organization)
    .where(within(organization.id, scope))
    .orderBy(asc(organization.name), asc(organization.id));
  const members = countMap(
    await db
      .select({ key: member.organizationId, total: count() })
      .from(member)
      .where(within(member.organizationId, scope))
      .groupBy(member.organizationId),
  );
  const environments = countMap(
    await db
      .select({
        key: environmentLinks.orgId,
        total: countDistinct(environmentLinks.environmentId),
      })
      .from(environmentLinks)
      .where(and(isNull(environmentLinks.revokedAt), within(environmentLinks.orgId, scope)))
      .groupBy(environmentLinks.orgId),
  );
  return orgs.map((org) => ({
    id: org.id as CabriCodeOrgId,
    name: org.name,
    slug: org.slug,
    createdAt: instant(org.createdAt),
    memberCount: members(org.id),
    environmentCount: environments(org.id),
    suspendedAt: org.suspendedAt && instant(org.suspendedAt),
    suspendedReason: org.suspendedReason,
  }));
};

const selectInvitations = async (
  db: CloudDb.CloudDatabase,
  match: SQL,
): Promise<ReadonlyArray<CabriCodeAdminInvitation>> => {
  const rows = await db
    .select({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      inviterEmail: user.email,
      createdAt: invitation.createdAt,
      expiresAt: invitation.expiresAt,
    })
    .from(invitation)
    .innerJoin(user, eq(user.id, invitation.inviterId))
    .where(and(match, eq(invitation.status, "pending")))
    .orderBy(desc(invitation.createdAt), asc(invitation.id));
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    role: highestOrgRole(row.role ?? "member") ?? "viewer",
    inviterEmail: row.inviterEmail,
    createdAt: instant(row.createdAt),
    expiresAt: instant(row.expiresAt),
  }));
};

const selectAuditLogs = async (
  db: CloudDb.CloudDatabase,
  match: SQL | undefined,
  limit: number,
): Promise<ReadonlyArray<CabriCodeAuditLog>> => {
  const rows = await db
    .select({
      id: auditLogs.id,
      orgId: auditLogs.orgId,
      actorUserId: auditLogs.actorUserId,
      actorEmail: user.email,
      action: auditLogs.action,
      targetType: auditLogs.targetType,
      targetId: auditLogs.targetId,
      ipAddress: auditLogs.ipAddress,
      userAgent: auditLogs.userAgent,
      metadata: auditLogs.metadata,
      createdAt: auditLogs.createdAt,
    })
    .from(auditLogs)
    .leftJoin(user, eq(user.id, auditLogs.actorUserId))
    .where(match)
    .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
    .limit(limit);
  return rows.map((row) => ({
    id: row.id,
    orgId: row.orgId as CabriCodeOrgId | null,
    actorUserId: row.actorUserId,
    actorEmail: row.actorEmail,
    action: row.action,
    targetType: row.targetType,
    targetId: row.targetId,
    ipAddress: row.ipAddress,
    userAgent: row.userAgent,
    // Came out of a `jsonb` column.
    metadata: row.metadata as CabriCodeAuditLog["metadata"],
    createdAt: instant(row.createdAt),
  }));
};

const toGrant = (row: typeof environmentGrants.$inferSelect) =>
  ({
    id: row.id,
    environmentId: row.environmentId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    accessLevel: row.accessLevel,
    grantedByUserId: row.grantedByUserId,
    createdAt: instant(row.createdAt),
    // Rows are only written from the contract's own input, which pairs the subject's two fields.
  }) as CabriCodeEnvironmentGrant;

/** One at a time, so two superadmins cannot demote or ban each other and leave nobody. */
const lockSuperadmins = (tx: CloudDb.CloudDatabase) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('superadmins', 4))`);

const isLastSuperadmin = async (tx: CloudDb.CloudDatabase, userId: string) => {
  const [others] = await tx
    .select({ total: count() })
    .from(user)
    .where(and(holdsRole(user.role, "superadmin"), ne(user.id, userId), isActiveUser));
  return others!.total === 0;
};

const findUser = async (tx: CloudDb.CloudDatabase, userId: string) => {
  const [found] = await tx
    .select({ id: user.id, role: user.role })
    .from(user)
    .where(eq(user.id, userId));
  return found;
};

/**
 * Ends the sessions, and with them the JWTs and relay tokens that name them, and what outlives a
 * session: the CLI's tokens, device codes approved but not used yet, and API keys.
 */
const deleteCredentials = async (tx: CloudDb.CloudDatabase, userId: string) => {
  const sessions = await tx
    .delete(session)
    .where(eq(session.userId, userId))
    .returning({ id: session.id });
  await tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId));
  const cliSignIns = await tx
    .delete(oauthRefreshToken)
    .where(eq(oauthRefreshToken.userId, userId))
    .returning({ id: oauthRefreshToken.id });
  await tx.delete(deviceCode).where(eq(deviceCode.userId, userId));
  const apiKeys = await tx
    .delete(apikey)
    .where(eq(apikey.referenceId, userId))
    .returning({ id: apikey.id });
  return {
    revokedSessions: sessions.length,
    revokedCliTokens: cliSignIns.length,
    revokedApiKeys: apiKeys.length,
  };
};

/** In one order for everyone, so two that cancel several invitations cannot wait for each other. */
const lockPendingInvitations = (tx: CloudDb.CloudDatabase, match: SQL | undefined) =>
  tx
    .select({ id: invitation.id, role: invitation.role })
    .from(invitation)
    .where(and(match, eq(invitation.status, "pending")))
    .orderBy(asc(invitation.id))
    .for("update");

const cancelInvitations = async (
  tx: CloudDb.CloudDatabase,
  locked: ReadonlyArray<{ readonly id: string }>,
) => {
  const ids = locked.map(({ id }) => id);
  await tx.update(invitation).set({ status: "canceled" }).where(inArray(invitation.id, ids));
};

/** Invitations must not outlast the authority they were sent with. */
const cancelInvitationsFrom = async (tx: CloudDb.CloudDatabase, inviterId: string, match?: SQL) => {
  const pending = await lockPendingInvitations(tx, and(eq(invitation.inviterId, inviterId), match));
  await cancelInvitations(tx, pending);
  return pending.length > 0 ? { canceledInvitations: pending.length } : {};
};

export const layer = Layer.effect(
  AdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const tunnels = yield* TunnelRegistry.TunnelRegistry;
    const streams = yield* IssueStream.IssueStream;

    /** A transaction whose body may return a refusal, which it must do before it writes. */
    const transaction = <A>(operation: string, body: (tx: CloudDb.CloudDatabase) => Promise<A>) =>
      db
        .transaction(operation, body)
        .pipe(
          Effect.flatMap((outcome): Effect.Effect<Exclude<A, Refusal>, Extract<A, Refusal>> =>
            isRefusal(outcome)
              ? Effect.fail(outcome as Extract<A, Refusal>)
              : Effect.succeed(outcome as Exclude<A, Refusal>),
          ),
        );

    /** Refuses an org outside the caller's reach the way it refuses one that does not exist. */
    const requireOrg = Effect.fnUntraced(function* ({ principal }: AdminCaller, orgId: string) {
      if (!managesOrg(orgId)(principal)) return yield* notFound("Organization");
      const rows = yield* db.run("find-org", (tx) =>
        tx.select({ id: organization.id }).from(organization).where(eq(organization.id, orgId)),
      );
      if (rows.length === 0) return yield* notFound("Organization");
    });

    const resolveScope = Effect.fnUntraced(function* (
      caller: AdminCaller,
      orgId: string | undefined,
    ) {
      if (orgId !== undefined) {
        yield* requireOrg(caller, orgId);
        return [orgId];
      }
      return isSuperadmin(caller.principal) ? null : managedOrgIds(caller.principal);
    });

    /** An org's admins manage everyone in it but its owners. */
    const managesOwners = ({ principal }: AdminCaller, orgId: string) =>
      isSuperadmin(principal) ||
      principal.orgMemberships.some((held) => held.orgId === orgId && held.role === "owner");

    /**
     * The caller as they are now, who stays so until the transaction ends: they may have been
     * banned or demoted since the request came in. Take the operation's own locks first.
     */
    const lockCaller = async (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      may: (principal: AdminPrincipal) => boolean,
    ) => {
      const { userId } = caller.principal;
      await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("share");
      const principal = await loadAdminPrincipal(tx, userId);
      return principal !== null && may(principal)
        ? { ...caller, principal }
        : new CabriCodeForbiddenError({ detail: "Your own access just changed." });
    };
    const lockSuperadmin = (tx: CloudDb.CloudDatabase, caller: AdminCaller) =>
      lockCaller(tx, caller, isSuperadmin);
    /** Locks the caller's membership too, and those of `others`, in one order for everyone. */
    const lockManager = async (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      orgId: string,
      others: ReadonlyArray<string> = [],
    ) => {
      await tx
        .select({ id: member.id })
        .from(member)
        .where(
          and(
            eq(member.organizationId, orgId),
            inArray(member.userId, [caller.principal.userId, ...others]),
          ),
        )
        .orderBy(asc(member.id))
        .for("share");
      return lockCaller(tx, caller, managesOrg(orgId));
    };

    /** The member to change to `nextRole`, or to remove when it is null, unless that is refused. */
    const lockMember = async (
      tx: CloudDb.CloudDatabase,
      requester: AdminCaller,
      input: { readonly orgId: string; readonly memberId: string },
      nextRole: CabriCodeOrgRole | null,
    ) => {
      // All of them, so two owners cannot demote each other at once.
      const members = await tx
        .select({
          id: member.id,
          userId: member.userId,
          role: member.role,
          active: sql<boolean>`${isActiveUser}`,
        })
        .from(member)
        .innerJoin(user, eq(user.id, member.userId))
        .where(eq(member.organizationId, input.orgId))
        .orderBy(asc(member.id))
        .for("update", { of: member });
      const caller = await lockCaller(tx, requester, managesOrg(input.orgId));
      if (isForbidden(caller)) return caller;
      const target = members.find(({ id }) => id === input.memberId);
      if (!target) return notFound("Member");
      const isOwner = (row: { readonly role: string }) => highestOrgRole(row.role) === "owner";
      if ((isOwner(target) || nextRole === "owner") && !managesOwners(caller, input.orgId)) {
        return ownersOnly();
      }
      // A banned owner cannot run the org, so they do not count as the one who stays.
      const othersOwn = members.some((row) => row !== target && isOwner(row) && row.active);
      if (isOwner(target) && nextRole !== "owner" && !othersOwn) {
        return new CabriCodeConflictError({ detail: "An organization needs at least one owner." });
      }
      return target;
    };

    /** The machines linked under the id, which may be several with different keys and owners. */
    const selectMachines = (tx: CloudDb.CloudDatabase, { orgId, environmentId }: GrantTarget) =>
      tx
        .select(EnvironmentSessions.sessionHostColumns)
        .from(environmentLinks)
        .where(
          and(
            eq(environmentLinks.orgId, orgId),
            eq(environmentLinks.environmentId, environmentId),
            isNull(environmentLinks.revokedAt),
          ),
        )
        .orderBy(asc(environmentLinks.id));

    /** Refuses whoever neither manages the org nor owns the machine as one of its members. */
    const requireGrants = Effect.fnUntraced(function* (caller: AdminCaller, target: GrantTarget) {
      const { principal } = caller;
      if (principal.orgMemberships.some(({ orgId }) => orgId === target.orgId)) {
        const linked = yield* db.run("find-linked-owners", (tx) => selectMachines(tx, target));
        if (
          linked.length > 0 &&
          linked.every(({ ownerUserId }) => ownerUserId === principal.userId)
        ) {
          return;
        }
      }
      if (!isSuperadmin(principal) && managedOrgIds(principal).length === 0) {
        return yield* new CabriCodeForbiddenError({ detail: "Only administrators can use this." });
      }
      yield* requireOrg(caller, target.orgId);
    });

    return AdminService.of({
      overview: Effect.fn("AdminService.overview")(function* (caller, orgId) {
        const scope = yield* resolveScope(caller, orgId);
        return yield* db.run("admin-overview", async (tx) => {
          const [orgs] = await tx
            .select({ total: count() })
            .from(organization)
            .where(within(organization.id, scope));
          const [users] =
            scope === null
              ? await tx.select({ total: count() }).from(user)
              : await tx
                  .select({ total: countDistinct(member.userId) })
                  .from(member)
                  .where(within(member.organizationId, scope));
          const linked = await tx
            .select({
              environmentId: environmentLinks.environmentId,
              endpointKey: environmentLinks.endpointKey,
            })
            .from(environmentLinks)
            .where(and(isNull(environmentLinks.revokedAt), within(environmentLinks.orgId, scope)));
          const [activeGrants] = await tx
            .select({ total: count() })
            .from(environmentGrants)
            .where(
              and(isNull(environmentGrants.revokedAt), within(environmentGrants.orgId, scope)),
            );
          // "Recent" is the last 24 hours.
          const [recent] = await tx
            .select({ total: count() })
            .from(auditLogs)
            .where(
              and(
                gt(auditLogs.createdAt, sql`now() - interval '24 hours'`),
                within(auditLogs.orgId, scope),
              ),
            );
          return {
            scope: scope === null ? ("instance" as const) : ("org" as const),
            counts: {
              orgs: orgs!.total,
              users: users!.total,
              environments: new Set(linked.map(({ environmentId }) => environmentId)).size,
              onlineTunnels: linked.filter(({ endpointKey }) => tunnels.get(endpointKey)).length,
              activeGrants: activeGrants!.total,
              recentAuditEvents: recent!.total,
            },
            recentAuditLogs: await selectAuditLogs(
              tx,
              within(auditLogs.orgId, scope),
              OVERVIEW_AUDIT_LOGS,
            ),
          };
        });
      }),

      listOrgs: Effect.fn("AdminService.listOrgs")(({ principal }) =>
        db.run("admin-list-orgs", (tx) =>
          selectOrgs(tx, isSuperadmin(principal) ? null : managedOrgIds(principal)),
        ),
      ),
      createOrg: Effect.fn("AdminService.createOrg")(function* (caller, { name }) {
        yield* requireSuperadmin(caller);
        const { userId } = caller.principal;
        return yield* transaction("admin-create-org", async (tx) => {
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const { id } = await createOrganization(tx, { name, ownerUserId: userId });
          await recordAudit(tx, {
            action: "organization.created",
            orgId: id,
            actorUserId: userId,
            targetType: "organization",
            targetId: id,
            headers: caller.headers,
          });
          const [created] = await selectOrgs(tx, [id]);
          return created!;
        });
      }),

      listMembers: Effect.fn("AdminService.listMembers")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        const rows = yield* db.run("admin-list-members", (tx) =>
          tx
            .select({
              id: member.id,
              userId: user.id,
              email: user.email,
              name: user.name,
              banned: sql<boolean>`${isActiveUser} is not true`,
              role: member.role,
              createdAt: member.createdAt,
            })
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(eq(member.organizationId, orgId))
            .orderBy(asc(member.createdAt), asc(member.id)),
        );
        return rows.map((row) => ({
          id: row.id,
          userId: row.userId,
          email: row.email,
          name: row.name,
          banned: row.banned,
          role: highestOrgRole(row.role) ?? "viewer",
          joinedAt: instant(row.createdAt),
        }));
      }),
      setMemberRole: Effect.fn("AdminService.setMemberRole")(function* (caller, input) {
        const { orgId, role } = input;
        yield* requireOrg(caller, orgId);
        const { userId } = yield* transaction("admin-set-member-role", async (tx) => {
          const target = await lockMember(tx, caller, input, role);
          if (isRefusal(target)) return target;
          await tx.update(member).set({ role }).where(eq(member.id, target.id));
          const ended =
            role === "owner"
              ? {}
              : await cancelInvitationsFrom(
                  tx,
                  target.userId,
                  and(
                    eq(invitation.organizationId, orgId),
                    role === "admin" ? holdsRole(invitation.role, "owner") : undefined,
                  ),
                );
          await recordAudit(tx, {
            action: "member.role_changed",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: target.userId,
            metadata: { from: target.role, to: role, ...ended },
            headers: caller.headers,
          });
          return target;
        });
        // Grants to the role they had no longer hold for them.
        yield* sessions.endActorSessionsEverywhere({ actorUserId: userId, orgId, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),
      removeMember: Effect.fn("AdminService.removeMember")(function* (caller, input) {
        const { orgId } = input;
        yield* requireOrg(caller, orgId);
        const { userId } = yield* transaction("admin-remove-member", async (tx) => {
          const target = await lockMember(tx, caller, input, null);
          if (isRefusal(target)) return target;
          await tx.delete(member).where(eq(member.id, target.id));
          await tx
            .update(environmentGrants)
            .set({ revokedAt: sql`now()` })
            .where(
              and(
                eq(environmentGrants.orgId, orgId),
                eq(environmentGrants.subjectType, "user"),
                eq(environmentGrants.subjectId, target.userId),
                isNull(environmentGrants.revokedAt),
              ),
            );
          // Their machines stop working here, so the ids are free for someone else's.
          const machines = await tx
            .selectDistinct({ environmentId: environmentLinks.environmentId })
            .from(environmentLinks)
            .where(
              and(
                eq(environmentLinks.orgId, orgId),
                eq(environmentLinks.ownerUserId, target.userId),
                isNull(environmentLinks.revokedAt),
              ),
            );
          for (const { environmentId } of machines) {
            await EnvironmentLinks.revokeGrantsOn(tx, { orgId, environmentId });
          }
          const ended = await cancelInvitationsFrom(
            tx,
            target.userId,
            eq(invitation.organizationId, orgId),
          );
          await recordAudit(tx, {
            action: "member.removed",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: target.userId,
            metadata: ended,
            headers: caller.headers,
          });
          return target;
        });
        yield* Effect.all(
          [
            sessions.endActorSessionsEverywhere({ actorUserId: userId, orgId, ...by(caller) }),
            links.closeTunnelsOf({ ownerUserId: userId, orgId, ...by(caller) }),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }, EnvironmentSessions.finishAfterHangup),

      listInvitations: Effect.fn("AdminService.listInvitations")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        return yield* db.run("admin-list-invitations", (tx) =>
          selectInvitations(
            tx,
            and(
              eq(invitation.organizationId, orgId),
              gt(invitation.expiresAt, CloudDb.utcNow),
              // Whoever holds an invitation's id can sign up as its invitee.
              managesOwners(caller, orgId)
                ? undefined
                : sql`${holdsRole(invitation.role, "owner")} is not true`,
            )!,
          ),
        );
      }),
      invite: Effect.fn("AdminService.invite")(function* (caller, orgId, { email, role }) {
        yield* requireOrg(caller, orgId);
        if (role === "owner" && !managesOwners(caller, orgId)) return yield* ownersOnly();
        const address = email.toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
          return yield* new CabriCodeValidationError({ detail: "The email address is not valid." });
        }
        const { userId } = caller.principal;
        return yield* transaction("admin-invite", async (tx) => {
          const current = await lockManager(tx, caller, orgId);
          if (isForbidden(current)) return current;
          const mayManageOwners = managesOwners(current, orgId);
          if (role === "owner" && !mayManageOwners) return ownersOnly();
          const [existing] = await tx
            .select({ id: member.id })
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(and(eq(member.organizationId, orgId), sql`lower(${user.email}) = ${address}`))
            .limit(1);
          if (existing) {
            return new CabriCodeConflictError({ detail: "This person is already a member." });
          }
          const pending = await lockPendingInvitations(
            tx,
            and(eq(invitation.organizationId, orgId), sql`lower(${invitation.email}) = ${address}`),
          );
          if (!mayManageOwners && pending.some(isForOwner)) return ownersOnly();
          await cancelInvitations(tx, pending);
          const id = NodeCrypto.randomUUID();
          await tx.insert(invitation).values({
            id,
            organizationId: orgId,
            email: address,
            role,
            inviterId: userId,
            createdAt: CloudDb.utcNow,
            expiresAt: sql`${CloudDb.utcNow} + make_interval(days => ${INVITATION_DAYS}::int)`,
          });
          await recordAudit(tx, {
            action: "invitation.created",
            orgId,
            actorUserId: userId,
            targetType: "invitation",
            targetId: invitationRef(id),
            metadata: { email: address, role },
            headers: caller.headers,
          });
          const [created] = await selectInvitations(tx, eq(invitation.id, id));
          return {
            invitation: created!,
            invitePath: `/accept-invitation?id=${id}`,
          };
        });
      }),
      cancelInvitation: Effect.fn("AdminService.cancelInvitation")(function* (caller, input) {
        const { orgId, invitationId } = input;
        yield* requireOrg(caller, orgId);
        yield* transaction("admin-cancel-invitation", async (tx) => {
          const current = await lockManager(tx, caller, orgId);
          if (isForbidden(current)) return current;
          const [pending] = await lockPendingInvitations(
            tx,
            and(eq(invitation.id, invitationId), eq(invitation.organizationId, orgId)),
          );
          if (!pending) return notFound("Invitation");
          if (isForOwner(pending) && !managesOwners(current, orgId)) return ownersOnly();
          await cancelInvitations(tx, [pending]);
          await recordAudit(tx, {
            action: "invitation.canceled",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "invitation",
            targetId: invitationRef(invitationId),
            headers: caller.headers,
          });
          return undefined;
        });
      }),

      listUsers: Effect.fn("AdminService.listUsers")(function* (caller, query) {
        yield* requireSuperadmin(caller);
        const limit = query.limit ?? DEFAULT_PAGE_SIZE;
        const after =
          query.cursor === undefined ? undefined : yield* decodeCursor(UserCursor, query.cursor);
        const search = query.query?.trim();
        // The column keeps microseconds, which a cursor made from a JavaScript date loses.
        const createdAt = sql`date_trunc('milliseconds', ${user.createdAt})`;
        return yield* db.run("admin-list-users", async (tx) => {
          const rows = await tx
            .select({
              id: user.id,
              email: user.email,
              name: user.name,
              role: user.role,
              banned: sql<boolean>`${isActiveUser} is not true`,
              banReason: user.banReason,
              createdAt: user.createdAt,
            })
            .from(user)
            .where(
              and(
                search
                  ? or(
                      ilike(user.name, likePattern(search)),
                      ilike(user.email, likePattern(search)),
                    )
                  : undefined,
                after &&
                  sql`(${createdAt}, ${user.id}) < (${after.at}::timestamptz at time zone 'utc', ${after.id})`,
              ),
            )
            .orderBy(desc(createdAt), desc(user.id))
            .limit(limit + 1);
          const page = rows.slice(0, limit);
          const ids = page.map(({ id }) => id);
          const sessions = countMap(
            await tx
              .select({ key: session.userId, total: count() })
              .from(session)
              .where(and(inArray(session.userId, ids), gt(session.expiresAt, CloudDb.utcNow)))
              .groupBy(session.userId),
          );
          const orgs = countMap(
            await tx
              .select({ key: member.userId, total: countDistinct(member.organizationId) })
              .from(member)
              .where(inArray(member.userId, ids))
              .groupBy(member.userId),
          );
          const last = page.at(-1);
          return {
            items: page.map((row) => ({
              id: row.id,
              email: row.email,
              name: row.name,
              instanceRole: instanceRoleOf(row.role),
              banned: row.banned,
              banReason: row.banned ? row.banReason : null,
              createdAt: instant(row.createdAt),
              activeSessionCount: sessions(row.id),
              orgCount: orgs(row.id),
            })),
            nextCursor:
              rows.length > limit && last
                ? encodeUserCursor({ v: 1, at: instant(last.createdAt), id: last.id })
                : null,
          };
        });
      }),
      setUserRole: Effect.fn("AdminService.setUserRole")(function* (caller, userId, role) {
        yield* requireSuperadmin(caller);
        yield* transaction("admin-set-user-role", async (tx) => {
          await lockSuperadmins(tx);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const target = await findUser(tx, userId);
          if (!target) return notFound("User");
          if (role !== "superadmin") {
            if (userId === caller.principal.userId) {
              return new CabriCodeConflictError({ detail: "You cannot demote yourself." });
            }
            if (
              instanceRoleOf(target.role) === "superadmin" &&
              (await isLastSuperadmin(tx, userId))
            ) {
              return lastSuperadmin();
            }
          }
          await tx.update(user).set({ role }).where(eq(user.id, userId));
          const ended = role === "superadmin" ? {} : await cancelInvitationsFrom(tx, userId);
          await recordAudit(tx, {
            action: "user.role_changed",
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: userId,
            metadata: { from: target.role, to: role, ...ended },
            headers: caller.headers,
          });
          return undefined;
        });
      }),
      banUser: Effect.fn("AdminService.banUser")(function* (caller, userId, { reason }) {
        yield* requireSuperadmin(caller);
        yield* transaction("admin-ban-user", async (tx) => {
          await lockSuperadmins(tx);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const target = await findUser(tx, userId);
          if (!target) return notFound("User");
          if (userId === caller.principal.userId) {
            return new CabriCodeConflictError({ detail: "You cannot ban yourself." });
          }
          if (
            instanceRoleOf(target.role) === "superadmin" &&
            (await isLastSuperadmin(tx, userId))
          ) {
            return lastSuperadmin();
          }
          await tx
            .update(user)
            .set({ banned: true, banReason: reason ?? null, banExpires: null })
            .where(eq(user.id, userId));
          const ended = {
            ...(await deleteCredentials(tx, userId)),
            ...(await cancelInvitationsFrom(tx, userId)),
          };
          await recordAudit(tx, {
            action: "user.banned",
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: userId,
            metadata: { reason: reason ?? null, ...ended },
            headers: caller.headers,
          });
          return undefined;
        });
        yield* streams.closeStreamsOf(userId);
        yield* Effect.all(
          [
            sessions.endActorSessionsEverywhere({ actorUserId: userId, ...by(caller) }),
            links.closeTunnelsOf({ ownerUserId: userId, ...by(caller) }),
          ],
          { concurrency: "unbounded", discard: true },
        );
      }, EnvironmentSessions.finishAfterHangup),
      unbanUser: Effect.fn("AdminService.unbanUser")(function* (caller, userId) {
        yield* requireSuperadmin(caller);
        yield* transaction("admin-unban-user", async (tx) => {
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const unbanned = await tx
            .update(user)
            .set({ banned: false, banReason: null, banExpires: null })
            .where(eq(user.id, userId))
            .returning({ id: user.id });
          if (unbanned.length === 0) return notFound("User");
          await recordAudit(tx, {
            action: "user.unbanned",
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: userId,
            headers: caller.headers,
          });
          return undefined;
        });
      }),
      revokeSessions: Effect.fn("AdminService.revokeSessions")(function* (caller, userId) {
        yield* requireSuperadmin(caller);
        yield* transaction("admin-revoke-sessions", async (tx) => {
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          if (!(await findUser(tx, userId))) return notFound("User");
          const ended = await deleteCredentials(tx, userId);
          await recordAudit(tx, {
            action: "user.sessions_revoked",
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: userId,
            metadata: ended,
            headers: caller.headers,
          });
          return undefined;
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.endActorSessionsEverywhere({
          actorUserId: userId,
          ownMachines: true,
          ...by(caller),
        });
      }, EnvironmentSessions.finishAfterHangup),

      listEnvironments: Effect.fn("AdminService.listEnvironments")(function* (caller, query) {
        const scope = yield* resolveScope(caller, query.orgId);
        return yield* db.run("admin-list-environments", async (tx) => {
          const rows = await tx
            .select({
              linkId: environmentLinks.id,
              environmentId: environmentLinks.environmentId,
              label: environmentLinks.environmentLabel,
              orgId: environmentLinks.orgId,
              orgName: organization.name,
              ownerUserId: environmentLinks.ownerUserId,
              ownerEmail: user.email,
              providerKind: environmentLinks.providerKind,
              endpointKey: environmentLinks.endpointKey,
              hostname: tunnelAllocations.hostname,
              linkedAt: environmentLinks.createdAt,
              lastConnectedAt: tunnelAllocations.lastConnectedAt,
              revokedAt: environmentLinks.revokedAt,
            })
            .from(environmentLinks)
            .innerJoin(organization, eq(organization.id, environmentLinks.orgId))
            .innerJoin(user, eq(user.id, environmentLinks.ownerUserId))
            .leftJoin(
              tunnelAllocations,
              eq(tunnelAllocations.endpointKey, environmentLinks.endpointKey),
            )
            .where(
              and(
                within(environmentLinks.orgId, scope),
                query.includeRevoked ? undefined : isNull(environmentLinks.revokedAt),
              ),
            )
            .orderBy(desc(environmentLinks.createdAt), asc(environmentLinks.id));
          const grants = countMap(
            await tx
              .select({
                key: sql<string>`${environmentGrants.orgId} || ' ' || ${environmentGrants.environmentId}`,
                total: count(),
              })
              .from(environmentGrants)
              .where(
                and(isNull(environmentGrants.revokedAt), within(environmentGrants.orgId, scope)),
              )
              .groupBy(environmentGrants.orgId, environmentGrants.environmentId),
          );
          return rows.map((row) => ({
            linkId: row.linkId,
            // Decoded when it was linked.
            environmentId: row.environmentId as CabriCodeAdminEnvironment["environmentId"],
            label: row.label,
            orgId: row.orgId as CabriCodeOrgId,
            orgName: row.orgName,
            ownerUserId: row.ownerUserId,
            ownerEmail: row.ownerEmail,
            providerKind: row.providerKind,
            hostname: row.providerKind === "cabricode_tunnel" ? row.hostname : null,
            // A newer link of the same owner has the same endpoint.
            online: row.revokedAt === null && tunnels.get(row.endpointKey) !== undefined,
            activeGrantCount: grants(`${row.orgId} ${row.environmentId}`),
            linkedAt: instant(row.linkedAt),
            lastConnectedAt: row.lastConnectedAt && instant(row.lastConnectedAt),
            revokedAt: row.revokedAt && instant(row.revokedAt),
          }));
        });
      }),
      unlinkEnvironment: Effect.fn("AdminService.unlinkEnvironment")(function* (
        { principal, headers },
        environmentId,
      ) {
        const unlinked = yield* links.unlinkManaged({
          environmentId,
          actorUserId: principal.userId,
          managedOrgIds: async (tx) => {
            const now = await loadAdminPrincipal(tx, principal.userId);
            if (now === null) return [];
            return isSuperadmin(now) ? null : managedOrgIds(now);
          },
          headers,
        });
        if (!unlinked) return yield* notFound("Environment");
      }),

      listGrants: Effect.fn("AdminService.listGrants")(function* (caller, target) {
        yield* requireGrants(caller, target);
        return yield* transaction("admin-list-grants", async (tx) => {
          // Unlinked ones too, which have none: the dashboard lists them.
          const [linked] = await tx
            .select({ id: environmentLinks.id })
            .from(environmentLinks)
            .where(
              and(
                eq(environmentLinks.orgId, target.orgId),
                eq(environmentLinks.environmentId, target.environmentId),
              ),
            )
            .limit(1);
          if (!linked) return notFound("Environment");
          const rows = await tx
            .select()
            .from(environmentGrants)
            .where(and(grantsOf(target), isNull(environmentGrants.revokedAt)))
            .orderBy(asc(environmentGrants.createdAt), asc(environmentGrants.id));
          return rows.map(toGrant);
        });
      }),
      createGrant: Effect.fn("AdminService.createGrant")(function* (caller, target, input) {
        const { orgId, environmentId } = target;
        const { subjectType, subjectId, accessLevel } = input;
        yield* requireOrg(caller, orgId);
        const outcome = yield* transaction("admin-create-grant", async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId} ${environmentId}`}, 3))`,
          );
          // Waits for an unlink under way, which would miss the new grant.
          const [link, ...others] = await selectMachines(tx, target).for("share");
          if (!link) return notFound("Environment");
          // And for the removal of a member.
          const current = await lockManager(tx, caller, orgId, [link.ownerUserId, subjectId]);
          if (isForbidden(current)) return current;
          const roles = new Map(
            (
              await tx
                .select({ userId: member.userId, role: member.role })
                .from(member)
                .where(
                  and(
                    eq(member.organizationId, orgId),
                    inArray(member.userId, [current.principal.userId, link.ownerUserId, subjectId]),
                  ),
                )
            ).map((row) => [row.userId, parseRoles(row.role)]),
          );
          // A machine whose owner left works no more, and its id may become someone else's.
          if (!roles.has(link.ownerUserId)) return notFound("Environment");
          if (subjectType === "user" && !roles.has(subjectId)) return notFound("Member");
          if (others.length > 0) {
            // The grant names the id, so it could open whichever of them was linked first.
            return new CabriCodeConflictError({
              detail: "Several machines are linked under this id. Unlink it and link one again.",
            });
          }
          const { userId } = current.principal;
          if (roles.get(link.ownerUserId)?.has("owner") && !managesOwners(current, orgId)) {
            return new CabriCodeForbiddenError({
              detail: "Only an owner can grant access to an owner's machine.",
            });
          }
          const reachesCaller =
            subjectType === "user" ? subjectId === userId : roles.get(userId)?.has(subjectId);
          if (link.ownerUserId !== userId && reachesCaller) {
            return new CabriCodeForbiddenError({
              detail: "You cannot grant yourself access to someone else's machine.",
            });
          }
          const [replaced] = await tx
            .update(environmentGrants)
            .set({ revokedAt: sql`now()` })
            .where(
              and(
                grantsOf(target),
                eq(environmentGrants.subjectType, subjectType),
                eq(environmentGrants.subjectId, subjectId),
                isNull(environmentGrants.revokedAt),
              ),
            )
            .returning({ accessLevel: environmentGrants.accessLevel });
          const [created] = await tx
            .insert(environmentGrants)
            .values({
              orgId,
              environmentId,
              subjectType,
              subjectId,
              accessLevel,
              grantedByUserId: caller.principal.userId,
            })
            .returning();
          await recordAudit(tx, {
            action: "grant.created",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "environment",
            targetId: environmentId,
            metadata: {
              grantId: created!.id,
              subjectType,
              subjectId,
              accessLevel,
              ...(replaced && { replacedAccessLevel: replaced.accessLevel }),
            },
            headers: caller.headers,
          });
          return { grant: toGrant(created!), replacedOn: replaced ? [link] : [] };
        });
        yield* sessions.endActorSessions({
          hosts: outcome.replacedOn,
          ...actorOf(input),
          ...by(caller),
        });
        return outcome.grant;
      }, EnvironmentSessions.finishAfterHangup),
      revokeGrant: Effect.fn("AdminService.revokeGrant")(function* (caller, target) {
        const { orgId, environmentId, grantId } = target;
        yield* requireGrants(caller, target);
        const { machines, grant } = yield* transaction("admin-revoke-grant", async (tx) => {
          const owned = await selectMachines(tx, target).for("share");
          const allowed = await lockCaller(
            tx,
            caller,
            (principal) =>
              managesOrg(orgId)(principal) ||
              (owned.length > 0 &&
                owned.every(({ ownerUserId }) => ownerUserId === principal.userId)),
          );
          if (isForbidden(allowed)) return allowed;
          const [revoked] = await tx
            .update(environmentGrants)
            .set({ revokedAt: sql`now()` })
            .where(
              and(
                grantsOf(target),
                // As text: an id that is no UUID is not found, rather than a database error.
                sql`${environmentGrants.id}::text = ${grantId}`,
                isNull(environmentGrants.revokedAt),
              ),
            )
            .returning();
          if (!revoked) return notFound("Grant");
          await recordAudit(tx, {
            action: "grant.revoked",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "environment",
            targetId: environmentId,
            metadata: {
              grantId,
              subjectType: revoked.subjectType,
              subjectId: revoked.subjectId,
              accessLevel: revoked.accessLevel,
            },
            headers: caller.headers,
          });
          return { machines: owned, grant: revoked };
        });
        yield* sessions.endActorSessions({ hosts: machines, ...actorOf(grant), ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),

      listAuditLogs: Effect.fn("AdminService.listAuditLogs")(function* (caller, query) {
        const scope = yield* resolveScope(caller, query.orgId);
        const limit = query.limit ?? DEFAULT_PAGE_SIZE;
        const after =
          query.cursor === undefined ? undefined : yield* decodeCursor(InstantCursor, query.cursor);
        const equals = (column: SQLWrapper, value: string | undefined) =>
          value === undefined ? undefined : eq(column, value);
        const rows = yield* db.run("admin-list-audit-logs", (tx) =>
          selectAuditLogs(
            tx,
            and(
              within(auditLogs.orgId, scope),
              equals(auditLogs.action, query.action),
              equals(auditLogs.actorUserId, query.actorUserId),
              equals(auditLogs.targetType, query.targetType),
              after &&
                sql`(${auditLogs.createdAt}, ${auditLogs.id}) < (${after.at}::timestamptz, ${after.id}::uuid)`,
            ),
            limit + 1,
          ),
        );
        const items = rows.slice(0, limit);
        const last = items.at(-1);
        return {
          items,
          nextCursor:
            rows.length > limit && last
              ? encodeAuditCursor({ v: 1, at: last.createdAt, id: last.id })
              : null,
        };
      }),

      listSharedThreads: Effect.fn("AdminService.listSharedThreads")(function* (caller, query) {
        const scope = yield* resolveScope(caller, query.orgId);
        return yield* SharedThreads.listActive(
          db,
          within(sharedThreadSnapshots.orgId, scope),
          query,
        );
      }),
      revokeSharedThread: Effect.fn("AdminService.revokeSharedThread")(
        function* (caller, snapshotId) {
          yield* transaction("admin-revoke-shared-thread", async (tx) => {
            const row = await SharedThreads.lockUnrevoked(tx, snapshotId);
            if (!row || !managesOrg(row.orgId)(caller.principal)) return SharedThreads.notFound();
            const current = await lockManager(tx, caller, row.orgId);
            if (isForbidden(current)) return current;
            await SharedThreads.revokeLocked(tx, row, {
              userId: caller.principal.userId,
              headers: caller.headers,
            });
            return undefined;
          });
        },
      ),
    });
  }),
);

const managesOrg = (orgId: string) => (principal: AdminPrincipal) =>
  isSuperadmin(principal) || managedOrgIds(principal).some((id) => id === orgId);

const by = ({ principal, headers }: AdminCaller) => ({ endedByUserId: principal.userId, headers });

/** Whose sessions a grant's end ends: a role's holders are unknown, so everyone's who has a grant. */
const actorOf = (grant: { readonly subjectType: string; readonly subjectId: string }) =>
  grant.subjectType === "user" ? { actorUserId: grant.subjectId } : {};

const isForOwner = (row: { readonly role: string | null }) =>
  parseRoles(row.role ?? "").has("owner");

const lastSuperadmin = () =>
  new CabriCodeConflictError({ detail: "This server needs at least one superadmin." });

const grantsOf = ({ orgId, environmentId }: GrantTarget) =>
  and(eq(environmentGrants.orgId, orgId), eq(environmentGrants.environmentId, environmentId));
