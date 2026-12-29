import {
  CabriCodeForbiddenError,
  type CabriCodeIssueScopeKey,
  CabriCodeNotFoundError,
  type CabriCodeOrg,
  type CabriCodeOrgRole,
  type CabriCodePrincipal,
} from "@t3tools/contracts/cabricodeCloud";
import { and, asc, eq, isNull, type SQL, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { highestOrgRole, holdsRole, isActiveUser } from "../auth/organizations.ts";
import { API_KEYS_DISABLED } from "../auth/orgSettings.ts";
import * as CloudDb from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { issueScopes, orgSettings } from "../persistence/schema.ts";

export type Principal = CabriCodePrincipal["Service"];

/** `write` covers issues; `manage` covers scopes and repository bindings. */
export type AccessLevel = "read" | "write" | "manage";

const ALLOWED: Record<AccessLevel, ReadonlyArray<CabriCodeOrgRole>> = {
  read: ["owner", "admin", "member", "viewer"],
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

/** For reading with a session, which no role and no org setting refuses. */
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
    /** Without the orgs that refuse the principal's API key. */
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
              isSuperadmin: sql<boolean>`${holdsRole(user.role, "superadmin")} is true`,
              allowsApiKeys: sql<boolean>`${orgSettings.allowMemberApiKeys} is not false`,
            })
            .from(member)
            .innerJoin(organization, eq(organization.id, member.organizationId))
            .innerJoin(user, eq(user.id, member.userId))
            .leftJoin(orgSettings, eq(orgSettings.orgId, organization.id))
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
            rows.flatMap(({ roles, viewer, isSuperadmin, allowsApiKeys, ...org }) => {
              const role = highestOrgRole(roles);
              if (!role) return [];
              const access: OrgAccess = { viewer, org: { ...org, role } as CabriCodeOrg };
              const keyRefused =
                principal.viaApiKey &&
                !allowsApiKeys &&
                !isSuperadmin &&
                !ALLOWED.manage.includes(role);
              return [{ access, keyRefused }];
            }),
          ),
        );

    const requireOrg = Effect.fn("IssueAccess.requireOrg")(function* <Level extends AccessLevel>(
      principal: Principal,
      orgId: string,
      level: Level,
    ) {
      const [found] = yield* findOrgs(principal, eq(organization.id, orgId));
      if (!found) return yield* new CabriCodeNotFoundError({ detail: "Organization not found." });
      if (found.keyRefused) {
        return yield* new CabriCodeForbiddenError({ detail: API_KEYS_DISABLED });
      }
      const { access } = found;
      if (!ALLOWED[level].includes(access.org.role)) {
        return yield* new CabriCodeForbiddenError({
          detail: `Your role in ${access.org.name} does not allow this.`,
        });
      }
      return access;
    });

    return IssueAccess.of({
      listOrgs: Effect.fn("IssueAccess.listOrgs")((principal) =>
        findOrgs(principal).pipe(
          Effect.map((found) =>
            found.flatMap(({ access, keyRefused }) => (keyRefused ? [] : [access])),
          ),
        ),
      ),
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
