import {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { AuditHeaders } from "../auth/audit.ts";
import type * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import {
  type AdminPrincipal,
  isSuperadmin,
  loadAdminPrincipal,
  managedOrgIds,
} from "./AdminAuth.ts";

/** Who asks, and the request it goes into the audit log with. */
export interface AdminCaller {
  readonly principal: AdminPrincipal;
  readonly headers: AuditHeaders;
}

const Refusal = Schema.Union([
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeConflictError,
  CabriCodeValidationError,
]);
type Refusal = typeof Refusal.Type;
const refusalIs = Schema.is(Refusal);
export const isRefusal = <A>(value: A): value is Extract<A, Refusal> => refusalIs(value);
export const isForbidden = Schema.is(CabriCodeForbiddenError);

export const notFound = (what: string) =>
  new CabriCodeNotFoundError({ detail: `${what} not found.` });
export const conflict = (detail: string) => new CabriCodeConflictError({ detail });
export const invalid = (detail: string) => new CabriCodeValidationError({ detail });

export const requireSuperadmin = ({ principal }: AdminCaller) =>
  isSuperadmin(principal)
    ? Effect.void
    : Effect.fail(new CabriCodeForbiddenError({ detail: "Only a superadmin can do this." }));

export const managesOrg = (orgId: string) => (principal: AdminPrincipal) =>
  isSuperadmin(principal) || managedOrgIds(principal).some((id) => id === orgId);

/** A transaction whose body may return a refusal, which it must do before it writes. */
export const makeTransaction =
  (db: CloudDb.CloudDb["Service"]) =>
  <A>(operation: string, body: (tx: CloudDb.CloudDatabase) => Promise<A>) =>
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
export const makeRequireOrg = (db: CloudDb.CloudDb["Service"]) =>
  Effect.fnUntraced(function* ({ principal }: AdminCaller, orgId: string) {
    if (!managesOrg(orgId)(principal)) return yield* notFound("Organization");
    const rows = yield* db.run("find-org", (tx) =>
      tx.select({ id: organization.id }).from(organization).where(eq(organization.id, orgId)),
    );
    if (rows.length === 0) return yield* notFound("Organization");
  });

/**
 * The caller as they are now, who stays so until the transaction ends: they may have been banned
 * or demoted since the request came in. Take the operation's own locks first.
 */
export const lockCaller = async (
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

export const lockSuperadmin = (tx: CloudDb.CloudDatabase, caller: AdminCaller) =>
  lockCaller(tx, caller, isSuperadmin);

/**
 * One at a time, so two superadmins cannot demote or ban each other and leave nobody. Take it
 * first. TRD.md, "Lock order", says what comes after it, or two changes could wait for each other.
 */
export const lockSuperadmins = (tx: CloudDb.CloudDatabase) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('superadmins', 4))`);

/** Locks the caller's membership too, and those of `others`, in one order for everyone. */
export const lockManager = async (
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

/** Refuses a suspended org, and keeps it from being suspended until the transaction ends. */
export const lockActiveOrg = async (tx: CloudDb.CloudDatabase, orgId: string) => {
  const [org] = await tx
    .select({ suspendedAt: organization.suspendedAt })
    .from(organization)
    .where(eq(organization.id, orgId))
    .for("share");
  if (!org) return notFound("Organization");
  return org.suspendedAt === null ? undefined : conflict("The organization is suspended.");
};
