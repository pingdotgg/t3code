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
  CabriCodeAdminOrgSuspendInput,
  CabriCodeAdminOverview,
  CabriCodeAdminResetPasswordInput,
  CabriCodeAdminResetPasswordResult,
  CabriCodeAdminUser,
  CabriCodeAdminUserCreateInput,
  CabriCodeAdminUserPage,
  CabriCodeAdminUserQuery,
  CabriCodeAuditLog,
  CabriCodeAuditLogExportQuery,
  CabriCodeAuditLogPage,
  CabriCodeAuditLogQuery,
  CabriCodeEnvironmentGrant,
  CabriCodeEnvironmentGrantCreateInput,
  CabriCodeEnvironmentOwnershipInput,
  CabriCodeInstanceRole,
  CabriCodeOrgSettings,
  CabriCodeOrgSettingsUpdateInput,
  CabriCodePolicyCompliance,
} from "@t3tools/contracts/cabricodeAdmin";
import { CABRICODE_AUDIT_EXPORT_MAX_ROWS } from "@t3tools/contracts/cabricodeAdmin";
import {
  type CabriCodeConflictError,
  CabriCodeForbiddenError,
  type CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeOrgRole,
  type CabriCodeRateLimitError,
  type CabriCodeSharedThreadListPage,
  type CabriCodeSharedThreadListQuery,
  type CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { hashPassword } from "better-auth/crypto";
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
  or,
  type SQL,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import type { PgColumn, PgTable } from "drizzle-orm/pg-core";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { invitationRef, recordAudit } from "../auth/audit.ts";
import { deleteCredentials, PASSWORD_PROVIDER } from "../auth/credentials.ts";
import {
  auditHandOver,
  banAccount,
  cancelInvitations,
  cancelInvitationsFrom,
  changeRoles,
  endMembership,
  grantsTo,
  handOver,
  isLastOwner,
  isOwner,
  lockCustody,
  lockHandOver,
  lockMembers,
  lockPendingInvitations,
  selectOrgIdsOf,
} from "../auth/memberships.ts";
import {
  createOrganization,
  highestOrgRole,
  holdsRole,
  isActiveUser,
  parseRoles,
  resetActiveOrg,
} from "../auth/organizations.ts";
import { loadOrgSettings, lockOrgSettings } from "../auth/orgSettings.ts";
import * as CloudDb from "../db.ts";
import { actorOf, isActiveGrant, isOperatingGrant } from "../environments/EnvironmentGrants.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import {
  auditCancelled,
  cancelDispatchesOf,
  cancelRefusedDispatches,
} from "../issues/dispatches.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import {
  account,
  invitation,
  member,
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
  chatOpsEndpoints,
  environmentGrants,
  environmentLinks,
  issueDispatches,
  issueDispatchRules,
  issues,
  orgBudgets,
  orgMcpServers,
  orgPolicies,
  orgPolicyKeys,
  orgSettings,
  orgSkills,
  orgThemes,
  sandboxInstances,
  sandboxTemplates,
  sharedThreadSnapshots,
  teamMembers,
  teams,
  tunnelAllocations,
  userMfa,
  webhooks,
} from "../persistence/schema.ts";
import { enforceRateLimit } from "../rateLimits.ts";
import * as Handoffs from "../multiplayer/Handoffs.ts";
import { isActiveSandbox } from "../sandboxes/SandboxTemplates.ts";
import * as SharedThreads from "../sharing/SharedThreads.ts";
import { releaseTunnel } from "../environments/TunnelAllocations.ts";
import * as TunnelRegistry from "../tunnel/TunnelRegistry.ts";
import { instanceRoleOf, isSuperadmin, loadAdminPrincipal, managedOrgIds } from "./AdminAuth.ts";
import {
  type AdminCaller,
  conflict,
  invalid,
  isForbidden,
  isLastSuperadmin,
  isRefusal,
  lockActiveOrg,
  lockCaller,
  lockManager,
  lockMemberships,
  lockSuperadmin,
  lockSuperadmins,
  lockTeam,
  makeRequireOrg,
  makeResolveScope,
  makeTransaction,
  managesOwners,
  managesOrg,
  notFound,
  ownersOnly,
  requireSuperadmin,
  type Scope,
  within,
} from "./guards.ts";

const DEFAULT_PAGE_SIZE = 50;
const OVERVIEW_AUDIT_LOGS = 10;
const INVITATION_DAYS = 7;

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
    /** Superadmin only. Its machines and streams disconnect, and nobody gets in until it ends. */
    readonly suspendOrg: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeAdminOrgSuspendInput,
    ) => Effect.Effect<CabriCodeAdminOrg, GuardedError>;
    /** Its machines connect again by themselves. */
    readonly unsuspendOrg: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeAdminOrg, GuardedError>;
    readonly getOrgSettings: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeOrgSettings, AdminError>;
    /** New limits hold for what is shared or granted from now on. */
    readonly updateOrgSettings: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeOrgSettingsUpdateInput,
    ) => Effect.Effect<CabriCodeOrgSettings, GuardedError>;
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
    ) => Effect.Effect<
      CabriCodeAdminInvitationCreated,
      GuardedError | CabriCodeValidationError | CabriCodeRateLimitError
    >;
    readonly cancelInvitation: (
      caller: AdminCaller,
      input: { readonly orgId: CabriCodeOrgId; readonly invitationId: string },
    ) => Effect.Effect<void, AdminError>;

    // Superadmin only.
    readonly listUsers: (
      caller: AdminCaller,
      query: CabriCodeAdminUserQuery,
    ) => Effect.Effect<CabriCodeAdminUserPage, PagedError>;
    /** With a membership of `orgId` when that is given, and of no org otherwise. */
    readonly createUser: (
      caller: AdminCaller,
      input: CabriCodeAdminUserCreateInput,
    ) => Effect.Effect<CabriCodeAdminUser, GuardedError | CabriCodeValidationError>;
    /** Ends everything the user is signed in with. Whoever has no password yet gets one. */
    readonly resetUserPassword: (
      caller: AdminCaller,
      userId: string,
      input: CabriCodeAdminResetPasswordInput,
    ) => Effect.Effect<CabriCodeAdminResetPasswordResult, GuardedError>;
    /** Refused while an org with other members would be left without an owner. */
    readonly deleteUser: (caller: AdminCaller, userId: string) => Effect.Effect<void, GuardedError>;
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
    /** Whether the machine outlives its owner's access, and who that owner is. */
    readonly updateOwnership: (
      caller: AdminCaller,
      target: GrantTarget,
      input: CabriCodeEnvironmentOwnershipInput,
    ) => Effect.Effect<CabriCodeAdminEnvironment, GuardedError | CabriCodeValidationError>;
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
    /**
     * Only an org owner opens an owner's machine, and nobody opens another's to themselves, be it
     * through their role or a team they are in.
     */
    readonly createGrant: (
      caller: AdminCaller,
      target: GrantTarget,
      input: CabriCodeEnvironmentGrantCreateInput,
    ) => Effect.Effect<CabriCodeEnvironmentGrant, GuardedError>;

    readonly listAuditLogs: (
      caller: AdminCaller,
      query: CabriCodeAuditLogQuery,
    ) => Effect.Effect<CabriCodeAuditLogPage, PagedError>;

    readonly exportAuditLogs: (
      caller: AdminCaller,
      query: CabriCodeAuditLogExportQuery,
    ) => Effect.Effect<
      { readonly items: ReadonlyArray<CabriCodeAuditLog>; readonly truncated: boolean },
      PagedError
    >;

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

