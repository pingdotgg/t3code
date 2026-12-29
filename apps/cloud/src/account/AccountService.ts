import {
  type CabriCodeAccountOrg,
  type CabriCodeAccountSession,
  type CabriCodeActiveOrg,
  type CabriCodeActiveOrgState,
  type CabriCodeChangePasswordInput,
  type CabriCodeChangePasswordResult,
  type CabriCodeConflictError,
  CabriCodeForbiddenError,
  type CabriCodeLeaveOrgResult,
  type CabriCodeNotFoundError,
  type CabriCodeOrgId,
  type CabriCodeRateLimitError,
} from "@t3tools/contracts/cabricodeCloud";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { and, asc, desc, eq, gt } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { conflict, makeTransaction, notFound } from "../admin/guards.ts";
import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import { deleteCredentials, deleteSession, PASSWORD_PROVIDER } from "../auth/credentials.ts";
import { endMembership, isLastOwner, lockHandOver, lockMembers } from "../auth/memberships.ts";
import { highestOrgRole } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import * as EnvironmentSessions from "../environments/EnvironmentSessions.ts";
import * as IssueStream from "../issues/IssueStream.ts";
import { account, member, organization, session } from "../persistence/auth-schema.ts";
import { enforceRateLimit } from "../rateLimits.ts";

/** A person signed in with a session, and the request it goes into the audit log with. */
export interface AccountCaller {
  readonly userId: string;
  readonly sessionId: string;
  readonly headers: AuditHeaders;
}

