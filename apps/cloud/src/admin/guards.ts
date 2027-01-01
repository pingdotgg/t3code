import {
  CabriCodeAuthError,
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
  CabriCodeValidationError,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, count, eq, inArray, ne, sql, type SQLWrapper } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type { AuditHeaders } from "../auth/audit.ts";
import { holdsRole, isActiveUser } from "../auth/organizations.ts";
import type * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { Uuid } from "../persistence/paging.ts";
import { teams } from "../persistence/schema.ts";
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
  CabriCodeAuthError,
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

export const ownersOnly = () =>
  new CabriCodeForbiddenError({ detail: "Only an owner can manage the organization's owners." });

export const requireSuperadmin = ({ principal }: AdminCaller) =>
  isSuperadmin(principal)
    ? Effect.void
    : Effect.fail(new CabriCodeForbiddenError({ detail: "Only a superadmin can do this." }));

export const managesOrg = (orgId: string) => (principal: AdminPrincipal) =>
  isSuperadmin(principal) || managedOrgIds(principal).some((id) => id === orgId);

/** An org's admins manage everyone in it but its owners. */
export const managesOwners = (orgId: string) => (principal: AdminPrincipal) =>
  isSuperadmin(principal) ||
  principal.orgMemberships.some((held) => held.orgId === orgId && held.role === "owner");

/** Null means everywhere, which only a superadmin gets; an empty list matches nothing. */
export type Scope = ReadonlyArray<string> | null;
export const within = (column: SQLWrapper, scope: Scope) =>
  scope === null ? undefined : inArray(column, [...scope]);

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

/** What a list covers: the org asked for, or else all that the caller manages. */
export const makeResolveScope = (db: CloudDb.CloudDb["Service"]) => {
  const requireOrg = makeRequireOrg(db);
  return Effect.fnUntraced(function* (caller: AdminCaller, orgId: string | undefined) {
    if (orgId !== undefined) {
      yield* requireOrg(caller, orgId);
      return [orgId];
    }
    return isSuperadmin(caller.principal) ? null : managedOrgIds(caller.principal);
  });
};

/**
 * The caller as they are now, who stays so until the transaction ends: they may have been banned
 * or demoted since the request came in. Take the operation's own locks first.
 */
export const lockCaller = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  may: (principal: AdminPrincipal) => boolean,
) => {
  const { userId, signIn } = caller.principal;
  await tx.select({ id: user.id }).from(user).where(eq(user.id, userId)).for("share");
  const principal = await loadAdminPrincipal(tx, userId, signIn);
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

/** Hold the lock of the superadmins, or another one could go at the same time. */
export const isLastSuperadmin = async (tx: CloudDb.CloudDatabase, userId: string) => {
  const [others] = await tx
    .select({ total: count() })
    .from(user)
    .where(and(holdsRole(user.role, "superadmin"), ne(user.id, userId), isActiveUser));
  return others!.total === 0;
};

/** In one order for everyone. Take it before `lockTeam` and `lockCaller`. */
export const lockMemberships = (
  tx: CloudDb.CloudDatabase,
  orgId: string,
  userIds: ReadonlyArray<string>,
) =>
  tx
    .select({ id: member.id })
    .from(member)
    .where(and(eq(member.organizationId, orgId), inArray(member.userId, [...userIds])))
    .orderBy(asc(member.id))
    .for("share");

/** Locks the caller's membership too. */
export const lockManager = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  orgId: string,
) => {
  await lockMemberships(tx, orgId, [caller.principal.userId]);
  return lockCaller(tx, caller, managesOrg(orgId));
};

const isUuid = Schema.is(Uuid);
/** One of the org's teams, or undefined. Take it after the org's members and before accounts. */
export const lockTeam = async (
  tx: CloudDb.CloudDatabase,
  { orgId, teamId }: { readonly orgId: string; readonly teamId: string },
  strength: "share" | "update",
) => {
  if (!isUuid(teamId)) return undefined;
  const [team] = await tx
    .select()
    .from(teams)
    .where(and(eq(teams.id, teamId), eq(teams.orgId, orgId)))
    .for(strength);
  return team;
};

/**
 * Refuses a suspended org, and keeps it from being suspended until the transaction ends. With
 * `no key update`, it also waits for everyone who shares the lock, and keeps them out.
 */
export const lockActiveOrg = async (
  tx: CloudDb.CloudDatabase,
  orgId: string,
  strength: "share" | "no key update" = "share",
) => {
  const [org] = await tx
    .select({ suspendedAt: organization.suspendedAt })
    .from(organization)
    .where(eq(organization.id, orgId))
    .for(strength);
  if (!org) return notFound("Organization");
  return org.suspendedAt === null ? undefined : conflict("The organization is suspended.");
};

/** Whether someone manages what belongs to the org, or to the whole instance when it is null. */
export const managesHolder = (orgId: string | null) =>
  orgId === null ? isSuperadmin : managesOrg(orgId);

/** `lockManager`, also for what belongs to the whole instance. */
export const lockHolder = (tx: CloudDb.CloudDatabase, caller: AdminCaller, orgId: string | null) =>
  orgId === null ? lockSuperadmin(tx, caller) : lockManager(tx, caller, orgId);

/** The same, refused while the org is suspended. */
export const lockActiveHolder = async (
  tx: CloudDb.CloudDatabase,
  caller: AdminCaller,
  orgId: string | null,
) => {
  const refused = orgId === null ? undefined : await lockActiveOrg(tx, orgId);
  return refused ?? lockHolder(tx, caller, orgId);
};