// Rows

const UserCursor = Schema.fromJsonString(
  Schema.Struct({ v: Schema.Literal(1), at: InstantText, id: Schema.NonEmptyString }),
);
const encodeUserCursor = encodeCursor(UserCursor);
const encodeAuditCursor = encodeCursor(InstantCursor);

const instant = (date: Date) => date.toISOString();
const countMap = (rows: ReadonlyArray<{ readonly key: string; readonly total: number }>) => {
  const totals = new Map(rows.map(({ key, total }) => [key, total]));
  return (key: string) => totals.get(key) ?? 0;
};

const complianceOf = (
  link: Pick<typeof environmentLinks.$inferSelect, "lastHeartbeatAt" | "policyFingerprint">,
  expected: string | null,
): CabriCodePolicyCompliance => {
  if (expected === null) return "no_policy";
  if (link.lastHeartbeatAt === null) return "unknown";
  if (link.policyFingerprint === null) return "unmanaged";
  return link.policyFingerprint === expected ? "compliant" : "drift";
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

const selectUsers = async (
  db: CloudDb.CloudDatabase,
  match: SQL | undefined,
  limit: number,
): Promise<ReadonlyArray<CabriCodeAdminUser>> => {
  const rows = await db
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
    .where(match)
    .orderBy(desc(userCreatedAt), desc(user.id))
    .limit(limit);
  const ids = rows.map(({ id }) => id);
  const sessions = countMap(
    await db
      .select({ key: session.userId, total: count() })
      .from(session)
      .where(and(inArray(session.userId, ids), gt(session.expiresAt, CloudDb.utcNow)))
      .groupBy(session.userId),
  );
  const orgs = countMap(
    await db
      .select({ key: member.userId, total: countDistinct(member.organizationId) })
      .from(member)
      .where(inArray(member.userId, ids))
      .groupBy(member.userId),
  );
  const enrolled = await db
    .select({ userId: userMfa.userId })
    .from(userMfa)
    .where(and(inArray(userMfa.userId, ids), eq(userMfa.enabled, true)));
  return rows.map((row) => ({
    id: row.id,
    email: row.email,
    name: row.name,
    instanceRole: instanceRoleOf(row.role),
    banned: row.banned,
    banReason: row.banned ? row.banReason : null,
    createdAt: instant(row.createdAt),
    activeSessionCount: sessions(row.id),
    orgCount: orgs(row.id),
    mfaEnabled: enrolled.some(({ userId }) => userId === row.id),
  }));
};
/** The column keeps microseconds, which a cursor made from a JavaScript date loses. */
const userCreatedAt = sql`date_trunc('milliseconds', ${user.createdAt})`;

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

const toGrant = (row: typeof environmentGrants.$inferSelect, teamName: string | null | undefined) =>
  ({
    id: row.id,
    environmentId: row.environmentId,
    subjectType: row.subjectType,
    subjectId: row.subjectId,
    ...(row.subjectType === "team" && { subjectLabel: teamName ?? row.subjectId }),
    accessLevel: row.accessLevel,
    grantedByUserId: row.grantedByUserId,
    createdAt: instant(row.createdAt),
    expiresAt: row.expiresAt && instant(row.expiresAt),
    // Rows are only written from the contract's own input, which pairs the subject's two fields.
  }) as CabriCodeEnvironmentGrant;

const findUser = async (tx: CloudDb.CloudDatabase, userId: string) => {
  const [found] = await tx
    .select({ id: user.id, role: user.role })
    .from(user)
    .where(eq(user.id, userId));
  return found;
};

export const layer = Layer.effect(
  AdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const tunnels = yield* TunnelRegistry.TunnelRegistry;
    const streams = yield* IssueStream.IssueStream;

    const transaction = makeTransaction(db);
    const requireOrg = makeRequireOrg(db);

    const resolveScope = makeResolveScope(db);

    const matchAuditLogs = Effect.fnUntraced(function* (
      caller: AdminCaller,
      query: Omit<CabriCodeAuditLogQuery, "limit" | "cursor">,
    ) {
      const scope = yield* resolveScope(caller, query.orgId);
      const since = yield* parseInstant(query.since);
      const until = yield* parseInstant(query.until);
      const equals = (column: SQLWrapper, value: string | undefined) =>
        value === undefined ? undefined : eq(column, value);
      return and(
        within(auditLogs.orgId, scope),
        equals(auditLogs.action, query.action),
        equals(auditLogs.actorUserId, query.actorUserId),
        equals(auditLogs.targetType, query.targetType),
        since === undefined ? undefined : sql`${auditLogs.createdAt} >= ${since}::timestamptz`,
        until === undefined ? undefined : sql`${auditLogs.createdAt} < ${until}::timestamptz`,
      );
    });

    /** The member to change to `nextRole`, or to remove when it is null, unless that is refused. */
    const lockMember = async (
      tx: CloudDb.CloudDatabase,
      requester: AdminCaller,
      input: { readonly orgId: string; readonly memberId: string },
      nextRole: CabriCodeOrgRole | null,
    ) => {
      const members = await lockMembers(tx, [input.orgId]);
      const caller = await lockCaller(tx, requester, managesOrg(input.orgId));
      if (isForbidden(caller)) return caller;
      const target = members.find(({ id }) => id === input.memberId);
      if (!target) return notFound("Member");
      if (
        (isOwner(target) || nextRole === "owner") &&
        !managesOwners(input.orgId)(caller.principal)
      ) {
        return ownersOnly();
      }
      if (nextRole !== "owner" && isLastOwner(members, target)) {
        return conflict("An organization needs at least one owner.");
      }
      return target;
    };

    /** The machines linked under the id, which may be several with different keys and owners. */
    const selectMachines = (tx: CloudDb.CloudDatabase, target: GrantTarget) =>
      tx
        .select(EnvironmentSessions.sessionHostColumns)
        .from(environmentLinks)
        .where(and(linksOf(target), isNull(environmentLinks.revokedAt)))
        .orderBy(asc(environmentLinks.id));

    const selectEnvironments = async (
      tx: CloudDb.CloudDatabase,
      scope: Scope,
      match: SQL | undefined,
    ): Promise<ReadonlyArray<CabriCodeAdminEnvironment>> => {
      const rows = await tx
        .select({
          link: environmentLinks,
          orgName: organization.name,
          ownerEmail: user.email,
          tunnelHostname: tunnelAllocations.hostname,
          lastConnectedAt: tunnelAllocations.lastConnectedAt,
          expectedPolicyFingerprint: orgPolicies.fingerprint,
        })
        .from(environmentLinks)
        .innerJoin(organization, eq(organization.id, environmentLinks.orgId))
        .innerJoin(user, eq(user.id, environmentLinks.ownerUserId))
        .leftJoin(orgPolicies, eq(orgPolicies.orgId, environmentLinks.orgId))
        .leftJoin(
          tunnelAllocations,
          eq(tunnelAllocations.endpointKey, environmentLinks.endpointKey),
        )
        .where(and(within(environmentLinks.orgId, scope), match))
        .orderBy(desc(environmentLinks.createdAt), asc(environmentLinks.id));
      const grants = countMap(
        await tx
          .select({
            key: sql<string>`${environmentGrants.orgId} || ' ' || ${environmentGrants.environmentId}`,
            total: count(),
          })
          .from(environmentGrants)
          .where(and(isActiveGrant, within(environmentGrants.orgId, scope)))
          .groupBy(environmentGrants.orgId, environmentGrants.environmentId),
      );
      return rows.map(({ link, expectedPolicyFingerprint, lastConnectedAt, ...row }) => ({
        linkId: link.id,
        // Decoded when it was linked.
        environmentId: link.environmentId as CabriCodeAdminEnvironment["environmentId"],
        label: link.environmentLabel,
        orgId: link.orgId as CabriCodeOrgId,
        orgName: row.orgName,
        ownerUserId: link.ownerUserId,
        ownerEmail: row.ownerEmail,
        ownershipMode: link.ownershipMode,
        providerKind: link.providerKind,
        tunnelHostname: link.providerKind === "cabricode_tunnel" ? row.tunnelHostname : null,
        // A newer link of the same owner has the same endpoint.
        online: link.revokedAt === null && tunnels.get(link.endpointKey) !== undefined,
        activeGrantCount: grants(`${link.orgId} ${link.environmentId}`),
        linkedAt: instant(link.createdAt),
        lastConnectedAt: lastConnectedAt && instant(lastConnectedAt),
        revokedAt: link.revokedAt && instant(link.revokedAt),
        policyCompliance: complianceOf(link, expectedPolicyFingerprint),
        expectedPolicyFingerprint,
        serverVersion: link.serverVersion,
        osPlatform: link.osPlatform,
        hostname: link.hostname,
        policyFingerprint: link.policyFingerprint,
        policyOrganization: link.policyOrganization,
        activeProviders: link.activeProviders ?? [],
        lastHeartbeatAt: link.lastHeartbeatAt && instant(link.lastHeartbeatAt),
      }));
    };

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
            .where(and(isActiveGrant, within(environmentGrants.orgId, scope)));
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

      suspendOrg: Effect.fn("AdminService.suspendOrg")(function* (caller, orgId, { reason }) {
        yield* requireSuperadmin(caller);
        const { org, ...ended } = yield* transaction("admin-suspend-org", async (tx) => {
          const locked = await lockSuspension(tx, caller, orgId);
          if (isRefusal(locked)) return locked;
          if (locked.suspendedAt !== null)
            return conflict("The organization is already suspended.");
          await tx
            .update(organization)
            .set({ suspendedAt: CloudDb.utcNow, suspendedReason: reason ?? null })
            .where(eq(organization.id, orgId));
          await resetActiveOrg(tx, { orgId });
          const machines = await EnvironmentSessions.selectHosts(
            tx,
            eq(environmentLinks.orgId, orgId),
          );
          const queued = await EnvironmentSessions.queueRevocations(tx, {
            hosts: machines,
            reason: "organization.suspended",
          });
          await recordAudit(tx, {
            action: "organization.suspended",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "organization",
            targetId: orgId,
            metadata: { reason: reason ?? null },
            headers: caller.headers,
          });
          return { org: (await selectOrgs(tx, [orgId]))[0]!, queued, closing: machines };
        });
        yield* streams.closeStreamsOfOrg(orgId);
        yield* sessions.deliver({ ...ended, closeReason: "suspended", ...by(caller) });
        return org;
      }, EnvironmentSessions.finishAfterHangup),
      unsuspendOrg: Effect.fn("AdminService.unsuspendOrg")(function* (caller, orgId) {
        yield* requireSuperadmin(caller);
        return yield* transaction("admin-unsuspend-org", async (tx) => {
          const locked = await lockSuspension(tx, caller, orgId);
          if (isRefusal(locked)) return locked;
          if (locked.suspendedAt === null) return conflict("The organization is not suspended.");
          await tx
            .update(organization)
            .set({ suspendedAt: null, suspendedReason: null })
            .where(eq(organization.id, orgId));
          await recordAudit(tx, {
            action: "organization.unsuspended",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "organization",
            targetId: orgId,
            headers: caller.headers,
          });
          return (await selectOrgs(tx, [orgId]))[0]!;
        });
      }),

      getOrgSettings: Effect.fn("AdminService.getOrgSettings")(function* (caller, orgId) {
        yield* requireOrg(caller, orgId);
        return yield* db.run("admin-get-org-settings", (tx) => loadOrgSettings(tx, orgId));
      }),
      updateOrgSettings: Effect.fn("AdminService.updateOrgSettings")(function* (
        caller,
        orgId,
        input,
      ) {
        yield* requireOrg(caller, orgId);
        const outcome = yield* transaction("admin-update-org-settings", async (tx) => {
          // So the audit log names what each change replaced.
          await lockOrgSettings(tx, orgId);
          const refused = await lockActiveOrg(
            tx,
            orgId,
            // No grant may be under way that this would miss below.
            input.enforceSandboxOnlySharing ? "no key update" : "share",
          );
          if (refused) return refused;
          const current = await lockManager(tx, caller, orgId);
          if (isForbidden(current)) return current;
          const before = await loadOrgSettings(tx, orgId);
          const changed = Object.fromEntries(
            Object.entries(input).filter(
              ([name, value]) => value !== undefined && value !== Reflect.get(before, name),
            ),
          ) as CabriCodeOrgSettingsUpdateInput;
          if (Object.keys(changed).length === 0) return { settings: before, queued: [] };
          const row = {
            ...changed,
            updatedByUserId: caller.principal.userId,
            updatedAt: sql`now()`,
          };
          await tx
            .insert(orgSettings)
            .values({ orgId, ...row })
            .onConflictDoUpdate({ target: orgSettings.orgId, set: row });
          const enforced = changed.enforceSandboxOnlySharing === true;
          // For every grantee of these machines. Whoever may still read connects again.
          const queued = await EnvironmentSessions.queueRevocations(tx, {
            hosts: enforced
              ? await EnvironmentSessions.selectHosts(
                  tx,
                  and(
                    eq(environmentLinks.orgId, orgId),
                    inArray(
                      environmentLinks.environmentId,
                      tx
                        .select({ environmentId: environmentGrants.environmentId })
                        .from(environmentGrants)
                        .where(
                          and(eq(environmentGrants.orgId, orgId), isActiveGrant, isOperatingGrant),
                        ),
                    ),
                  ),
                )
              : [],
            reason: "org.settings_updated",
          });
          const cancelled = enforced ? await cancelRefusedDispatches(tx, { orgId }) : [];
          await recordAudit(tx, {
            action: "org.settings_updated",
            orgId,
            actorUserId: caller.principal.userId,
            targetType: "organization",
            targetId: orgId,
            metadata: Object.fromEntries(
              Object.entries(changed).map(([name, to]) => [
                name,
                { from: Reflect.get(before, name), to },
              ]),
            ),
            headers: caller.headers,
          });
          await auditCancelled(tx, cancelled, {
            actorUserId: caller.principal.userId,
            headers: caller.headers,
          });
          return { settings: await loadOrgSettings(tx, orgId), queued };
        });
        yield* sessions.deliver({ queued: outcome.queued, ...by(caller) });
        return outcome.settings;
      }, EnvironmentSessions.finishAfterHangup),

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
        const queued = yield* transaction("admin-set-member-role", async (tx) => {
          const target = await lockMember(tx, caller, input, role);
          if (isRefusal(target)) return target;
          return changeRoles(tx, [{ member: target, role }], {
            actorUserId: caller.principal.userId,
            headers: caller.headers,
          });
        });
        yield* sessions.deliver({ queued, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),
      removeMember: Effect.fn("AdminService.removeMember")(function* (caller, input) {
        const { orgId } = input;
        yield* requireOrg(caller, orgId);
        const { userId, ...ended } = yield* transaction("admin-remove-member", async (tx) => {
          const [found] = await tx
            .select({ userId: member.userId })
            .from(member)
            .where(and(eq(member.id, input.memberId), eq(member.organizationId, orgId)));
          if (!found) return notFound("Member");
          await lockHandOver(tx, found.userId, [orgId]);
          const target = await lockMember(tx, caller, input, null);
          if (isRefusal(target)) return target;
          const departure = await endMembership(tx, target, {
            action: "member.removed",
            actorUserId: caller.principal.userId,
            headers: caller.headers,
          });
          return { userId: target.userId, ...departure };
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ ...ended, ...by(caller) });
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
              managesOwners(orgId)(caller.principal)
                ? undefined
                : sql`${holdsRole(invitation.role, "owner")} is not true`,
            )!,
          ),
        );
      }),
      invite: Effect.fn("AdminService.invite")(function* (caller, orgId, { email, role }) {
        yield* requireOrg(caller, orgId);
        if (role === "owner" && !managesOwners(orgId)(caller.principal)) return yield* ownersOnly();
        const address = yield* parseAddress(email);
        const { userId } = caller.principal;
        yield* enforceRateLimit(
          db,
          { bucket: "admin-invite", subject: userId, max: 20, windowSeconds: 60 },
          "You are inviting people too quickly. Try again in a minute.",
        );
        return yield* transaction("admin-invite", async (tx) => {
          const suspended = await lockActiveOrg(tx, orgId);
          const current = await lockManager(tx, caller, orgId);
          if (isForbidden(current)) return current;
          if (suspended) return suspended;
          const mayManageOwners = managesOwners(orgId)(current.principal);
          if (role === "owner" && !mayManageOwners) return ownersOnly();
          const [existing] = await tx
            .select({ id: member.id })
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(and(eq(member.organizationId, orgId), sql`lower(${user.email}) = ${address}`))
            .limit(1);
          if (existing) {
            return conflict("This person is already a member.");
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
          if (isForOwner(pending) && !managesOwners(orgId)(current.principal)) return ownersOnly();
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
        return yield* db.run("admin-list-users", async (tx) => {
          const rows = await selectUsers(
            tx,
            and(
              search
                ? or(ilike(user.name, likePattern(search)), ilike(user.email, likePattern(search)))
                : undefined,
              after &&
                sql`(${userCreatedAt}, ${user.id}) < (${after.at}::timestamptz at time zone 'utc', ${after.id})`,
            ),
            limit + 1,
          );
          const items = rows.slice(0, limit);
          const last = items.at(-1);
          return {
            items,
            nextCursor:
              rows.length > limit && last
                ? encodeUserCursor({ v: 1, at: last.createdAt, id: last.id })
                : null,
          };
        });
      }),
      createUser: Effect.fn("AdminService.createUser")(function* (caller, input) {
        yield* requireSuperadmin(caller);
        const { name, orgId, role = "member" } = input;
        const email = yield* parseAddress(input.email);
        const password = yield* Effect.promise(() => hashPassword(Redacted.value(input.password)));
        return yield* transaction("admin-create-user", async (tx) => {
          const refused = orgId && (await lockActiveOrg(tx, orgId));
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          if (refused) return refused;
          const userId = NodeCrypto.randomUUID();
          const created = await tx
            .insert(user)
            // The superadmin vouches for the address, as with an invitation of theirs.
            .values({ id: userId, name, email, emailVerified: true, role: "user" })
            .onConflictDoNothing({ target: user.email })
            .returning({ id: user.id });
          if (created.length === 0) return conflict("An account with this address exists already.");
          await tx.insert(account).values(passwordAccount(userId, password));
          const entry = {
            actorUserId: caller.principal.userId,
            targetType: "user",
            targetId: userId,
            headers: caller.headers,
          };
          await recordAudit(tx, {
            ...entry,
            action: "user.created",
            orgId: orgId ?? null,
            metadata: { email, ...(orgId && { joinedOrgId: orgId, role }) },
          });
          if (orgId) {
            await tx.insert(member).values({
              id: NodeCrypto.randomUUID(),
              organizationId: orgId,
              userId,
              role,
              createdAt: CloudDb.utcNow,
            });
            await recordAudit(tx, { ...entry, action: "member.added", orgId, metadata: { role } });
          }
          return (await selectUsers(tx, eq(user.id, userId), 1))[0]!;
        });
      }),
      resetUserPassword: Effect.fn("AdminService.resetUserPassword")(function* (
        caller,
        userId,
        input,
      ) {
        yield* requireSuperadmin(caller);
        if (userId === caller.principal.userId) {
          return yield* conflict("Change your own password in your account settings.");
        }
        const password = yield* Effect.promise(() => hashPassword(Redacted.value(input.password)));
        const { queued, revokedSessions } = yield* transaction(
          "admin-reset-password",
          async (tx) => {
            // Two superadmins who reset each other would wait for the other's account.
            await lockSuperadmins(tx);
            const allowed = await lockSuperadmin(tx, caller);
            if (isForbidden(allowed)) return allowed;
            const [target] = await tx
              .select({ id: user.id })
              .from(user)
              .where(eq(user.id, userId))
              .for("no key update");
            if (!target) return notFound("User");
            const replaced = await tx
              .update(account)
              .set({ password, updatedAt: CloudDb.utcNow })
              .where(and(eq(account.userId, userId), eq(account.providerId, PASSWORD_PROVIDER)))
              .returning({ id: account.id });
            if (replaced.length === 0) {
              await tx.insert(account).values(passwordAccount(userId, password));
            }
            const ended = await deleteCredentials(tx, userId);
            await recordAudit(tx, {
              action: "user.password_reset",
              actorUserId: caller.principal.userId,
              targetType: "user",
              targetId: userId,
              metadata: ended,
              headers: caller.headers,
            });
            return {
              revokedSessions: ended.revokedSessions,
              queued: await EnvironmentSessions.queueRevocationsEverywhere(tx, {
                actorUserId: userId,
                ownMachines: true,
                reason: "user.password_reset",
              }),
            };
          },
        );
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ queued, ...by(caller) });
        return { ok: true as const, revokedSessions };
      }, EnvironmentSessions.finishAfterHangup),
      deleteUser: Effect.fn("AdminService.deleteUser")(function* (caller, userId) {
        yield* requireSuperadmin(caller);
        if (userId === caller.principal.userId) {
          return yield* conflict("You cannot delete yourself.");
        }
        const departure = yield* transaction("admin-delete-user", async (tx) => {
          await lockSuperadmins(tx);
          await lockHandOver(tx, userId, await selectOrgIdsOf(tx, userId));
          const ownLinks = and(
            eq(environmentLinks.ownerUserId, userId),
            isNull(environmentLinks.revokedAt),
          );
          // The machines before the members, which is the order a new grant locks them in.
          await tx
            .select({ id: environmentLinks.id })
            .from(environmentLinks)
            .where(ownLinks)
            .orderBy(asc(environmentLinks.id))
            .for("update");
          const orgIds = await selectOrgIdsOf(tx, userId);
          // Those they leave empty are suspended below, too late to wait for whoever shares them.
          await tx
            .select({ id: organization.id })
            .from(organization)
            .where(inArray(organization.id, orgIds))
            .orderBy(asc(organization.id))
            .for("no key update");
          const members = await lockMembers(tx, orgIds);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const [target] = await tx
            .select({ email: user.email, role: user.role })
            .from(user)
            .where(eq(user.id, userId))
            .for("update");
          if (!target) return notFound("User");
          if (
            instanceRoleOf(target.role) === "superadmin" &&
            (await isLastSuperadmin(tx, userId))
          ) {
            return lastSuperadmin();
          }
          const memberships = members.filter((row) => row.userId === userId);
          // From here on the lock on the account keeps them from joining another org.
          if ((await selectOrgIdsOf(tx, userId)).length !== memberships.length) {
            return conflict("This person's organizations just changed. Try again.");
          }
          const lastIn = memberships.filter((row) => isLastOwner(members, row));
          const hasOthers = ({ orgId }: { readonly orgId: string }) =>
            members.some((row) => row.orgId === orgId && row.userId !== userId);
          if (lastIn.some(hasOthers)) {
            return conflict(
              "This person is the last owner of an organization with other members. Make someone else its owner first.",
            );
          }
          // Their rows go with the account, and nobody would know any more what to stop. No new one
          // starts while the account is locked.
          const [sandbox] = await tx
            .select({ id: sandboxInstances.id })
            .from(sandboxInstances)
            .where(and(eq(sandboxInstances.requestedByUserId, userId), isActiveSandbox))
            .limit(1);
          if (sandbox) {
            return conflict("This person still has active sandboxes. Stop them first.");
          }

          const ended = await deleteCredentials(tx, userId);
          await lockNamed(tx, userId, NAMED_IN_ORG);
          const handedOver = await handOver(
            tx,
            userId,
            memberships.map(({ orgId }) => orgId),
          );
          // Read before the account goes, which takes the links with it.
          const linked = await tx
            .select({
              orgId: environmentLinks.orgId,
              environmentId: environmentLinks.environmentId,
              endpointKey: environmentLinks.endpointKey,
            })
            .from(environmentLinks)
            .where(ownLinks);
          for (const { endpointKey } of linked) await releaseTunnel(tx, endpointKey);
          const lostGrants = or(grantsTo(userId), ...linked.map(grantsOf));
          await tx
            .select({ id: environmentGrants.id })
            .from(environmentGrants)
            .where(
              or(
                eq(environmentGrants.grantedByUserId, userId),
                and(lostGrants, isNull(environmentGrants.revokedAt)),
              ),
            )
            .orderBy(asc(environmentGrants.id))
            .for("update");
          await EnvironmentLinks.revokeGrants(tx, lostGrants);
          await lockNamed(tx, userId, [
            [
              sharedThreadSnapshots,
              sharedThreadSnapshots.id,
              [sharedThreadSnapshots.createdByUserId],
            ],
          ]);
          await SharedThreads.revokeLinksOf(tx, userId);
          await Handoffs.deleteOfAccount(tx, userId);
          const reason = "Its only member was deleted.";
          for (const { orgId } of lastIn) {
            await tx
              .update(organization)
              .set({
                suspendedAt: sql`coalesce(${organization.suspendedAt}, ${CloudDb.utcNow})`,
                suspendedReason: reason,
              })
              .where(eq(organization.id, orgId));
          }
          const departed = await EnvironmentSessions.queueDeparture(tx, {
            userId,
            reason: "user.deleted",
          });
          const isTheirBudget = and(
            eq(orgBudgets.scopeType, "user"),
            eq(orgBudgets.scopeId, userId),
          );
          await tx
            .select({ id: orgBudgets.id })
            .from(orgBudgets)
            .where(or(isTheirBudget, eq(orgBudgets.createdByUserId, userId)))
            .orderBy(asc(orgBudgets.id))
            .for("update");
          await tx.delete(orgBudgets).where(isTheirBudget);
          await lockNamed(tx, userId, NAMED_IN_WORK);
          const cancelled = await cancelDispatchesOf(tx, userId);
          await tx.delete(user).where(eq(user.id, userId));

          const by = { actorUserId: caller.principal.userId, headers: caller.headers };
          for (const { orgId } of lastIn) {
            await recordAudit(tx, {
              ...by,
              action: "organization.suspended",
              orgId,
              targetType: "organization",
              targetId: orgId,
              metadata: { reason },
            });
          }
          await recordAudit(tx, {
            ...by,
            action: "user.deleted",
            targetType: "user",
            targetId: userId,
            metadata: {
              email: target.email,
              suspendedOrgIds: lastIn.map(({ orgId }) => orgId),
              unlinkedEnvironments: linked.length,
              ...ended,
            },
          });
          await auditHandOver(tx, userId, handedOver, by);
          await auditCancelled(tx, cancelled, by);
          return departed;
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ ...departure, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),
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
              return conflict("You cannot demote yourself.");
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
        const departure = yield* transaction("admin-ban-user", async (tx) => {
          await lockSuperadmins(tx);
          const orgIds = await selectOrgIdsOf(tx, userId);
          await lockHandOver(tx, userId, orgIds);
          await lockMembers(tx, orgIds);
          const allowed = await lockSuperadmin(tx, caller);
          if (isForbidden(allowed)) return allowed;
          const target = await findUser(tx, userId);
          if (!target) return notFound("User");
          if (userId === caller.principal.userId) {
            return conflict("You cannot ban yourself.");
          }
          if (
            instanceRoleOf(target.role) === "superadmin" &&
            (await isLastSuperadmin(tx, userId))
          ) {
            return lastSuperadmin();
          }
          const ended = await banAccount(tx, userId, reason ?? null);
          const handedOver = await handOver(tx, userId, orgIds);
          const departed = await EnvironmentSessions.queueDeparture(tx, {
            userId,
            reason: "user.banned",
          });
          const cancelled = await cancelDispatchesOf(tx, userId);
          const by = { actorUserId: caller.principal.userId, headers: caller.headers };
          await recordAudit(tx, {
            ...by,
            action: "user.banned",
            targetType: "user",
            targetId: userId,
            metadata: { reason: reason ?? null, ...ended },
          });
          await auditHandOver(tx, userId, handedOver, by);
          await auditCancelled(tx, cancelled, by);
          return departed;
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ ...departure, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),
      unbanUser: Effect.fn("AdminService.unbanUser")(function* (caller, userId) {
        yield* requireSuperadmin(caller);
        yield* transaction("admin-unban-user", async (tx) => {
          await lockSuperadmins(tx);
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
        const queued = yield* transaction("admin-revoke-sessions", async (tx) => {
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
          return EnvironmentSessions.queueRevocationsEverywhere(tx, {
            actorUserId: userId,
            ownMachines: true,
            reason: "user.sessions_revoked",
          });
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ queued, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),

      listEnvironments: Effect.fn("AdminService.listEnvironments")(function* (caller, query) {
        const scope = yield* resolveScope(caller, query.orgId);
        return yield* db.run("admin-list-environments", async (tx) => {
          const listed = await selectEnvironments(
            tx,
            scope,
            and(
              query.includeRevoked ? undefined : isNull(environmentLinks.revokedAt),
              query.ownershipMode === undefined
                ? undefined
                : eq(environmentLinks.ownershipMode, query.ownershipMode),
            ),
          );
          return query.policyCompliance === undefined
            ? listed
            : listed.filter(({ policyCompliance }) => policyCompliance === query.policyCompliance);
        });
      }),
      updateOwnership: Effect.fn("AdminService.updateOwnership")(function* (caller, target, input) {
        const { orgId, environmentId } = target;
        if (input.ownershipMode === undefined && input.ownerUserId === undefined) {
          return yield* invalid("Choose an ownership mode or a new owner.");
        }
        yield* requireOrg(caller, orgId);
        const { environment, queued } = yield* transaction("admin-update-ownership", async (tx) => {
          await lockCustody(tx, [orgId]);
          await EnvironmentLinks.lockLinking(tx, environmentId);
          const [link, ...others] = await tx
            .select()
            .from(environmentLinks)
            .where(and(linksOf(target), isNull(environmentLinks.revokedAt)))
            .orderBy(asc(environmentLinks.id))
            .for("update");
          const suspended = await lockActiveOrg(tx, orgId);
          if (suspended) return suspended;
          const { ownerUserId = link?.ownerUserId, ownershipMode = link?.ownershipMode } = input;
          const people = [link?.ownerUserId, ownerUserId].filter((id) => id !== undefined);
          await lockMemberships(tx, orgId, [caller.principal.userId, ...people]);
          const current = await lockCaller(tx, caller, managesOrg(orgId));
          if (isForbidden(current)) return current;
          if (!link || ownerUserId === undefined) return notFound("Environment");
          if (others.length > 0) {
            return conflict(
              "Several machines are linked under this id. Unlink it and link one again.",
            );
          }
          const members = await tx
            .select({ userId: member.userId, role: member.role, active: isActiveUser })
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(and(eq(member.organizationId, orgId), inArray(member.userId, people)));
          const previous = members.find(({ userId }) => userId === link.ownerUserId);
          // A machine whose owner left works no more.
          if (!previous) return notFound("Environment");
          if (isOwner(previous) && !managesOwners(orgId)(current.principal)) {
            return new CabriCodeForbiddenError({
              detail: "Only an owner can change who owns an owner's machine.",
            });
          }
          const moves = ownerUserId !== link.ownerUserId;
          if (moves) {
            const next = members.find(({ userId }) => userId === ownerUserId);
            if (!next) return notFound("Member");
            const role = highestOrgRole(next.role);
            if (!next.active || (role !== "owner" && role !== "admin")) {
              return invalid("The new owner has to be an active owner or admin.");
            }
            if (ownerUserId === current.principal.userId) {
              return new CabriCodeForbiddenError({
                detail: "You cannot make yourself the owner of someone else's machine.",
              });
            }
            const [taken] = await tx
              .select({ id: environmentLinks.id })
              .from(environmentLinks)
              .where(
                and(
                  EnvironmentLinks.forOwner(ownerUserId, environmentId),
                  isNull(environmentLinks.revokedAt),
                ),
              );
            if (taken) return conflict("They have a machine linked under this id already.");
            await EnvironmentLinks.changeOwner(tx, link.id, ownerUserId);
          }
          const changes = moves || ownershipMode !== link.ownershipMode;
          if (changes) {
            await tx
              .update(environmentLinks)
              .set({ ownershipMode, updatedAt: sql`now()` })
              .where(eq(environmentLinks.id, link.id));
          }
          const queued = await EnvironmentSessions.queueRevocations(tx, {
            hosts: moves && link.managedTunnelsEnabled ? [link] : [],
            actorUserId: link.ownerUserId,
            reason: "environment.ownership_updated",
          });
          if (changes) {
            await recordAudit(tx, {
              action: "environment.ownership_updated",
              orgId,
              actorUserId: current.principal.userId,
              targetType: "environment",
              targetId: environmentId,
              metadata: {
                previousOwnershipMode: link.ownershipMode,
                ownershipMode,
                previousOwnerUserId: link.ownerUserId,
                ownerUserId,
              },
              headers: caller.headers,
            });
          }
          const [environment] = await selectEnvironments(
            tx,
            [orgId],
            eq(environmentLinks.id, link.id),
          );
          return { environment: environment!, queued };
        });
        yield* sessions.deliver({ queued, ...by(caller) });
        return environment;
      }, EnvironmentSessions.finishAfterHangup),
      unlinkEnvironment: Effect.fn("AdminService.unlinkEnvironment")(function* (
        { principal, headers },
        environmentId,
      ) {
        const unlinked = yield* links.unlinkManaged({
          environmentId,
          actorUserId: principal.userId,
          managedOrgIds: async (tx) => {
            const now = await loadAdminPrincipal(tx, principal.userId, principal.signIn);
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
            .select({ grant: environmentGrants, teamName: teams.name })
            .from(environmentGrants)
            .leftJoin(
              teams,
              and(
                eq(environmentGrants.subjectType, "team"),
                sql`${teams.id}::text = ${environmentGrants.subjectId}`,
              ),
            )
            .where(and(grantsOf(target), isActiveGrant))
            .orderBy(asc(environmentGrants.createdAt), asc(environmentGrants.id));
          return rows.map(({ grant, teamName }) => toGrant(grant, teamName));
        });
      }),
      createGrant: Effect.fn("AdminService.createGrant")(function* (caller, target, input) {
        const { orgId, environmentId } = target;
        const { subjectType, accessLevel, expiresInHours = null } = input;
        yield* requireOrg(caller, orgId);
        const outcome = yield* transaction("admin-create-grant", async (tx) => {
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`${orgId} ${environmentId}`}, 3))`,
          );
          // Waits for an unlink under way, which would miss the new grant.
          const [link, ...others] = await selectMachines(tx, target).for("share");
          if (!link) return notFound("Environment");
          const suspended = await lockActiveOrg(tx, orgId);
          // And for the removal of a member, or a change of the team.
          await lockMemberships(tx, orgId, [
            caller.principal.userId,
            link.ownerUserId,
            input.subjectId,
          ]);
          const team =
            subjectType === "team"
              ? await lockTeam(tx, { orgId, teamId: input.subjectId }, "share")
              : null;
          const current = await lockCaller(tx, caller, managesOrg(orgId));
          if (isForbidden(current)) return current;
          if (team === undefined) return notFound("Team");
          // As it is stored: a uuid can be written in more than one way.
          const subjectId = team?.id ?? input.subjectId;
          if (suspended) return suspended;
          const { defaultGrantMaxHours: maxHours, enforceSandboxOnlySharing } =
            await loadOrgSettings(tx, orgId);
          if (enforceSandboxOnlySharing && accessLevel !== "connect") {
            return new CabriCodeForbiddenError({
              detail:
                "This organization allows sandbox-only sharing: nobody can be given operate or admin access to a machine. Ask them to launch a sandbox of their own, or grant connect, which is read-only.",
            });
          }
          if (maxHours !== null && (expiresInHours ?? Infinity) > maxHours) {
            return new CabriCodeForbiddenError({
              detail: `Access in this organization has to expire within ${maxHours} ${maxHours === 1 ? "hour" : "hours"}. Choose a shorter duration.`,
            });
          }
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
            return conflict(
              "Several machines are linked under this id. Unlink it and link one again.",
            );
          }
          const { userId } = current.principal;
          if (
            roles.get(link.ownerUserId)?.has("owner") &&
            !managesOwners(orgId)(current.principal)
          ) {
            return new CabriCodeForbiddenError({
              detail: "Only an owner can grant access to an owner's machine.",
            });
          }
          const reachesCaller =
            subjectType === "user"
              ? subjectId === userId
              : team
                ? await isInTeam(tx, team.id, userId)
                : roles.get(userId)?.has(subjectId);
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
              expiresAt:
                expiresInHours === null
                  ? null
                  : sql`now() + make_interval(hours => ${expiresInHours}::int)`,
            })
            .returning();
          const queued = await EnvironmentSessions.queueRevocations(tx, {
            hosts: replaced ? await EnvironmentSessions.selectHosts(tx, linksOf(target)) : [],
            ...actorOf(input),
            reason: "grant.replaced",
          });
          const cancelled = replaced ? await cancelRefusedDispatches(tx, target) : [];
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
              expiresAt: created!.expiresAt?.toISOString() ?? null,
              ...(replaced && { replacedAccessLevel: replaced.accessLevel }),
            },
            headers: caller.headers,
          });
          await auditCancelled(tx, cancelled, {
            actorUserId: caller.principal.userId,
            headers: caller.headers,
          });
          return { grant: toGrant(created!, team?.name), queued };
        });
        yield* sessions.deliver({ queued: outcome.queued, ...by(caller) });
        return outcome.grant;
      }, EnvironmentSessions.finishAfterHangup),
      revokeGrant: Effect.fn("AdminService.revokeGrant")(function* (caller, target) {
        const { orgId, environmentId, grantId } = target;
        yield* requireGrants(caller, target);
        const queued = yield* transaction("admin-revoke-grant", async (tx) => {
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
          const ending = await EnvironmentSessions.queueRevocations(tx, {
            hosts: await EnvironmentSessions.selectHosts(tx, linksOf(target)),
            ...actorOf(revoked),
            reason: "grant.revoked",
          });
          const cancelled = await cancelRefusedDispatches(tx, target);
          const by = { actorUserId: caller.principal.userId, headers: caller.headers };
          await recordAudit(tx, {
            ...by,
            action: "grant.revoked",
            orgId,
            targetType: "environment",
            targetId: environmentId,
            metadata: {
              grantId,
              subjectType: revoked.subjectType,
              subjectId: revoked.subjectId,
              accessLevel: revoked.accessLevel,
            },
          });
          await auditCancelled(tx, cancelled, by);
          return ending;
        });
        yield* sessions.deliver({ queued, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),

      listAuditLogs: Effect.fn("AdminService.listAuditLogs")(function* (caller, query) {
        const match = yield* matchAuditLogs(caller, query);
        const limit = query.limit ?? DEFAULT_PAGE_SIZE;
        const after =
          query.cursor === undefined ? undefined : yield* decodeCursor(InstantCursor, query.cursor);
        const rows = yield* db.run("admin-list-audit-logs", (tx) =>
          selectAuditLogs(
            tx,
            and(
              match,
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

      exportAuditLogs: Effect.fn("AdminService.exportAuditLogs")(function* (caller, query) {
        const match = yield* matchAuditLogs(caller, query);
        const rows = yield* db.run("admin-export-audit-logs", (tx) =>
          selectAuditLogs(tx, match, CABRICODE_AUDIT_EXPORT_MAX_ROWS + 1),
        );
        return {
          items: rows.slice(0, CABRICODE_AUDIT_EXPORT_MAX_ROWS),
          truncated: rows.length > CABRICODE_AUDIT_EXPORT_MAX_ROWS,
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
            const found = await SharedThreads.findUnrevoked(tx, snapshotId);
            if (!found || !managesOrg(found.orgId)(caller.principal)) {
              return SharedThreads.notFound();
            }
            const current = await lockManager(tx, caller, found.orgId);
            if (isForbidden(current)) return current;
            const row = await SharedThreads.lockUnrevoked(tx, snapshotId);
            if (!row) return SharedThreads.notFound();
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

type NamedRows = readonly [table: PgTable, id: PgColumn, people: ReadonlyArray<PgColumn>];
/** What names an account it does not belong to, in the lock order of TRD.md. */
const NAMED_IN_ORG: ReadonlyArray<NamedRows> = [
  [orgSettings, orgSettings.orgId, [orgSettings.updatedByUserId]],
  [orgPolicies, orgPolicies.orgId, [orgPolicies.updatedByUserId]],
  [orgPolicyKeys, orgPolicyKeys.id, [orgPolicyKeys.createdByUserId]],
  [orgMcpServers, orgMcpServers.id, [orgMcpServers.createdByUserId]],
  [orgThemes, orgThemes.id, [orgThemes.createdByUserId]],
  [orgSkills, orgSkills.id, [orgSkills.createdByUserId, orgSkills.updatedByUserId]],
];
const NAMED_IN_WORK: ReadonlyArray<NamedRows> = [
  [sandboxTemplates, sandboxTemplates.id, [sandboxTemplates.createdByUserId]],
  [issues, issues.id, [issues.authorUserId]],
  [issueDispatchRules, issueDispatchRules.id, [issueDispatchRules.createdByUserId]],
  [issueDispatches, issueDispatches.id, [issueDispatches.requestedByUserId]],
  [chatOpsEndpoints, chatOpsEndpoints.id, [chatOpsEndpoints.createdByUserId]],
  [webhooks, webhooks.id, [webhooks.createdByUserId]],
];

/**
 * Before an account is deleted, which takes its name out of these rows in whatever order the
 * database finds them, and would deadlock with whoever locks several of them.
 */
const lockNamed = async (
  tx: CloudDb.CloudDatabase,
  userId: string,
  rows: ReadonlyArray<NamedRows>,
) => {
  for (const [table, id, people] of rows) {
    await tx
      .select({ id })
      .from(table)
      .where(or(...people.map((person) => eq(person, userId))))
      .orderBy(asc(id))
      .for("no key update");
  }
};

const by = ({ principal, headers }: AdminCaller) => ({ endedByUserId: principal.userId, headers });

const isInTeam = async (tx: CloudDb.CloudDatabase, teamId: string, userId: string) => {
  const held = await tx
    .select({ userId: teamMembers.userId })
    .from(teamMembers)
    .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)));
  return held.length > 0;
};

const isForOwner = (row: { readonly role: string | null }) =>
  parseRoles(row.role ?? "").has("owner");

const linksOf = ({ orgId, environmentId }: GrantTarget) =>
  and(eq(environmentLinks.orgId, orgId), eq(environmentLinks.environmentId, environmentId));

const passwordAccount = (userId: string, password: string) => ({
  id: NodeCrypto.randomUUID(),
  accountId: userId,
  providerId: PASSWORD_PROVIDER,
  userId,
  password,
  updatedAt: CloudDb.utcNow,
});

const isInstantText = Schema.is(InstantText);
/** Postgres refuses dates that do not exist, or that lie beyond its calendar. */
const parseInstant = (text: string | undefined) => {
  if (text === undefined) return Effect.undefined;
  const instant = DateTime.make(text).pipe(Option.map(DateTime.formatIso), Option.getOrNull);
  return isInstantText(instant)
    ? Effect.succeed(instant)
    : Effect.fail(invalid("`since` and `until` have to be ISO 8601 times."));
};

const parseAddress = (email: string) => {
  const address = email.toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)
    ? Effect.succeed(address)
    : Effect.fail(invalid("The email address is not valid."));
};

/** The org to suspend or bring back, locked until the transaction ends. */
const lockSuspension = async (tx: CloudDb.CloudDatabase, caller: AdminCaller, orgId: string) => {
  await lockSuperadmins(tx);
  const [org] = await tx
    .select({ suspendedAt: organization.suspendedAt })
    .from(organization)
    .where(eq(organization.id, orgId))
    // `update` would also wait for everyone who stores a row that refers to the org.
    .for("no key update");
  const allowed = await lockSuperadmin(tx, caller);
  if (isForbidden(allowed)) return allowed;
  return org ?? notFound("Organization");
};

const lastSuperadmin = () => conflict("This server needs at least one superadmin.");

const grantsOf = ({
  orgId,
  environmentId,
}: {
  readonly orgId: string;
  readonly environmentId: string;
}) => and(eq(environmentGrants.orgId, orgId), eq(environmentGrants.environmentId, environmentId));
