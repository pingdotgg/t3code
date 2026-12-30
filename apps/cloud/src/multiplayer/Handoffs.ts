import type {
  CabriCodeAdminHandoffPage,
  CabriCodeAdminHandoffQuery,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  CabriCodeForbiddenError,
  type CabriCodeHandoff,
  type CabriCodeHandoffCreateInput,
  type CabriCodeHandoffListQuery,
  type CabriCodeHandoffPage,
  type CabriCodeHandoffRecipients,
  type CabriCodeHandoffStatus,
  CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeRateLimitError,
  type CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, desc, eq, exists, inArray, ne, or, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  type AdminCaller,
  invalid,
  isRefusal,
  lockActiveOrg,
  lockMemberships,
  lockTeam,
  makeRequireOrg,
  makeTransaction,
  notFound,
} from "../admin/guards.ts";
import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { highestOrgRole, isActiveUser } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import { findOrgEnvironmentAccess } from "../environments/EnvironmentGrants.ts";
import * as IssueAccess from "../issues/IssueAccess.ts";
import { member, user } from "../persistence/auth-schema.ts";
import { decodeCursor, encodeCursor, InstantCursor } from "../persistence/paging.ts";
import { teamMembers, teams, threadHandoffs } from "../persistence/schema.ts";
import { enforceRateLimit } from "../rateLimits.ts";
import { displayNameOf } from "./displayName.ts";

const DEFAULT_PAGE_SIZE = 50;
const encodeInstantCursor = encodeCursor(InstantCursor);

interface HandoffCaller {
  readonly userId: string;
  readonly headers: AuditHeaders;
}
interface HandoffTarget {
  readonly orgId: CabriCodeOrgId;
  readonly handoffId: string;
}
type OrgError = CabriCodeNotFoundError | CloudDb.CloudDbError;

/**
 * Requests of one member to another, or to a team, to look at a conversation. Opening the machine
 * still takes a grant: a handoff gives access to nothing.
 */
