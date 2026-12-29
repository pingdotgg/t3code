// oxlint-disable effecttsgo/node-builtin-import -- makes ids inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import type { CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, inArray, or, type SQL, sql } from "drizzle-orm";

import { type CloudDatabase, utcNow } from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import { invitation, member, user } from "../persistence/auth-schema.ts";
import {
  environmentGrants,
  scimGroupMembers,
  scimGroups,
  teamMembers,
  teams,
} from "../persistence/schema.ts";
import { type AuditHeaders, recordAudit } from "./audit.ts";
import { deleteCredentials } from "./credentials.ts";
import { highestOrgRole, holdsRole, isActiveUser, resetActiveOrg } from "./organizations.ts";

/** Who changes a membership; nobody in person when an identity provider does. */
interface ChangedBy {
  readonly actorUserId: string | null;
  readonly headers: AuditHeaders;
  /** Goes into the audit log beside what the change itself says. */
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** All of these orgs' members, so two owners cannot leave or demote each other at once. */
export const lockMembers = (tx: CloudDatabase, orgIds: ReadonlyArray<string>) =>
  tx
    .select({
      id: member.id,
      orgId: member.organizationId,
      userId: member.userId,
      role: member.role,
      active: sql<boolean>`${isActiveUser}`,
    })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(inArray(member.organizationId, [...orgIds]))
    .orderBy(asc(member.organizationId), asc(member.id))
    .for("update", { of: member });
export type LockedMember = Awaited<ReturnType<typeof lockMembers>>[number];

export const isOwner = (row: { readonly role: string }) => highestOrgRole(row.role) === "owner";

/** A banned owner cannot run the org, so they do not count as one who stays. */
export const isLastOwner = (members: ReadonlyArray<LockedMember>, target: LockedMember) =>
  isOwner(target) &&
  !members.some(
    (row) =>
      row.orgId === target.orgId && row.userId !== target.userId && isOwner(row) && row.active,
  );

/** In one order for everyone, so two that cancel several invitations cannot wait for each other. */
export const lockPendingInvitations = (tx: CloudDatabase, match: SQL | undefined) =>
  tx
    .select({ id: invitation.id, role: invitation.role })
    .from(invitation)
    .where(and(match, eq(invitation.status, "pending")))
    .orderBy(asc(invitation.id))
    .for("update");

export const cancelInvitations = async (
  tx: CloudDatabase,
  locked: ReadonlyArray<{ readonly id: string }>,
) => {
  const ids = locked.map(({ id }) => id);
  await tx.update(invitation).set({ status: "canceled" }).where(inArray(invitation.id, ids));
};

/** Invitations must not outlast the authority they were sent with. */
export const cancelInvitationsFrom = async (tx: CloudDatabase, inviterId: string, match?: SQL) => {
  const pending = await lockPendingInvitations(tx, and(eq(invitation.inviterId, inviterId), match));
  await cancelInvitations(tx, pending);
  return pending.length > 0 ? { canceledInvitations: pending.length } : {};
};

/** The grants someone holds by name. */
export const grantsTo = (userId: string) =>
  and(eq(environmentGrants.subjectType, "user"), eq(environmentGrants.subjectId, userId))!;

/** False when they are in the org already. Lock the org first. */
export const addMember = async (
  tx: CloudDatabase,
  {
    orgId,
    userId,
    role,
  }: { readonly orgId: string; readonly userId: string; readonly role: string },
  by: ChangedBy,
) => {
  // No constraint keeps someone from joining twice, so two sign-ins at once wait for each other.
  await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("no key update");
  const held = await tx
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)));
  if (held.length > 0) return false;
  await tx.insert(member).values({
    id: NodeCrypto.randomUUID(),
    organizationId: orgId,
    userId,
    role,
    createdAt: utcNow,
  });
  await recordAudit(tx, {
    action: "member.added",
    orgId,
    actorUserId: by.actorUserId,
    targetType: "user",
    targetId: userId,
    metadata: { role, ...by.metadata },
    headers: by.headers,
  });
  return true;
};

