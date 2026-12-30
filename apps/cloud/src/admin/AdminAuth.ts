// oxlint-disable effecttsgo/node-builtin-import -- hashes tokens for callers inside database transactions, which run outside Effect.
import * as NodeCrypto from "node:crypto";

import {
  CABRICODE_ADMIN_TOKEN_PREFIX,
  CabriCodeAdminAuth,
  CabriCodeAdminPrincipal,
  CabriCodeAdminReadAuth,
  CabriCodeAdminTokenAccess,
  type CabriCodeAdminTokenScope,
  type CabriCodeInstanceRole,
} from "@t3tools/contracts/cabricodeAdmin";
import {
  CabriCodeAuthError,
  CabriCodeForbiddenError,
  type CabriCodeOrgId,
  type CabriCodeSignInFacts,
} from "@t3tools/contracts/cabricodeCloud";
import { and, eq, gt, isNull, or, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import { findRefusingOrgs, orgPolicyError } from "../auth/orgAccessPolicy.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import { highestOrgRole, isActiveUser, parseRoles } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { adminTokens } from "../persistence/schema.ts";

export type AdminPrincipal = CabriCodeAdminPrincipal["Service"];

export const instanceRoleOf = (role: string | null): CabriCodeInstanceRole =>
  parseRoles(role ?? "").has("superadmin") ? "superadmin" : "user";

const TOKEN_USER_PREFIX = "token:";
/** Whether a compliance token asks, and not a person. */
export const isCompliancePrincipal = ({ userId }: AdminPrincipal) =>
  userId.startsWith(TOKEN_USER_PREFIX);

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

/**
 * Who the user is now; null once they are banned or gone. An org that refuses their sign-in is left
 * out, unless they are a superadmin: an org's rules must not lock out who can change them.
 */
export const loadAdminPrincipal = async (
  tx: CloudDb.CloudDatabase,
  userId: string,
  signIn: CabriCodeSignInFacts | null,
): Promise<AdminPrincipal | null> => {
  const [account] = await tx
    .select({ email: user.email, role: user.role })
    .from(user)
    .where(and(eq(user.id, userId), isActiveUser));
  if (!account) return null;
  const instanceRole = instanceRoleOf(account.role);
  const refusing = instanceRole === "superadmin" ? [] : await findRefusingOrgs(tx, userId, signIn);
  const memberships = await tx
    .select({ orgId: organization.id, roles: member.role })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(member.userId, userId), isNull(organization.suspendedAt)));
  return {
    userId,
    email: account.email,
    instanceRole,
    signIn,
    orgMemberships: memberships.flatMap(({ orgId, roles }) => {
      const role = highestOrgRole(roles);
      return role && !refusing.some((org) => org.orgId === orgId)
        ? [{ orgId: orgId as CabriCodeOrgId, role }]
        : [];
    }),
  };
};

export const hashAdminToken = (token: string) =>
  NodeCrypto.createHash("sha256").update(token).digest("hex");

/** The row changes at most this often, so that reading with a token stays a read. */
const lastUsedIsStale = or(
  isNull(adminTokens.lastUsedAt),
  sql`${adminTokens.lastUsedAt} < now() - interval '1 minute'`,
);