export class Handoffs extends Context.Service<
  Handoffs,
  {
    readonly send: (
      caller: HandoffCaller,
      orgId: CabriCodeOrgId,
      input: CabriCodeHandoffCreateInput,
    ) => Effect.Effect<
      CabriCodeHandoff,
      OrgError | CabriCodeValidationError | CabriCodeRateLimitError
    >;
    readonly list: (
      caller: Pick<HandoffCaller, "userId">,
      orgId: CabriCodeOrgId,
      query: CabriCodeHandoffListQuery,
    ) => Effect.Effect<CabriCodeHandoffPage, OrgError | CabriCodeValidationError>;
    readonly recipients: (
      caller: Pick<HandoffCaller, "userId">,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<CabriCodeHandoffRecipients, OrgError>;
    /** For both sides, and whoever manages the org. For anyone else it does not exist. */
    readonly setStatus: (
      caller: HandoffCaller,
      target: HandoffTarget,
      status: CabriCodeHandoffStatus,
    ) => Effect.Effect<CabriCodeHandoff, OrgError>;
    /** For its sender and whoever manages the org. */
    readonly delete: (
      caller: HandoffCaller,
      target: HandoffTarget,
    ) => Effect.Effect<void, OrgError | CabriCodeForbiddenError>;
    /** Every handoff of the org, without the notes. */
    readonly listForAdmin: (
      caller: AdminCaller,
      orgId: CabriCodeOrgId,
      query: CabriCodeAdminHandoffQuery,
    ) => Effect.Effect<CabriCodeAdminHandoffPage, OrgError | CabriCodeValidationError>;
  }
>()("@cabricode/cloud/multiplayer/Handoffs") {}

const sender = alias(user, "sender");
const recipient = alias(user, "recipient");

const selectHandoffs = (db: CloudDb.CloudDatabase, match: SQL | undefined) =>
  db
    .select({
      handoff: threadHandoffs,
      senderName: sender.name,
      recipientName: recipient.name,
      teamName: teams.name,
    })
    .from(threadHandoffs)
    .innerJoin(sender, eq(sender.id, threadHandoffs.fromUserId))
    .leftJoin(recipient, eq(recipient.id, threadHandoffs.toUserId))
    .leftJoin(teams, eq(teams.id, threadHandoffs.toTeamId))
    .where(match);
type HandoffRow = Awaited<ReturnType<typeof selectHandoffs>>[number];

const toHandoff = ({
  handoff,
  senderName,
  recipientName,
  teamName,
}: HandoffRow): CabriCodeHandoff => ({
  id: handoff.id,
  orgId: handoff.orgId as CabriCodeOrgId,
  environmentId: handoff.environmentId,
  threadId: handoff.threadId,
  title: handoff.title,
  note: handoff.note,
  fromUserId: handoff.fromUserId,
  fromName: displayNameOf(senderName),
  toUserId: handoff.toUserId,
  toTeamId: handoff.toTeamId,
  toName: teamName ?? displayNameOf(recipientName ?? ""),
  status: handoff.status,
  resolvedByUserId: handoff.resolvedByUserId,
  createdAt: handoff.createdAt.toISOString(),
  updatedAt: handoff.updatedAt.toISOString(),
  resolvedAt: handoff.resolvedAt?.toISOString() ?? null,
});

const sentTo = (db: CloudDb.CloudDatabase, userId: string) =>
  or(
    eq(threadHandoffs.toUserId, userId),
    exists(
      db
        .select({ id: teamMembers.teamId })
        .from(teamMembers)
        .where(
          and(eq(teamMembers.teamId, threadHandoffs.toTeamId), eq(teamMembers.userId, userId)),
        ),
    ),
  )!;

/** In one order for everyone, so two deletions that share handoffs cannot wait for each other. */
export const deleteOrdered = async (tx: CloudDb.CloudDatabase, match: SQL) => {
  const held = await tx
    .select({ id: threadHandoffs.id })
    .from(threadHandoffs)
    .where(match)
    .orderBy(asc(threadHandoffs.id))
    .for("update");
  const ids = held.map(({ id }) => id);
  await tx.delete(threadHandoffs).where(inArray(threadHandoffs.id, ids));
};

/** What deleting the account would take along by itself, in no order. */
export const deleteOfAccount = async (tx: CloudDb.CloudDatabase, userId: string) => {
  await tx
    .select({ id: threadHandoffs.id })
    .from(threadHandoffs)
    .where(
      or(
        eq(threadHandoffs.fromUserId, userId),
        eq(threadHandoffs.toUserId, userId),
        eq(threadHandoffs.resolvedByUserId, userId),
      ),
    )
    .orderBy(asc(threadHandoffs.id))
    .for("update");
  await tx
    .delete(threadHandoffs)
    .where(or(eq(threadHandoffs.fromUserId, userId), eq(threadHandoffs.toUserId, userId)));
};

/** Suspended orgs do not exist for their members. */
const lockOrg = async (tx: CloudDb.CloudDatabase, orgId: string) =>
  isRefusal(await lockActiveOrg(tx, orgId)) ? notFound("Organization") : undefined;

/** Active members of the org among these, whose accounts and memberships stay as they are. */
const lockPeople = async (
  tx: CloudDb.CloudDatabase,
  orgId: string,
  userIds: ReadonlyArray<string>,
) => {
  const accounts = await tx
    .select({ id: user.id })
    .from(user)
    .where(and(inArray(user.id, [...userIds]), isActiveUser))
    .orderBy(asc(user.id))
    .for("share");
  const active = new Set(accounts.map(({ id }) => id));
  const rows = await tx
    .select({ userId: member.userId, role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, orgId), inArray(member.userId, [...userIds])));
  return new Map(
    rows.flatMap(({ userId, role }) => {
      const highest = highestOrgRole(role);
      return highest && active.has(userId) ? [[userId, highest] as const] : [];
    }),
  );
};