/**
 * Gives members of one org, whose rows are locked, another role. Pass the result to
 * `EnvironmentSessions.deliver` once it committed.
 * shortcut: several statements per member; batch them once groups of thousands change role at once.
 */
export const changeRoles = async (
  tx: CloudDatabase,
  changes: ReadonlyArray<{
    readonly member: Pick<LockedMember, "id" | "orgId" | "userId" | "role">;
    readonly role: CabriCodeOrgRole;
  }>,
  by: ChangedBy,
) => {
  // One kind of row after the other, for the lock order in TRD.md.
  for (const { member: target, role } of changes) {
    await tx.update(member).set({ role }).where(eq(member.id, target.id));
  }
  const canceled = [];
  for (const { member: target, role } of changes) {
    canceled.push(
      role === "owner"
        ? {}
        : await cancelInvitationsFrom(
            tx,
            target.userId,
            and(
              eq(invitation.organizationId, target.orgId),
              role === "admin" ? holdsRole(invitation.role, "owner") : undefined,
            ),
          ),
    );
  }
  const queued = [];
  for (const { member: target } of changes) {
    // Grants to the role they had no longer hold for them.
    queued.push(
      ...(await EnvironmentSessions.queueRevocationsEverywhere(tx, {
        actorUserId: target.userId,
        orgId: target.orgId,
        reason: "member.role_changed",
      })),
    );
  }
  for (const [index, { member: target, role }] of changes.entries()) {
    await recordAudit(tx, {
      action: "member.role_changed",
      orgId: target.orgId,
      actorUserId: by.actorUserId,
      targetType: "user",
      targetId: target.userId,
      metadata: { from: target.role, to: role, ...canceled[index], ...by.metadata },
      headers: by.headers,
    });
  }
  return queued;
};

/** Keeps someone out until the ban is lifted, and ends all they are signed in with. */
export const banAccount = async (tx: CloudDatabase, userId: string, reason: string | null) => {
  await tx
    .update(user)
    .set({ banned: true, banReason: reason, banExpires: null })
    .where(eq(user.id, userId));
  return {
    ...(await cancelInvitationsFrom(tx, userId)),
    ...(await deleteCredentials(tx, userId)),
  };
};

/**
 * Takes a member `lockMembers` returned out of the org, with everything that was theirs there.
 * Pass the result to `EnvironmentSessions.deliver` once it committed.
 */
export const endMembership = async (
  tx: CloudDatabase,
  { id, orgId, userId }: LockedMember,
  by: ChangedBy & { readonly action: "member.removed" | "member.left" },
) => {
  await tx.delete(member).where(eq(member.id, id));
  await tx
    .delete(scimGroupMembers)
    .where(
      and(
        eq(scimGroupMembers.userId, userId),
        inArray(
          scimGroupMembers.groupId,
          tx.select({ id: scimGroups.id }).from(scimGroups).where(eq(scimGroups.orgId, orgId)),
        ),
      ),
    );
  await tx
    .delete(teamMembers)
    .where(
      and(
        eq(teamMembers.userId, userId),
        inArray(
          teamMembers.teamId,
          tx.select({ id: teams.id }).from(teams).where(eq(teams.orgId, orgId)),
        ),
      ),
    );
  const ended = await cancelInvitationsFrom(tx, userId, eq(invitation.organizationId, orgId));
  await resetActiveOrg(tx, { orgId, userId });
  const owned = await EnvironmentLinks.selectOwnedIds(tx, { userId, orgId });
  await EnvironmentLinks.revokeGrants(
    tx,
    and(
      eq(environmentGrants.orgId, orgId),
      // Their machines stop working here, so the ids are free for someone else's.
      or(grantsTo(userId), inArray(environmentGrants.environmentId, [...owned])),
    ),
  );
  await recordAudit(tx, {
    ...by,
    orgId,
    targetType: "user",
    targetId: userId,
    metadata: { ...ended, ...by.metadata },
  });
  return EnvironmentSessions.queueDeparture(tx, { userId, orgId, reason: by.action });
};