export const layer = Layer.effectContext(
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const identity = yield* IdentityProvider.IdentityProvider;
    const scope = yield* Effect.scope;

    const resolveSession = Effect.fn("AdminAuth.resolveSession")(function* (token: string) {
      const caller = Option.getOrNull(yield* identity.verifySessionJwt(token));
      const signedOut = new CabriCodeAuthError({ detail: "Sign in to continue." });
      if (!caller?.session) return yield* signedOut;
      const { userId, signIn } = caller;
      const principal = yield* db.run("load-admin-principal", (tx) =>
        loadAdminPrincipal(tx, userId, signIn),
      );
      if (!principal) return yield* signedOut;
      if (isSuperadmin(principal)) return principal;
      const refusing = yield* db.run("find-refusing-orgs", (tx) =>
        findRefusingOrgs(tx, userId, signIn),
      );
      if (refusing.length === 0) return principal;
      // Says why, where the org would otherwise look as if it did not exist.
      const { url } = yield* HttpServerRequest.HttpServerRequest;
      const named = refusing.find(({ orgId }) => url.includes(encodeURIComponent(orgId)));
      const refusal = named ?? (managedOrgIds(principal).length === 0 ? refusing[0] : undefined);
      return refusal ? yield* orgPolicyError(refusal.code) : principal;
    });

    /** Reads as an administrator of its org would, or as a superadmin when it has none. */
    const resolveToken = Effect.fn("AdminAuth.resolveToken")(function* (
      token: string,
      needed: CabriCodeAdminTokenScope | undefined,
    ) {
      const [found] = yield* db.run("find-admin-token", (tx) =>
        tx
          .select({
            id: adminTokens.id,
            orgId: adminTokens.orgId,
            scopes: adminTokens.scopes,
            stale: sql<boolean>`${lastUsedIsStale}`,
            suspendedAt: organization.suspendedAt,
          })
          .from(adminTokens)
          .leftJoin(organization, eq(organization.id, adminTokens.orgId))
          .where(
            and(
              eq(adminTokens.tokenHash, hashAdminToken(token)),
              isNull(adminTokens.revokedAt),
              or(isNull(adminTokens.expiresAt), gt(adminTokens.expiresAt, sql`now()`)),
            ),
          ),
      );
      if (!found) {
        return yield* new CabriCodeAuthError({
          detail: "The compliance token is unknown, expired, or revoked.",
        });
      }
      if (found.suspendedAt !== null) {
        return yield* new CabriCodeForbiddenError({ detail: "The organization is suspended." });
      }
      if (needed === undefined || !found.scopes.includes(needed)) {
        return yield* new CabriCodeForbiddenError({
          detail: `The compliance token lacks the scope this needs${needed ? `: ${needed}` : ""}.`,
        });
      }
      if (found.stale) {
        yield* db
          .run("touch-admin-token", (tx) =>
            tx
              .update(adminTokens)
              .set({ lastUsedAt: sql`now()` })
              .where(and(eq(adminTokens.id, found.id), lastUsedIsStale)),
          )
          .pipe(
            Effect.catch((error) => Effect.logWarning("Noting a token's use failed", error)),
            Effect.forkIn(scope),
          );
      }
      const principal: AdminPrincipal = {
        userId: `${TOKEN_USER_PREFIX}${found.id}`,
        email: "",
        signIn: null,
        instanceRole: found.orgId === null ? "superadmin" : "user",
        orgMemberships:
          found.orgId === null ? [] : [{ orgId: found.orgId as CabriCodeOrgId, role: "admin" }],
      };
      return principal;
    });

    const credentialText = (credential: Redacted.Redacted<string>) =>
      Redacted.value(credential).trimStart();

    const sessionAuth = CabriCodeAdminAuth.of({
      bearer: Effect.fn("AdminAuth.bearer")(function* (httpEffect, { credential }) {
        const principal = yield* resolveSession(credentialText(credential)).pipe(
          CloudDb.dieOnDatabaseError,
        );
        return yield* httpEffect.pipe(Effect.provideService(CabriCodeAdminPrincipal, principal));
      }),
    });
    const readAuth = CabriCodeAdminReadAuth.of({
      bearer: Effect.fn("AdminReadAuth.bearer")(function* (httpEffect, { credential, endpoint }) {
        const token = credentialText(credential);
        const needed = Context.getOption(endpoint.annotations, CabriCodeAdminTokenAccess);
        const principal = yield* (
          token.startsWith(CABRICODE_ADMIN_TOKEN_PREFIX)
            ? resolveToken(token, Option.getOrUndefined(needed))
            : resolveSession(token)
        ).pipe(CloudDb.dieOnDatabaseError);
        return yield* httpEffect.pipe(Effect.provideService(CabriCodeAdminPrincipal, principal));
      }),
    });
    return Context.make(CabriCodeAdminAuth, sessionAuth).pipe(
      Context.add(CabriCodeAdminReadAuth, readAuth),
    );
  }),
);