export const layer = Layer.effect(
  Handoffs,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const access = yield* IssueAccess.IssueAccess;
    const transaction = makeTransaction(db);
    const requireManagedOrg = makeRequireOrg(db);
    const requireMember = (userId: string, orgId: string) =>
      access
        .requireOrg({ userId, environment: null, viaApiKey: false }, orgId, "read")
        .pipe(IssueAccess.neverForbidden);

    const listPage = Effect.fnUntraced(function* (
      match: (tx: CloudDb.CloudDatabase) => SQL | undefined,
      { status, cursor, limit = DEFAULT_PAGE_SIZE }: CabriCodeAdminHandoffQuery,
    ) {
      const after = cursor === undefined ? undefined : yield* decodeCursor(InstantCursor, cursor);
      const { createdAt, id } = threadHandoffs;
      const rows = yield* db.run("list-handoffs", (tx) =>
        selectHandoffs(
          tx,
          and(
            match(tx),
            status && eq(threadHandoffs.status, status),
            after && sql`(${createdAt}, ${id}) < (${after.at}::timestamptz, ${after.id}::text)`,
          ),
        )
          .orderBy(desc(createdAt), desc(id))
          .limit(limit + 1),
      );
      const items = rows.slice(0, limit).map(toHandoff);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > limit && last
            ? encodeInstantCursor({ v: 1, at: last.createdAt, id: last.id })
            : null,
      };
    });

    /** The handoff for a change by `caller`, locked, or the refusal. */
    const lockHandoff = async (
      tx: CloudDb.CloudDatabase,
      { userId }: HandoffCaller,
      { orgId, handoffId }: HandoffTarget,
    ) => {
      const refused = await lockOrg(tx, orgId);
      if (refused) return refused;
      const mine = and(eq(threadHandoffs.id, handoffId), eq(threadHandoffs.orgId, orgId));
      // Whom it is for never changes, so it can be read before the lock.
      const [found] = await tx
        .select({ toTeamId: threadHandoffs.toTeamId })
        .from(threadHandoffs)
        .where(mine);
      await lockMemberships(tx, orgId, [userId]);
      if (found?.toTeamId) await lockTeam(tx, { orgId, teamId: found.toTeamId }, "share");
      const role = (await lockPeople(tx, orgId, [userId])).get(userId);
      if (role === undefined) return notFound("Organization");
      const [row] = await tx.select().from(threadHandoffs).where(mine).for("update");
      if (!row) return notFound("Handoff");
      const [received] = await tx
        .select({ id: threadHandoffs.id })
        .from(threadHandoffs)
        .where(and(mine, sentTo(tx, userId)));
      const administers = row.fromUserId === userId || role === "owner" || role === "admin";
      return administers || received ? { row, administers } : notFound("Handoff");
    };

    return Handoffs.of({
      send: Effect.fn("Handoffs.send")(function* (caller, orgId, input) {
        const { userId, headers } = caller;
        yield* requireMember(userId, orgId);
        const { environmentId, threadId, title, note = "" } = input;
        const toUserId = input.toUserId ?? null;
        const toTeamId = input.toTeamId ?? null;
        if (toUserId === userId)
          return yield* invalid("You cannot hand a conversation to yourself.");
        yield* enforceRateLimit(
          db,
          { bucket: "send-handoff", subject: userId, max: 60, windowSeconds: 3_600 },
          "You are sending handoffs too quickly. Try again later.",
        );
        return yield* transaction("send-handoff", async (tx) => {
          const refused = await lockOrg(tx, orgId);
          if (refused) return refused;
          const people = [userId, ...(toUserId === null ? [] : [toUserId])];
          await lockMemberships(tx, orgId, people);
          const team = toTeamId && (await lockTeam(tx, { orgId, teamId: toTeamId }, "share"));
          const roles = await lockPeople(tx, orgId, people);
          if (!roles.has(userId)) return notFound("Organization");
          if (toUserId === null ? !team : !roles.has(toUserId)) return notFound("Recipient");
          if (!(await findOrgEnvironmentAccess(tx, { userId, orgId, environmentId }))) {
            return notFound("Environment");
          }
          const [inserted] = await tx
            .insert(threadHandoffs)
            .values({
              orgId,
              environmentId,
              threadId,
              title,
              note: note.trim(),
              fromUserId: userId,
              toUserId,
              toTeamId,
            })
            .returning({ id: threadHandoffs.id });
          const [row] = await selectHandoffs(tx, eq(threadHandoffs.id, inserted!.id));
          await recordAudit(tx, {
            action: "handoff.created",
            orgId,
            actorUserId: userId,
            targetType: "handoff",
            targetId: inserted!.id,
            metadata: { environmentId, threadId, toUserId, toTeamId },
            headers,
          });
          return toHandoff(row!);
        });
      }),

      list: Effect.fn("Handoffs.list")(function* ({ userId }, orgId, { box = "inbox", ...query }) {
        yield* requireMember(userId, orgId);
        const sent = eq(threadHandoffs.fromUserId, userId);
        return yield* listPage(
          (tx) =>
            and(
              eq(threadHandoffs.orgId, orgId),
              { inbox: sentTo(tx, userId), sent, all: or(sent, sentTo(tx, userId)) }[box],
            ),
          query,
        );
      }),

      recipients: Effect.fn("Handoffs.recipients")(function* ({ userId }, orgId) {
        yield* requireMember(userId, orgId);
        return yield* db.run("list-handoff-recipients", async (tx) => {
          const members = await tx
            .select({ userId: user.id, name: user.name })
            .from(member)
            .innerJoin(user, eq(user.id, member.userId))
            .where(and(eq(member.organizationId, orgId), ne(user.id, userId), isActiveUser))
            .orderBy(asc(user.name), asc(user.id));
          return {
            members: members.map(({ name, ...rest }) => ({
              ...rest,
              displayName: displayNameOf(name),
            })),
            teams: await tx
              .select({ teamId: teams.id, name: teams.name })
              .from(teams)
              .where(eq(teams.orgId, orgId))
              .orderBy(asc(teams.name), asc(teams.id)),
          };
        });
      }),

      setStatus: Effect.fn("Handoffs.setStatus")(function* (caller, target, status) {
        yield* requireMember(caller.userId, target.orgId);
        return yield* transaction("update-handoff", async (tx) => {
          const locked = await lockHandoff(tx, caller, target);
          if (isRefusal(locked)) return locked;
          const { row } = locked;
          if (row.status !== status) {
            const resolved = status === "resolved";
            await tx
              .update(threadHandoffs)
              .set({
                status,
                resolvedAt: resolved ? sql`now()` : null,
                resolvedByUserId: resolved ? caller.userId : null,
                updatedAt: sql`now()`,
              })
              .where(eq(threadHandoffs.id, row.id));
            await recordAudit(tx, {
              action: "handoff.updated",
              orgId: target.orgId,
              actorUserId: caller.userId,
              targetType: "handoff",
              targetId: row.id,
              metadata: { from: row.status, to: status },
              headers: caller.headers,
            });
          }
          const [updated] = await selectHandoffs(tx, eq(threadHandoffs.id, row.id));
          return toHandoff(updated!);
        });
      }),

      delete: Effect.fn("Handoffs.delete")(function* (caller, target) {
        yield* requireMember(caller.userId, target.orgId);
        yield* transaction("delete-handoff", async (tx) => {
          const locked = await lockHandoff(tx, caller, target);
          if (isRefusal(locked)) return locked;
          if (!locked.administers) {
            return new CabriCodeForbiddenError({
              detail: "Only its sender or an administrator can delete a handoff.",
            });
          }
          const { id, status, toUserId, toTeamId } = locked.row;
          await tx.delete(threadHandoffs).where(eq(threadHandoffs.id, id));
          await recordAudit(tx, {
            action: "handoff.deleted",
            orgId: target.orgId,
            actorUserId: caller.userId,
            targetType: "handoff",
            targetId: id,
            metadata: { status, toUserId, toTeamId },
            headers: caller.headers,
          });
          return undefined;
        });
      }),

      listForAdmin: Effect.fn("Handoffs.listForAdmin")(function* (caller, orgId, query) {
        yield* requireManagedOrg(caller, orgId);
        const page = yield* listPage(() => eq(threadHandoffs.orgId, orgId), query);
        return { ...page, items: page.items.map(({ note: _, ...handoff }) => handoff) };
      }),
    });
  }),
);
