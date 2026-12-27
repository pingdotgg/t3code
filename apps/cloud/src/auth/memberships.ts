import { and, asc, eq, inArray, isNull, type SQL, sql } from "drizzle-orm";

import type { CloudDatabase } from "../db.ts";
import * as EnvironmentLinks from "../environments/EnvironmentLinks.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import { invitation, member, user } from "../persistence/auth-schema.ts";
import { environmentGrants } from "../persistence/schema.ts";
import { type AuditHeaders, recordAudit } from "./audit.ts";
import { highestOrgRole, isActiveUser, resetActiveOrg } from "./organizations.ts";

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
type LockedMember = Awaited<ReturnType<typeof lockMembers>>[number];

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

/** Ends the grants someone holds by name, in one org or in all. */
export const revokeGrantsTo = async (tx: CloudDatabase, userId: string, orgId?: string) => {
  await tx
    .update(environmentGrants)
    .set({ revokedAt: sql`now()` })
    .where(
      and(
        orgId === undefined ? undefined : eq(environmentGrants.orgId, orgId),
        eq(environmentGrants.subjectType, "user"),
        eq(environmentGrants.subjectId, userId),
        isNull(environmentGrants.revokedAt),
      ),
    );
};

/**
 * Takes a member `lockMembers` returned out of the org, with everything that was theirs there.
 * Pass the result to `EnvironmentSessions.deliver` once it committed.
 */
export const endMembership = async (
  tx: CloudDatabase,
  { id, orgId, userId }: LockedMember,
  by: {
    readonly action: "member.removed" | "member.left";
    readonly actorUserId: string;
    readonly headers: AuditHeaders;
  },
) => {
  await tx.delete(member).where(eq(member.id, id));
  await revokeGrantsTo(tx, userId, orgId);
  const departure = await EnvironmentSessions.queueDeparture(tx, {
    userId,
    orgId,
    reason: by.action,
  });
  // Their machines stop working here, so the ids are free for someone else's.
  for (const environmentId of await EnvironmentLinks.selectOwnedIds(tx, { userId, orgId })) {
    await EnvironmentLinks.revokeGrantsOn(tx, { orgId, environmentId });
  }
  const ended = await cancelInvitationsFrom(tx, userId, eq(invitation.organizationId, orgId));
  await resetActiveOrg(tx, { orgId, userId });
  await recordAudit(tx, {
    ...by,
    orgId,
    targetType: "user",
    targetId: userId,
    metadata: ended,
  });
  return departure;
};
