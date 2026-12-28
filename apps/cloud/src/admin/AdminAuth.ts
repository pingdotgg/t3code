import {
  CabriCodeAdminAuth,
  CabriCodeAdminPrincipal,
  type CabriCodeInstanceRole,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  CabriCodeAuthError,
  CabriCodeForbiddenError,
  type CabriCodeOrgId,
} from "@t3tools/contracts/cabricodeCloud";
import { and, eq, isNull } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import * as IdentityProvider from "../auth/IdentityProvider.ts";
import { highestOrgRole, isActiveUser, parseRoles } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";

export type AdminPrincipal = CabriCodeAdminPrincipal["Service"];

export const instanceRoleOf = (role: string | null): CabriCodeInstanceRole =>
  parseRoles(role ?? "").has("superadmin") ? "superadmin" : "user";

export const isSuperadmin = (principal: AdminPrincipal) => principal.instanceRole === "superadmin";

/** The orgs the caller owns or administers. */
export const managedOrgIds = (principal: AdminPrincipal): ReadonlyArray<CabriCodeOrgId> =>
  principal.orgMemberships
    .filter(({ role }) => role === "owner" || role === "admin")
    .map(({ orgId }) => orgId);

/** The caller, refused unless they administer something. Every admin handler starts here. */
export const requireAdmin = CabriCodeAdminPrincipal.pipe(
  Effect.filterOrFail(
    (principal) => isSuperadmin(principal) || managedOrgIds(principal).length > 0,
    () => new CabriCodeForbiddenError({ detail: "Only administrators can use this." }),
  ),
);

/** Who the user is now; null once they are banned or gone. */
export const loadAdminPrincipal = async (
  tx: CloudDb.CloudDatabase,
  userId: string,
): Promise<AdminPrincipal | null> => {
  const [account] = await tx
    .select({ email: user.email, role: user.role })
    .from(user)
    .where(and(eq(user.id, userId), isActiveUser));
  if (!account) return null;
  const memberships = await tx
    .select({ orgId: organization.id, roles: member.role })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(member.userId, userId), isNull(organization.suspendedAt)));
  return {
    userId,
    email: account.email,
    instanceRole: instanceRoleOf(account.role),
    orgMemberships: memberships.flatMap(({ orgId, roles }) => {
      const role = highestOrgRole(roles);
      return role ? [{ orgId: orgId as CabriCodeOrgId, role }] : [];
    }),
  };
};

export const layer = Layer.effect(
  CabriCodeAdminAuth,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const identity = yield* IdentityProvider.IdentityProvider;

    const resolve = Effect.fn("AdminAuth.resolvePrincipal")(function* (token: string) {
      const caller = Option.getOrNull(yield* identity.verifySessionJwt(token));
      if (!caller?.session) return null;
      return yield* db.run("load-admin-principal", (tx) => loadAdminPrincipal(tx, caller.userId));
    });

    return {
      bearer: Effect.fn("AdminAuth.bearer")(function* (httpEffect, { credential }) {
        const principal = yield* resolve(Redacted.value(credential).trimStart()).pipe(
          CloudDb.dieOnDatabaseError,
        );
        if (principal === null) {
          return yield* new CabriCodeAuthError({ detail: "Sign in to continue." });
        }
        return yield* httpEffect.pipe(Effect.provideService(CabriCodeAdminPrincipal, principal));
      }),
    };
  }),
);
