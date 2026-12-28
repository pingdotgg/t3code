import {
  CabriCodeForbiddenError,
  type CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
  type CabriCodeOrg,
  type CabriCodeOrgRole,
  type CabriCodePrincipal,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, isNull, type SQL } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { isActiveUser } from "../auth/IdentityProvider.ts";
import { parseRoles } from "../auth/organizations.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { issueScopes } from "../persistence/schema.ts";

export type Principal = CabriCodePrincipal["Service"];

/** `write` covers issues; `manage` covers scopes and repository bindings. */
export type AccessLevel = "read" | "write" | "manage";

const ROLES = [
  "owner",
  "admin",
  "member",
  "viewer",
] as const satisfies ReadonlyArray<CabriCodeOrgRole>;
const ALLOWED: Record<AccessLevel, ReadonlyArray<CabriCodeOrgRole>> = {
  read: ROLES,
  write: ["owner", "admin", "member"],
  manage: ["owner", "admin"],
};

export const canWrite = (role: CabriCodeOrgRole) => ALLOWED.write.includes(role);

export interface OrgAccess {
  readonly org: CabriCodeOrg;
  /** The caller's `login` on every issue. */
  readonly viewer: string;
}

export interface IssueScopeAccess extends OrgAccess {
  readonly scope: typeof issueScopes.$inferSelect;
}

type AccessError = CabriCodeNotFoundError | CabriCodeForbiddenError | CloudDb.CloudDbError;

/** Every role may read, so read operations declare no refusal by role. */
export const neverForbidden = <A, E, R>(
  effect: Effect.Effect<A, E | CabriCodeForbiddenError, R>,
): Effect.Effect<A, Exclude<E, CabriCodeForbiddenError>, R> =>
  effect.pipe(
    Effect.catch((error) =>
      isForbidden(error)
        ? Effect.die(error)
        : Effect.fail(error as Exclude<E, CabriCodeForbiddenError>),
    ),
  );
const isForbidden = Schema.is(CabriCodeForbiddenError);

/**
 * The one place that decides who may touch an org's issues. A linked environment acts as its
 * owner, with the owner's current role, and only in the org it is linked to.
 */
export class IssueAccess extends Context.Service<
  IssueAccess,
  {
    readonly listOrgs: (
      principal: Principal,
    ) => Effect.Effect<ReadonlyArray<OrgAccess>, CloudDb.CloudDbError>;
    readonly requireOrg: (
      principal: Principal,
      orgId: string,
      level: AccessLevel,
    ) => Effect.Effect<OrgAccess, AccessError>;
    readonly requireIssueAccess: (
      principal: Principal,
      scopeKey: CabriCodeIssueScopeKey,
      level: AccessLevel,
    ) => Effect.Effect<IssueScopeAccess, AccessError>;
  }
>()("@cabricode/cloud/issues/IssueAccess") {}

export const layer = Layer.effect(
  IssueAccess,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;

    const findOrgs = (principal: Principal, match?: SQL) =>
      db
        .run("find-orgs", (tx) =>
          tx
            .select({
              id: organization.id,
              name: organization.name,
              slug: organization.slug,
              roles: member.role,
              viewer: user.email,
            })
            .from(member)
            .innerJoin(organization, eq(organization.id, member.organizationId))
            .innerJoin(user, eq(user.id, member.userId))
            .where(
              and(
                eq(member.userId, principal.userId),
                isActiveUser,
                isNull(organization.suspendedAt),
                principal.environment
                  ? eq(organization.id, principal.environment.orgId)
                  : undefined,
                match,
              ),
            )
            .orderBy(asc(member.createdAt), asc(member.id)),
        )
        .pipe(
          Effect.map((rows) =>
            rows.flatMap(({ roles, viewer, ...org }): ReadonlyArray<OrgAccess> => {
              const held = parseRoles(roles);
              const role = ROLES.find((candidate) => held.has(candidate));
              return role ? [{ viewer, org: { ...org, role } as CabriCodeOrg }] : [];
            }),
          ),
        );

    const requireOrg = Effect.fn("IssueAccess.requireOrg")(function* <Level extends AccessLevel>(
      principal: Principal,
      orgId: string,
      level: Level,
    ) {
      const [access] = yield* findOrgs(principal, eq(organization.id, orgId));
      if (!access) return yield* new CabriCodeNotFoundError({ detail: "Organization not found." });
      if (!ALLOWED[level].includes(access.org.role)) {
        return yield* new CabriCodeForbiddenError({
          detail: `Your role in ${access.org.name} does not allow this.`,
        });
      }
      return access;
    });

    return IssueAccess.of({
      listOrgs: Effect.fn("IssueAccess.listOrgs")((principal) => findOrgs(principal)),
      requireOrg,
      requireIssueAccess: Effect.fn("IssueAccess.requireIssueAccess")(
        function* (principal, scopeKey, level) {
          const [scope] = yield* db.run("find-issue-scope", (tx) =>
            tx.select().from(issueScopes).where(eq(issueScopes.key, scopeKey)).limit(1),
          );
          const notFound = new CabriCodeNotFoundError({ detail: "Issue scope not found." });
          if (!scope) return yield* notFound;
          const access = yield* requireOrg(principal, scope.orgId, level).pipe(
            Effect.catchTags({ CabriCodeNotFoundError: () => Effect.fail(notFound) }),
          );
          return { ...access, scope };
        },
      ),
    });
  }),
);