/** What people do with their own account. */
export class AccountService extends Context.Service<
  AccountService,
  {
    readonly getActiveOrg: (
      caller: AccountCaller,
    ) => Effect.Effect<CabriCodeActiveOrgState, CloudDb.CloudDbError>;
    readonly setActiveOrg: (
      caller: AccountCaller,
      organizationId: CabriCodeOrgId | null,
    ) => Effect.Effect<
      CabriCodeActiveOrg,
      CabriCodeNotFoundError | CabriCodeForbiddenError | CloudDb.CloudDbError
    >;
    readonly leaveOrg: (
      caller: AccountCaller,
      orgId: CabriCodeOrgId,
    ) => Effect.Effect<
      CabriCodeLeaveOrgResult,
      CabriCodeNotFoundError | CabriCodeConflictError | CloudDb.CloudDbError
    >;
    /** Signs out everything but the session that asks. */
    readonly changePassword: (
      caller: AccountCaller,
      input: CabriCodeChangePasswordInput,
    ) => Effect.Effect<
      CabriCodeChangePasswordResult,
      | CabriCodeForbiddenError
      | CabriCodeConflictError
      | CabriCodeRateLimitError
      | CloudDb.CloudDbError
    >;
    readonly listSessions: (
      caller: AccountCaller,
    ) => Effect.Effect<ReadonlyArray<CabriCodeAccountSession>, CloudDb.CloudDbError>;
    /**
     * Ends the CLI sign-ins it approved too, but no API key: those belong to the account. Someone
     * else's session is not found.
     */
    readonly revokeSession: (
      caller: AccountCaller,
      sessionId: string,
    ) => Effect.Effect<void, CabriCodeNotFoundError | CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/account/AccountService") {}

const by = ({ userId, headers }: AccountCaller) => ({ endedByUserId: userId, headers });
const ownSession = ({ userId, sessionId }: AccountCaller) =>
  and(eq(session.id, sessionId), eq(session.userId, userId));

const readActiveOrg = async (tx: CloudDb.CloudDatabase, caller: AccountCaller) => {
  const [row] = await tx
    .select({ id: session.activeOrganizationId })
    .from(session)
    .where(ownSession(caller));
  return (row?.id ?? null) as CabriCodeOrgId | null;
};

export const layer = Layer.effect(
  AccountService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const sessions = yield* EnvironmentSessions.EnvironmentSessions;
    const streams = yield* IssueStream.IssueStream;
    const transaction = makeTransaction(db);

    return AccountService.of({
      getActiveOrg: Effect.fn("AccountService.getActiveOrg")((caller) =>
        db.run("account-active-org", async (tx) => {
          const rows = await tx
            .select({
              id: organization.id,
              name: organization.name,
              slug: organization.slug,
              roles: member.role,
              suspendedAt: organization.suspendedAt,
            })
            .from(member)
            .innerJoin(organization, eq(organization.id, member.organizationId))
            .where(eq(member.userId, caller.userId))
            .orderBy(asc(member.createdAt), asc(member.id));
          const organizations = rows.flatMap(
            ({ id, roles, suspendedAt, ...org }): ReadonlyArray<CabriCodeAccountOrg> => {
              const role = highestOrgRole(roles);
              return role
                ? [
                    {
                      ...org,
                      id: id as CabriCodeOrgId,
                      role,
                      suspendedAt: suspendedAt?.toISOString() ?? null,
                    },
                  ]
                : [];
            },
          );
          const active = await readActiveOrg(tx, caller);
          const usable = organizations.some((org) => org.id === active && org.suspendedAt === null);
          return { activeOrganizationId: usable ? active : null, organizations };
        }),
      ),

      setActiveOrg: Effect.fn("AccountService.setActiveOrg")((caller, organizationId) =>
        transaction("account-set-active-org", async (tx) => {
          if (organizationId !== null) {
            // Neither may end before the session names the org, or nothing would reset it.
            const [held] = await tx
              .select({ suspendedAt: organization.suspendedAt })
              .from(member)
              .innerJoin(organization, eq(organization.id, member.organizationId))
              .where(
                and(eq(member.userId, caller.userId), eq(member.organizationId, organizationId)),
              )
              .for("share");
            if (!held) return notFound("Organization");
            if (held.suspendedAt !== null) {
              return new CabriCodeForbiddenError({ detail: "The organization is suspended." });
            }
          }
          await tx
            .update(session)
            .set({ activeOrganizationId: organizationId, updatedAt: CloudDb.utcNow })
            .where(ownSession(caller));
          return { activeOrganizationId: organizationId };
        }),
      ),

      leaveOrg: Effect.fn("AccountService.leaveOrg")(function* (caller, orgId) {
        const { activeOrganizationId, ...departure } = yield* transaction(
          "account-leave-org",
          async (tx) => {
            await lockHandOver(tx, caller.userId, [orgId]);
            const members = await lockMembers(tx, [orgId]);
            const own = members.find(({ userId }) => userId === caller.userId);
            if (!own) return notFound("Organization");
            if (isLastOwner(members, own)) {
              return conflict(
                "You are the last owner of this organization. Make someone else an owner first.",
              );
            }
            const ended = await endMembership(tx, own, {
              action: "member.left",
              actorUserId: caller.userId,
              headers: caller.headers,
            });
            return { ...ended, activeOrganizationId: await readActiveOrg(tx, caller) };
          },
        );
        yield* streams.closeStreamsOf(caller.userId);
        yield* sessions.deliver({ ...departure, ...by(caller) });
        return { leftOrganizationId: orgId, activeOrganizationId };
      }, EnvironmentSessions.finishAfterHangup),

      changePassword: Effect.fn("AccountService.changePassword")(function* (caller, input) {
        const { userId, headers } = caller;
        yield* enforceRateLimit(
          db,
          { bucket: "change-password", subject: userId, max: 5, windowSeconds: 60 },
          "Too many attempts. Try again in a minute.",
        );
        const [stored] = yield* db.run("find-password", (tx) =>
          tx
            .select({ id: account.id, hash: account.password })
            .from(account)
            .where(and(eq(account.userId, userId), eq(account.providerId, PASSWORD_PROVIDER))),
        );
        if (!stored?.hash) {
          return yield* conflict("This account signs in through a provider and has no password.");
        }
        const { id, hash } = stored;
        const audited = { actorUserId: userId, targetType: "user", targetId: userId, headers };
        // Outside a transaction: hashing takes a while, and must not hold a connection.
        const correct = yield* Effect.promise(() =>
          verifyPassword({ hash, password: Redacted.value(input.currentPassword) }),
        );
        if (!correct) {
          yield* db.run("audit-rejected-password", (tx) =>
            recordAudit(tx, { ...audited, action: "account.password_rejected" }),
          );
          return yield* new CabriCodeForbiddenError({
            detail: "The current password is not correct.",
          });
        }
        const next = yield* Effect.promise(() => hashPassword(Redacted.value(input.newPassword)));
        const { queued, ended } = yield* transaction("account-change-password", async (tx) => {
          const changed = await tx
            .update(account)
            .set({ password: next, updatedAt: CloudDb.utcNow })
            .where(and(eq(account.id, id), eq(account.password, hash)))
            .returning({ id: account.id });
          if (changed.length === 0) {
            return conflict("Your password was changed meanwhile. Sign in again.");
          }
          const revoked = await deleteCredentials(tx, userId, {
            exceptSessionId: caller.sessionId,
          });
          await recordAudit(tx, {
            ...audited,
            action: "account.password_changed",
            metadata: revoked,
          });
          return {
            ended: revoked,
            queued: await EnvironmentSessions.queueRevocationsEverywhere(tx, {
              actorUserId: userId,
              ownMachines: true,
              reason: "account.password_changed",
            }),
          };
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ queued, ...by(caller) });
        return {
          ok: true as const,
          revokedSessions: ended.revokedSessions,
          revokedApiKeys: ended.revokedApiKeys,
        };
      }, EnvironmentSessions.finishAfterHangup),

      listSessions: Effect.fn("AccountService.listSessions")((caller) =>
        db
          .run("account-list-sessions", (tx) =>
            tx
              .select({
                id: session.id,
                createdAt: session.createdAt,
                updatedAt: session.updatedAt,
                expiresAt: session.expiresAt,
                ipAddress: session.ipAddress,
                userAgent: session.userAgent,
              })
              .from(session)
              .where(and(eq(session.userId, caller.userId), gt(session.expiresAt, CloudDb.utcNow)))
              .orderBy(desc(session.updatedAt), asc(session.id)),
          )
          .pipe(
            Effect.map((rows) =>
              rows.map((row) => ({
                ...row,
                createdAt: row.createdAt.toISOString(),
                updatedAt: row.updatedAt.toISOString(),
                expiresAt: row.expiresAt.toISOString(),
                current: row.id === caller.sessionId,
              })),
            ),
          ),
      ),

      revokeSession: Effect.fn("AccountService.revokeSession")(function* (caller, sessionId) {
        const { userId, headers } = caller;
        const queued = yield* transaction("account-revoke-session", async (tx) => {
          const ended = await deleteSession(tx, ownSession({ ...caller, sessionId }));
          if (!ended) return notFound("Session");
          await recordAudit(tx, {
            action: "session.revoked",
            actorUserId: userId,
            targetType: "session",
            targetId: sessionId,
            metadata: { userId, ...ended },
            headers,
          });
          // A machine does not know which of the person's sessions one of its own came from.
          return EnvironmentSessions.queueRevocationsEverywhere(tx, {
            actorUserId: userId,
            ownMachines: true,
            reason: "session.revoked",
          });
        });
        yield* streams.closeStreamsOf(userId);
        yield* sessions.deliver({ queued, ...by(caller) });
      }, EnvironmentSessions.finishAfterHangup),
    });
  }),
);
