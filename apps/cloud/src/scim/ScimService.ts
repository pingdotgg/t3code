// oxlint-disable effecttsgo/node-builtin-import -- makes ids inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import {
  CABRICODE_SCIM_TOKEN_PREFIX,
  type CabriCodeSsoMappedRole,
} from "@t3tools/contracts/cabricodeAdmin";
import type { CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import { and, asc, count, eq, inArray, isNull, ne, or, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { hashAdminToken, instanceRoleOf } from "../admin/AdminAuth.ts";
import { isLastSuperadmin, lockMemberships, lockSuperadmins } from "../admin/guards.ts";
import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { deleteCredentials } from "../auth/credentials.ts";
import {
  addMember,
  auditHandOver,
  banAccount,
  changeRoles,
  endMembership,
  handOver,
  isLastOwner,
  type LockedMember,
  lockHandOver,
  lockMembers,
  selectOrgIdsOf,
} from "../auth/memberships.ts";
import {
  createOrganization,
  highestOrgRole,
  holdsRole,
  isActiveUser,
} from "../auth/organizations.ts";
import { domainClaim } from "../auth/sso.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import { auditCancelled, cancelDispatchesOf } from "../issues/dispatches.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { Uuid } from "../persistence/paging.ts";
import {
  scimDeactivations,
  scimGroupMembers,
  scimGroups,
  scimIdentities,
  scimTokens,
} from "../persistence/schema.ts";
import {
  changeGroup,
  GROUP_ROLE_SCHEMA,
  GROUP_SCHEMA,
  type GroupState,
  invalidValue,
  isScimError,
  isStorable,
  NEW_GROUP,
  notFound,
  type Operation,
  type Page,
  readUserChanges,
  ScimError,
  scimBaseUrl,
  splitName,
  USER_SCHEMA,
  type UserChanges,
} from "./protocol.ts";

/** An identity provider, by the token it sent. Without an org it provisions the whole instance. */
export interface ScimCaller {
  readonly tokenId: string;
  readonly orgId: string | null;
  readonly headers: AuditHeaders;
}

export const USER_FILTERS = ["userName", "externalId", "emails.value", "id"] as const;
export const GROUP_FILTERS = ["displayName", "externalId", "id"] as const;

interface Listed {
  readonly totalResults: number;
  readonly resources: ReadonlyArray<ScimResource>;
}
export interface ScimResource {
  readonly id: string;
  readonly meta: { readonly location: string };
}
interface ListInput<Name extends string> {
  readonly page: Page;
  readonly filter: { readonly name: Name; readonly value: string } | undefined;
}
type Answer<A> = Effect.Effect<A, ScimError>;
type Operations = ReadonlyArray<Operation>;

/** Provisioning by a directory. TRD.md, "SCIM provisioning", has the rules. */
export class ScimService extends Context.Service<
  ScimService,
  {
    readonly authenticate: (token: string, headers: AuditHeaders) => Answer<ScimCaller>;

    readonly listUsers: (
      caller: ScimCaller,
      input: ListInput<(typeof USER_FILTERS)[number]>,
    ) => Answer<Listed>;
    readonly getUser: (caller: ScimCaller, userId: string) => Answer<ScimResource>;
    readonly createUser: (caller: ScimCaller, operations: Operations) => Answer<ScimResource>;
    readonly updateUser: (
      caller: ScimCaller,
      userId: string,
      operations: Operations,
    ) => Answer<ScimResource>;
    readonly deleteUser: (caller: ScimCaller, userId: string) => Answer<void>;

    readonly listGroups: (
      caller: ScimCaller,
      input: ListInput<(typeof GROUP_FILTERS)[number]> & { readonly withMembers: boolean },
    ) => Answer<Listed>;
    readonly getGroup: (
      caller: ScimCaller,
      groupId: string,
      options: { readonly withMembers: boolean },
    ) => Answer<ScimResource>;
    readonly createGroup: (caller: ScimCaller, operations: Operations) => Answer<ScimResource>;
    readonly updateGroup: (
      caller: ScimCaller,
      groupId: string,
      operations: Operations,
    ) => Answer<ScimResource>;
    readonly deleteGroup: (caller: ScimCaller, groupId: string) => Answer<void>;
  }
>()("@cabricode/cloud/scim/ScimService") {}

/** Marks the bans that a directory may lift again. */
const DEPROVISIONED = "Deprovisioned via SCIM";

const isUuid = Schema.is(Uuid);
const forbidden = (detail: string) => new ScimError({ status: 403, detail });
/** Whoever holds an org's token may be an admin, who manages everyone but the owners. */
const ownersOnly = () => forbidden("Only an owner can manage the organization's owners.");
const conflict = (detail: string) => new ScimError({ status: 409, detail });
const taken = (detail: string) => new ScimError({ status: 409, scimType: "uniqueness", detail });

const answer = <A>(effect: Effect.Effect<A, CloudDb.CloudDbError>): Answer<A> =>
  effect.pipe(
    Effect.catch((error) => {
      // Thrown inside a transaction, which rolls it back.
      if (isScimError(error.cause)) return Effect.fail(error.cause);
      if (CloudDb.isUniqueViolation(error.cause)) {
        return Effect.fail(taken("Something else already has this name."));
      }
      return Effect.logError(error).pipe(
        Effect.andThen(Effect.fail(new ScimError({ status: 500, detail: "The server failed." }))),
      );
    }),
  );

// Users

const memberOf = (match: SQL) =>
  sql`exists (select 1 from ${member} where ${member.userId} = ${user.id} and ${match})`;
const deactivatedIn = (match: SQL) =>
  sql`exists (select 1 from ${scimDeactivations} where ${scimDeactivations.userId} = ${user.id} and ${match})`;

/** What a directory sees of accounts. For an org's, only those it has or had in the org exist. */
const userView = ({ orgId }: ScimCaller) => {
  const isMember = orgId === null ? sql`true` : memberOf(eq(member.organizationId, orgId));
  /** For the instance's directory, by any org's. */
  const isDeactivated = deactivatedIn(
    orgId === null ? sql`true` : eq(scimDeactivations.orgId, orgId),
  );
  const isOwner =
    orgId === null
      ? sql`false`
      : memberOf(and(eq(member.organizationId, orgId), holdsRole(member.role, "owner"))!);
  /** Such an account is not the org's to rename, or to move to an address of its choice. */
  const isShared =
    orgId === null
      ? sql`false`
      : sql`(${holdsRole(user.role, "superadmin")} is true
          or ${memberOf(ne(member.organizationId, orgId))}
          or ${deactivatedIn(ne(scimDeactivations.orgId, orgId))})`;
  const externalId = sql<
    string | null
  >`case when not ${isShared} then ${scimIdentities.externalId} end`;
  return {
    visible: or(isMember, isDeactivated)!,
    externalId,
    columns: {
      id: user.id,
      name: user.name,
      email: user.email,
      role: user.role,
      banReason: user.banReason,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
      externalId,
      isMember: sql<boolean>`${isMember}`,
      isDeactivated: sql<boolean>`${isDeactivated}`,
      isShared: sql<boolean>`${isShared}`,
      /** Of the token's org. */
      isOwner: sql<boolean>`${isOwner}`,
      isUsable: sql<boolean>`${isActiveUser} is true`,
    },
  };
};

const selectUsers = (db: CloudDb.CloudDatabase, caller: ScimCaller, match?: SQL) => {
  const { visible, columns } = userView(caller);
  return db
    .select(columns)
    .from(user)
    .leftJoin(scimIdentities, eq(scimIdentities.userId, user.id))
    .where(and(visible, match));
};
type UserRow = Awaited<ReturnType<typeof selectUsers>>[number];
const isActive = (row: UserRow) => row.isMember && row.isUsable;

const findUser = async (db: CloudDb.CloudDatabase, caller: ScimCaller, userId: string) => {
  const [found] = isStorable(userId) ? await selectUsers(db, caller, eq(user.id, userId)) : [];
  if (!found) throw notFound("User");
  return found;
};

const audit = (
  tx: CloudDb.CloudDatabase,
  { tokenId, orgId, headers }: ScimCaller,
  event: {
    readonly action: `scim.${string}`;
    readonly orgId?: string;
    readonly targetType: "user" | "scim_group";
    readonly targetId: string;
    readonly metadata: Readonly<Record<string, unknown>>;
  },
) =>
  recordAudit(tx, {
    orgId,
    actorUserId: null,
    headers,
    ...event,
    metadata: { ...event.metadata, scimTokenId: tokenId },
  });

/** For changes of a membership, which have entries of their own in the audit log. */
const changedBy = ({ tokenId, headers }: ScimCaller) => ({
  actorUserId: null,
  headers,
  metadata: { source: "scim", scimTokenId: tokenId },
});

const saveExternalId = async (
  tx: CloudDb.CloudDatabase,
  userId: string,
  externalId: string | null | undefined,
) => {
  if (externalId === undefined) return;
  await tx
    .insert(scimIdentities)
    .values({ userId, externalId })
    .onConflictDoUpdate({
      target: scimIdentities.userId,
      set: { externalId, updatedAt: sql`now()` },
    });
};

/** Keeps the org from being suspended until the transaction ends. */
const lockOrg = async (tx: CloudDb.CloudDatabase, orgId: string) => {
  const [active] = await tx
    .select({ id: organization.id })
    .from(organization)
    .where(and(eq(organization.id, orgId), isNull(organization.suspendedAt)))
    .for("share");
  if (!active) throw forbidden("The organization is suspended.");
};

type Departure = Pick<
  Parameters<EnvironmentSessions.EnvironmentSessions["Service"]["deliver"]>[0],
  "queued" | "closing"
>;
const NOTHING_ENDED: Departure = { queued: [] };

/**
 * Ends the access of an account that is locked, as are the `members` of the orgs it leaves. An
 * org's directory takes it out of the org, and bans it only when no other org has it.
 */
const deprovision = async (
  tx: CloudDb.CloudDatabase,
  caller: ScimCaller,
  target: UserRow,
  members: ReadonlyArray<LockedMember>,
): Promise<Departure> => {
  const { orgId } = caller;
  const userId = target.id;
  if (target.isOwner) throw ownersOnly();
  if (instanceRoleOf(target.role) === "superadmin") {
    if (orgId !== null) throw forbidden("Only an instance-wide token can deactivate a superadmin.");
    if (await isLastSuperadmin(tx, userId)) {
      throw conflict("This is the last superadmin who can sign in.");
    }
  }
  const memberships = members.filter((row) => row.userId === userId);
  // The lock on the account keeps them from joining another org from here on.
  const current = await tx
    .select({ orgId: member.organizationId })
    .from(member)
    .where(eq(member.userId, userId));
  const isCovered = ({ orgId: id }: { readonly orgId: string }) =>
    memberships.some((row) => row.orgId === id) || (orgId !== null && id !== orgId);
  if (!current.every(isCovered)) {
    throw conflict("This person's organizations just changed. Try again.");
  }
  const leavesNobody = (row: LockedMember) =>
    isLastOwner(members, row) &&
    // Someone banned stays the owner of an org they have to themselves.
    members.some((other) => other.orgId === row.orgId && other.userId !== userId);
  if (memberships.some(leavesNobody)) {
    throw conflict("This is the last owner of an organization. Make someone else its owner first.");
  }

  const bans =
    orgId === null
      ? // One that an administrator decided on stays theirs to lift.
        target.isUsable || target.banReason === DEPROVISIONED
      : target.isUsable && !current.some((membership) => membership.orgId !== orgId);
  const ended = bans ? await banAccount(tx, userId, DEPROVISIONED) : {};
  let departure: Departure | undefined;
  if (orgId === null) {
    const handedOver = await handOver(
      tx,
      userId,
      memberships.map((row) => row.orgId),
    );
    departure = await EnvironmentSessions.queueDeparture(tx, {
      userId,
      reason: "scim.user_deprovisioned",
    });
    const cancelled = await cancelDispatchesOf(tx, userId);
    await auditHandOver(tx, userId, handedOver, changedBy(caller));
    await auditCancelled(tx, cancelled, changedBy(caller));
    // The instance's directory decided for every org's.
    await tx.delete(scimDeactivations).where(eq(scimDeactivations.userId, userId));
  } else {
    for (const membership of memberships) {
      departure = await endMembership(tx, membership, {
        ...changedBy(caller),
        action: "member.removed",
      });
    }
  }
  await audit(tx, caller, {
    action: "scim.user_deprovisioned",
    targetType: "user",
    targetId: userId,
    metadata: { email: target.email, banned: bans, ...ended },
  });
  // Covers more than leaving the org did.
  return departure === undefined || (bans && orgId !== null)
    ? EnvironmentSessions.queueDeparture(tx, { userId, reason: "scim.user_deprovisioned" })
    : departure;
};

/** Undoes `deprovision`. A ban that someone else decided on stays. */
const reactivate = async (tx: CloudDb.CloudDatabase, caller: ScimCaller, target: UserRow) => {
  const { orgId } = caller;
  const userId = target.id;
  if (!target.isUsable) {
    if (target.banReason !== DEPROVISIONED || (orgId !== null && !target.isDeactivated)) {
      throw forbidden("An administrator of this server disabled the account.");
    }
    await tx
      .update(user)
      .set({ banned: false, banReason: null, banExpires: null })
      .where(eq(user.id, userId));
  }
  if (orgId !== null) {
    await tx
      .delete(scimDeactivations)
      .where(and(eq(scimDeactivations.orgId, orgId), eq(scimDeactivations.userId, userId)));
    await addMember(tx, { orgId, userId, role: "member" }, changedBy(caller));
  }
  await audit(tx, caller, {
    action: "scim.user_reactivated",
    targetType: "user",
    targetId: userId,
    metadata: { email: target.email },
  });
};

const orgIdsAround = async (tx: CloudDb.CloudDatabase, { orgId }: ScimCaller, userId: string) =>
  orgId === null ? selectOrgIdsOf(tx, userId) : [orgId];

/** Whose memberships a deactivation through this token looks at or ends. */
const lockMembersAround = async (tx: CloudDb.CloudDatabase, caller: ScimCaller, userId: string) => {
  return lockMembers(tx, await orgIdsAround(tx, caller, userId));
};

/** Takes the locks in the order of TRD.md, and returns the account as it is once it has them. */
const lockUser = async (
  tx: CloudDb.CloudDatabase,
  caller: ScimCaller,
  userId: string,
  { endsAccess, changesAccess }: { readonly endsAccess: boolean; readonly changesAccess: boolean },
) => {
  if (changesAccess) await lockSuperadmins(tx);
  if (endsAccess) await lockHandOver(tx, userId, await orgIdsAround(tx, caller, userId));
  if (caller.orgId !== null) await lockOrg(tx, caller.orgId);
  // Nobody whom this token does not reach is locked, or could be told apart by the wait.
  await findUser(tx, caller, userId);
  const members = endsAccess ? await lockMembersAround(tx, caller, userId) : [];
  // Nobody may make them an owner before the change to them is through.
  if (!endsAccess && caller.orgId !== null) await lockMemberships(tx, caller.orgId, [userId]);
  await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("update");
  return { target: await findUser(tx, caller, userId), members };
};

/**
 * What changed, for the audit log once every other lock is taken. An address decides who signs in
 * and which invitations are theirs, so a new one ends all that the old one signed in with. Pass
 * `renamed` on to `queueRevocationsEverywhere`.
 */
const saveProfile = async (
  tx: CloudDb.CloudDatabase,
  caller: ScimCaller,
  target: UserRow,
  { rename, userName, externalId }: UserChanges,
) => {
  const next = {
    name: rename?.(target.name) ?? target.name,
    email: userName ?? target.email,
    externalId: externalId === undefined ? target.externalId : externalId,
  };
  const changed = (["name", "email", "externalId"] as const).filter(
    (field) => next[field] !== target[field],
  );
  if (changed.length === 0) return undefined;
  if (target.isOwner) throw ownersOnly();
  if (target.isShared) return undefined;
  const renamed = changed.includes("email");
  if (renamed && caller.orgId !== null) {
    const { authorized } = await domainClaim(tx, next.email, caller.orgId);
    if (!authorized) {
      throw forbidden(
        "Only an address in a domain of this organization's single sign-on provider can be set.",
      );
    }
  }
  const { externalId: _, ...profile } = next;
  await tx
    .update(user)
    .set({
      ...profile,
      updatedAt: CloudDb.utcNow,
      // The directory vouches for the address, as when it created the account.
      ...(renamed && { emailVerified: true }),
    })
    .where(eq(user.id, target.id));
  if (changed.includes("externalId")) await saveExternalId(tx, target.id, next.externalId);
  const ended = renamed ? await deleteCredentials(tx, target.id) : {};
  return {
    renamed,
    metadata: { changed, ...(renamed && { from: target.email, to: next.email }), ...ended },
  };
};

// Groups

const groupsIn = ({ orgId }: ScimCaller) =>
  orgId === null ? undefined : eq(scimGroups.orgId, orgId);

type GroupRow = typeof scimGroups.$inferSelect;
const findGroup = async (db: CloudDb.CloudDatabase, caller: ScimCaller, groupId: string) => {
  const [found] = isUuid(groupId)
    ? await db
        .select()
        .from(scimGroups)
        .where(and(eq(scimGroups.id, groupId), groupsIn(caller)))
    : [];
  if (!found) throw notFound("Group");
  return found;
};

/** Lowest first. */
const MEMBER_ROLES: ReadonlyArray<CabriCodeOrgRole> = ["viewer", "member", "admin"];
const highest = (roles: ReadonlyArray<CabriCodeOrgRole>) =>
  MEMBER_ROLES.findLast((role) => roles.includes(role));

/**
 * The role of a member whose groups changed. One that an administrator raised above what the
 * groups gave stays, and losing a group never raises anyone.
 */
const roleAfterGroups = (
  current: CabriCodeOrgRole,
  before: ReadonlyArray<CabriCodeSsoMappedRole>,
  after: ReadonlyArray<CabriCodeSsoMappedRole>,
): CabriCodeOrgRole => {
  if (current === "owner") return current;
  const wanted = highest(after);
  const wasGiven = current === (highest(before) ?? "member");
  if (wanted !== undefined) return wasGiven ? wanted : highest([current, wanted])!;
  return wasGiven && current === "admin" ? "member" : current;
};

/** The org and its members are locked, and the group is too when there is one already. */
const saveGroup = async (
  tx: CloudDb.CloudDatabase,
  caller: ScimCaller,
  members: ReadonlyArray<LockedMember>,
  { id: groupId, orgId }: Pick<GroupRow, "id" | "orgId">,
  before: GroupState,
  after: GroupState,
) => {
  const added = [...after.memberIds.difference(before.memberIds)].sort();
  const removed = [...before.memberIds.difference(after.memberIds)];
  const memberByUser = new Map(members.map((row) => [row.userId, row]));
  const joining = added.filter((userId) => !memberByUser.has(userId));
  if (joining.length > 0) {
    // All of them before the first entry in the audit log, which locks webhooks.
    const known =
      caller.orgId === null
        ? await tx
            .select({ id: user.id })
            .from(user)
            .where(and(inArray(user.id, joining), isActiveUser))
            .orderBy(asc(user.id))
            .for("no key update")
        : [];
    if (known.length < joining.length) {
      throw invalidValue("Every member of a group has to be an active user of this directory.");
    }
  }
  if (removed.length > 0) {
    await tx
      .delete(scimGroupMembers)
      .where(and(eq(scimGroupMembers.groupId, groupId), inArray(scimGroupMembers.userId, removed)));
  }
  const affected =
    before.mappedRole === after.mappedRole
      ? [...added, ...removed]
      : [...after.memberIds.union(before.memberIds)];
  const elsewhere = Map.groupBy(
    affected.length === 0
      ? []
      : await tx
          .select({ userId: scimGroupMembers.userId, role: scimGroups.mappedRole })
          .from(scimGroupMembers)
          .innerJoin(scimGroups, eq(scimGroups.id, scimGroupMembers.groupId))
          .where(
            and(
              eq(scimGroups.orgId, orgId),
              ne(scimGroups.id, groupId),
              inArray(scimGroupMembers.userId, affected),
            ),
          ),
    ({ userId }) => userId,
  );
  const rolesOf = (userId: string, state: GroupState) => [
    ...(elsewhere.get(userId) ?? []).map(({ role }) => role),
    ...(state.memberIds.has(userId) ? [state.mappedRole] : []),
  ];
  const by = changedBy(caller);
  if (added.length > 0) {
    await tx.insert(scimGroupMembers).values(added.map((userId) => ({ groupId, userId })));
  }
  const queued = await changeRoles(
    tx,
    affected.flatMap((userId) => {
      const held = memberByUser.get(userId);
      const current = held && highestOrgRole(held.role);
      if (!held || !current) return [];
      const role = roleAfterGroups(current, rolesOf(userId, before), rolesOf(userId, after));
      return role === current ? [] : [{ member: held, role }];
    }),
    by,
  );
  for (const userId of joining) {
    await addMember(tx, { orgId, userId, role: highest(rolesOf(userId, after))! }, by);
  }
  return queued;
};

const auditGroup = (
  tx: CloudDb.CloudDatabase,
  caller: ScimCaller,
  action: "created" | "updated" | "deleted",
  { id, orgId }: Pick<GroupRow, "id" | "orgId">,
  before: GroupState,
  after: GroupState,
) =>
  audit(tx, caller, {
    action: `scim.group_${action}`,
    orgId,
    targetType: "scim_group",
    targetId: id,
    metadata: {
      displayName: (action === "deleted" ? before : after).displayName,
      mappedRole: (action === "deleted" ? before : after).mappedRole,
      addedMembers: after.memberIds.difference(before.memberIds).size,
      removedMembers: before.memberIds.difference(after.memberIds).size,
    },
  });

/** Everything that decides roles in the org, and then the group with who is in it. */
const lockGroup = async (tx: CloudDb.CloudDatabase, caller: ScimCaller, groupId: string) => {
  const { orgId } = await findGroup(tx, caller, groupId);
  await lockOrg(tx, orgId);
  const members = await lockMembers(tx, [orgId]);
  const [row] = await tx.select().from(scimGroups).where(eq(scimGroups.id, groupId)).for("update");
  if (!row) throw notFound("Group");
  const held = await tx
    .select({ userId: scimGroupMembers.userId })
    .from(scimGroupMembers)
    .where(eq(scimGroupMembers.groupId, groupId));
  const state: GroupState = { ...row, memberIds: new Set(held.map(({ userId }) => userId)) };
  return { row, members, state };
};

/** The row changes at most this often, so that reading with a token stays a read. */
const lastUsedIsStale = or(
  isNull(scimTokens.lastUsedAt),
  sql`${scimTokens.lastUsedAt} < now() - interval '1 minute'`,
);

export const layer = Layer.effect(
  ScimService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const { publicOrigin } = yield* CloudConfig.CloudConfig;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const streams = yield* IssueStream.IssueStream;
    const scope = yield* Effect.scope;
    const baseUrl = scimBaseUrl(publicOrigin);

    const toUser = (row: UserRow) => {
      const { givenName, familyName } = splitName(row.name);
      return {
        schemas: [USER_SCHEMA],
        id: row.id,
        ...(row.externalId !== null && { externalId: row.externalId }),
        userName: row.email,
        displayName: row.name,
        name: { formatted: row.name, givenName, familyName },
        emails: [{ value: row.email, type: "work", primary: true }],
        active: isActive(row),
        meta: {
          resourceType: "User",
          created: row.createdAt.toISOString(),
          lastModified: row.updatedAt.toISOString(),
          location: `${baseUrl}/Users/${row.id}`,
        },
      };
    };

    const toGroups = async (
      tx: CloudDb.CloudDatabase,
      rows: ReadonlyArray<GroupRow>,
      withMembers: boolean,
    ) => {
      const members = Map.groupBy(
        withMembers && rows.length > 0
          ? await tx
              .select({ groupId: scimGroupMembers.groupId, value: user.id, display: user.name })
              .from(scimGroupMembers)
              .innerJoin(user, eq(user.id, scimGroupMembers.userId))
              .where(
                inArray(
                  scimGroupMembers.groupId,
                  rows.map(({ id }) => id),
                ),
              )
              .orderBy(asc(user.id))
          : [],
        ({ groupId }) => groupId,
      );
      return rows.map((row) => ({
        schemas: [GROUP_SCHEMA, GROUP_ROLE_SCHEMA],
        id: row.id,
        ...(row.externalId !== null && { externalId: row.externalId }),
        displayName: row.displayName,
        ...(withMembers && {
          members: (members.get(row.id) ?? []).map(({ value, display }) => ({
            value,
            display,
            type: "User",
            $ref: `${baseUrl}/Users/${value}`,
          })),
        }),
        [GROUP_ROLE_SCHEMA]: { mappedRole: row.mappedRole },
        meta: {
          resourceType: "Group",
          created: row.createdAt.toISOString(),
          lastModified: row.updatedAt.toISOString(),
          location: `${baseUrl}/Groups/${row.id}`,
        },
      }));
    };
    const readGroup = async (tx: CloudDb.CloudDatabase, caller: ScimCaller, groupId: string) =>
      (await toGroups(tx, [await findGroup(tx, caller, groupId)], true))[0]!;

    /** Tells everyone who still let the person in, once the change committed. */
    const hangUp = Effect.fnUntraced(function* (
      caller: ScimCaller,
      userId: string,
      departure: Departure,
    ) {
      yield* streams.closeStreamsOf(userId);
      yield* sessions.deliver({ ...departure, endedByUserId: null, headers: caller.headers });
    });

    return ScimService.of({
      authenticate: Effect.fn("ScimService.authenticate")(function* (token, headers) {
        const [found] = token.startsWith(CABRICODE_SCIM_TOKEN_PREFIX)
          ? yield* answer(
              db.run("find-scim-token", (tx) =>
                tx
                  .select({
                    id: scimTokens.id,
                    orgId: scimTokens.orgId,
                    stale: sql<boolean>`${lastUsedIsStale}`,
                    suspendedAt: organization.suspendedAt,
                  })
                  .from(scimTokens)
                  .leftJoin(organization, eq(organization.id, scimTokens.orgId))
                  .where(
                    and(
                      eq(scimTokens.tokenHash, hashAdminToken(token)),
                      isNull(scimTokens.revokedAt),
                    ),
                  ),
              ),
            )
          : [];
        if (!found) {
          return yield* new ScimError({
            status: 401,
            detail: "The SCIM token is missing, unknown, or revoked.",
          });
        }
        if (found.suspendedAt !== null) return yield* forbidden("The organization is suspended.");
        if (found.stale) {
          yield* db
            .run("touch-scim-token", (tx) =>
              tx
                .update(scimTokens)
                .set({ lastUsedAt: sql`now()` })
                .where(and(eq(scimTokens.id, found.id), lastUsedIsStale)),
            )
            .pipe(
              Effect.catch((error) => Effect.logWarning("Noting a token's use failed", error)),
              Effect.forkIn(scope),
            );
        }
        return { tokenId: found.id, orgId: found.orgId, headers };
      }),

      listUsers: Effect.fn("ScimService.listUsers")((caller, { page, filter }) =>
        answer(
          db.run("scim-list-users", async (tx) => {
            const { visible, externalId } = userView(caller);
            const match =
              filter &&
              {
                userName: eq(user.email, filter.value.toLowerCase()),
                "emails.value": eq(user.email, filter.value.toLowerCase()),
                externalId: sql`${externalId} = ${filter.value}`,
                id: eq(user.id, filter.value),
              }[filter.name];
            const [counted] = await tx
              .select({ total: count() })
              .from(user)
              .leftJoin(scimIdentities, eq(scimIdentities.userId, user.id))
              .where(and(visible, match));
            const rows = await selectUsers(tx, caller, match)
              .orderBy(asc(user.createdAt), asc(user.id))
              .limit(page.count)
              .offset(page.startIndex - 1);
            return { totalResults: counted!.total, resources: rows.map(toUser) };
          }),
        ),
      ),
      getUser: Effect.fn("ScimService.getUser")((caller, userId) =>
        answer(db.run("scim-get-user", (tx) => findUser(tx, caller, userId).then(toUser))),
      ),
      createUser: Effect.fn("ScimService.createUser")((caller, operations) =>
        answer(
          db.transaction("scim-create-user", async (tx) => {
            const changes = readUserChanges(operations);
            const { userName: email, active = true } = changes;
            if (email === undefined) throw invalidValue("A user needs a userName.");
            const { orgId } = caller;
            if (orgId !== null) await lockOrg(tx, orgId);
            const { claimed, authorized } =
              orgId === null
                ? { claimed: false, authorized: true }
                : await domainClaim(tx, email, orgId);
            if (claimed && !authorized) {
              throw forbidden("Another organization signs in with addresses in this domain.");
            }
            const userId = NodeCrypto.randomUUID();
            const name = changes.rename?.("") || email.split("@")[0]!;
            const created = await tx
              .insert(user)
              // Without a password: they sign in through their provider.
              .values({
                id: userId,
                name,
                email,
                // Or whoever makes the account first would share it with the address's real owner.
                emailVerified: authorized,
                role: "user",
                ...(!active && { banned: true, banReason: DEPROVISIONED }),
              })
              .onConflictDoNothing({ target: user.email })
              .returning({ id: user.id });
            if (created.length === 0) throw taken("An account with this address exists already.");
            await saveExternalId(tx, userId, changes.externalId);
            if (orgId === null) await createOrganization(tx, { name, ownerUserId: userId });
            else if (!active) await tx.insert(scimDeactivations).values({ orgId, userId });
            await audit(tx, caller, {
              action: "scim.user_provisioned",
              targetType: "user",
              targetId: userId,
              metadata: { email, active },
            });
            if (orgId !== null && active) {
              await addMember(tx, { orgId, userId, role: "member" }, changedBy(caller));
            }
            return toUser(await findUser(tx, caller, userId));
          }),
        ),
      ),
      updateUser: Effect.fn("ScimService.updateUser")(function* (caller, userId, operations) {
        const { departure, resource } = yield* answer(
          db.transaction("scim-update-user", async (tx) => {
            const changes = readUserChanges(operations);
            const { target, members } = await lockUser(tx, caller, userId, {
              changesAccess: changes.active !== undefined,
              endsAccess: changes.active === false,
            });
            const profile = await saveProfile(tx, caller, target, changes);
            let departure: Departure | undefined;
            const outranksOrgs =
              caller.orgId === null && changes.active === false && target.isDeactivated;
            if (
              (changes.active !== undefined && changes.active !== isActive(target)) ||
              outranksOrgs
            ) {
              if (changes.active) await reactivate(tx, caller, target);
              else {
                departure = await deprovision(tx, caller, target, members);
                if (caller.orgId !== null) {
                  await tx
                    .insert(scimDeactivations)
                    .values({ orgId: caller.orgId, userId })
                    .onConflictDoNothing();
                }
              }
            }
            if (profile?.renamed) {
              departure ??= {
                queued: await EnvironmentSessions.queueRevocationsEverywhere(tx, {
                  actorUserId: userId,
                  ownMachines: true,
                  reason: "scim.user_updated",
                }),
              };
            }
            if (profile) {
              await audit(tx, caller, {
                action: "scim.user_updated",
                targetType: "user",
                targetId: userId,
                metadata: profile.metadata,
              });
            }
            return { departure, resource: toUser(await findUser(tx, caller, userId)) };
          }),
        );
        if (departure) yield* hangUp(caller, userId, departure);
        return resource;
      }, EnvironmentSessions.finishAfterHangup),
      deleteUser: Effect.fn("ScimService.deleteUser")(function* (caller, userId) {
        const departure = yield* answer(
          db.transaction("scim-delete-user", async (tx) => {
            const { target, members } = await lockUser(tx, caller, userId, {
              changesAccess: true,
              endsAccess: true,
            });
            const { orgId } = caller;
            // A banned member of the org still has a membership to end.
            const holdsAccess =
              orgId === null ? target.isUsable || target.isDeactivated : target.isMember;
            const ended = holdsAccess
              ? await deprovision(tx, caller, target, members)
              : NOTHING_ENDED;
            if (orgId !== null) {
              await tx
                .delete(scimDeactivations)
                .where(
                  and(eq(scimDeactivations.orgId, orgId), eq(scimDeactivations.userId, userId)),
                );
            }
            return ended;
          }),
        );
        yield* hangUp(caller, userId, departure);
      }, EnvironmentSessions.finishAfterHangup),

      listGroups: Effect.fn("ScimService.listGroups")((caller, { page, filter, withMembers }) =>
        answer(
          db.run("scim-list-groups", async (tx) => {
            const match = and(
              groupsIn(caller),
              filter &&
                {
                  displayName: sql`lower(${scimGroups.displayName}) = lower(${filter.value})`,
                  externalId: eq(scimGroups.externalId, filter.value),
                  id: isUuid(filter.value) ? eq(scimGroups.id, filter.value) : sql`false`,
                }[filter.name],
            );
            const [counted] = await tx.select({ total: count() }).from(scimGroups).where(match);
            const rows = await tx
              .select()
              .from(scimGroups)
              .where(match)
              .orderBy(asc(scimGroups.createdAt), asc(scimGroups.id))
              .limit(page.count)
              .offset(page.startIndex - 1);
            return {
              totalResults: counted!.total,
              resources: await toGroups(tx, rows, withMembers),
            };
          }),
        ),
      ),
      getGroup: Effect.fn("ScimService.getGroup")((caller, groupId, { withMembers }) =>
        answer(
          db.run("scim-get-group", async (tx) => {
            const found = await findGroup(tx, caller, groupId);
            return (await toGroups(tx, [found], withMembers))[0]!;
          }),
        ),
      ),
      createGroup: Effect.fn("ScimService.createGroup")(function* (caller, operations) {
        const { queued, resource } = yield* answer(
          db.transaction("scim-create-group", async (tx) => {
            const { orgId } = caller;
            if (orgId === null) {
              throw forbidden("A group belongs to an organization. Create it with its own token.");
            }
            const state = changeGroup(NEW_GROUP, operations);
            await lockOrg(tx, orgId);
            const members = await lockMembers(tx, [orgId]);
            const { displayName, externalId, mappedRole } = state;
            const [row] = await tx
              .insert(scimGroups)
              .values({ orgId, displayName, externalId, mappedRole })
              .returning();
            const queued = await saveGroup(tx, caller, members, row!, NEW_GROUP, state);
            await auditGroup(tx, caller, "created", row!, NEW_GROUP, state);
            return { queued, resource: await readGroup(tx, caller, row!.id) };
          }),
        );
        yield* sessions.deliver({ queued, endedByUserId: null, headers: caller.headers });
        return resource;
      }, EnvironmentSessions.finishAfterHangup),
      updateGroup: Effect.fn("ScimService.updateGroup")(function* (caller, groupId, operations) {
        const { queued, resource } = yield* answer(
          db.transaction("scim-update-group", async (tx) => {
            const { row, members, state } = await lockGroup(tx, caller, groupId);
            const next = changeGroup(state, operations);
            const { displayName, externalId, mappedRole } = next;
            const isSame =
              displayName === state.displayName &&
              externalId === state.externalId &&
              mappedRole === state.mappedRole &&
              next.memberIds.symmetricDifference(state.memberIds).size === 0;
            if (isSame) return { queued: [], resource: await readGroup(tx, caller, groupId) };
            await tx
              .update(scimGroups)
              .set({ displayName, externalId, mappedRole, updatedAt: sql`now()` })
              .where(eq(scimGroups.id, groupId));
            const queued = await saveGroup(tx, caller, members, row, state, next);
            await auditGroup(tx, caller, "updated", row, state, next);
            return { queued, resource: await readGroup(tx, caller, groupId) };
          }),
        );
        yield* sessions.deliver({ queued, endedByUserId: null, headers: caller.headers });
        return resource;
      }, EnvironmentSessions.finishAfterHangup),
      deleteGroup: Effect.fn("ScimService.deleteGroup")(function* (caller, groupId) {
        const queued = yield* answer(
          db.transaction("scim-delete-group", async (tx) => {
            const { row, members, state } = await lockGroup(tx, caller, groupId);
            const emptied = { ...state, memberIds: new Set<string>() };
            const queued = await saveGroup(tx, caller, members, row, state, emptied);
            await tx.delete(scimGroups).where(eq(scimGroups.id, groupId));
            await auditGroup(tx, caller, "deleted", row, state, emptied);
            return queued;
          }),
        );
        yield* sessions.deliver({ queued, endedByUserId: null, headers: caller.headers });
      }, EnvironmentSessions.finishAfterHangup),
    });
  }),
);
