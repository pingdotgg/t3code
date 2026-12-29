// oxlint-disable effecttsgo/node-builtin-import -- Better Auth callbacks run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";

import type { CabriCodeIssueScopeKey, CabriCodeOrgRole } from "@t3tools/contracts/cabricodeCloud";
import { and, asc, desc, eq, isNull, or, type SQL, sql, type SQLWrapper } from "drizzle-orm";

import { type CloudDatabase, utcNow } from "../db.ts";
import { member, organization, session, user } from "../persistence/auth-schema.ts";
import { issueScopes } from "../persistence/schema.ts";
import { lockSessions } from "./credentials.ts";

/** Better Auth stores several roles comma-separated. */
export const parseRoles = (role: string): ReadonlySet<string> =>
  new Set(role.split(",").map((part) => part.trim()));

/** Highest first. */
const ORG_ROLES = [
  "owner",
  "admin",
  "member",
  "viewer",
] as const satisfies ReadonlyArray<CabriCodeOrgRole>;

/** What a membership counts as; undefined when it holds none of our roles. */
export const highestOrgRole = (roles: string): CabriCodeOrgRole | undefined => {
  const held = parseRoles(roles);
  return ORG_ROLES.find((role) => held.has(role));
};

/** `parseRoles(roles).has(role)` in SQL. */
export const holdsRole = (roles: SQLWrapper, role: SQLWrapper | string) =>
  sql`${role} = any(regexp_split_to_array(${roles}, '\\s*,\\s*'))`;

/** Every credential check ends here, so a banned account is refused whatever it presents. */
export const isActiveUser: SQL = sql`(${user.banned} is not true or ${user.banExpires} <= ${utcNow})`;

/** `Acme Web` becomes `ACME`; a key taken by another org gets a suffix. */
export async function createDefaultScope(
  db: CloudDatabase,
  org: { readonly id: string; readonly name: string },
): Promise<void> {
  const base =
    org.name
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, "")
      .replace(/^[0-9]+/, "")
      .slice(0, 4) || "ISSUE";
  for (let attempt = 1; ; attempt += 1) {
    const suffix =
      attempt === 1
        ? ""
        : attempt < 10
          ? String(attempt)
          : NodeCrypto.randomBytes(4).toString("hex").toUpperCase();
    const inserted = await db
      .insert(issueScopes)
      .values({ orgId: org.id, key: (base + suffix) as CabriCodeIssueScopeKey, name: org.name })
      .onConflictDoNothing({ target: issueScopes.key })
      .returning({ id: issueScopes.id });
    if (inserted.length > 0) return;
  }
}

/** `Équipe Web` becomes `equipe-web`; empty when nothing of it can go into a slug. */
export const toSlug = (name: string) =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-|-$/g, "");

/** Creates an org with its owner and first issue scope. Call inside a transaction. */
export async function createOrganization(
  tx: CloudDatabase,
  input: { readonly name: string; readonly ownerUserId: string },
) {
  const id = NodeCrypto.randomUUID();
  const org = {
    id,
    name: input.name,
    slug: `${toSlug(input.name) || "org"}-${id.slice(0, 8)}`,
  };
  await tx.insert(organization).values({ ...org, createdAt: utcNow });
  await tx.insert(member).values({
    id: NodeCrypto.randomUUID(),
    organizationId: id,
    userId: input.ownerUserId,
    role: "owner",
    createdAt: utcNow,
  });
  await createDefaultScope(tx, org);
  return org;
}

/** Among the orgs that match and are not suspended: one the user owns, or else the oldest. */
const selectDefaultOrg = (db: CloudDatabase, userId: string | SQLWrapper, match?: SQL) =>
  db
    .select({ orgId: member.organizationId })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(and(eq(member.userId, userId), isNull(organization.suspendedAt), match))
    .orderBy(desc(holdsRole(member.role, "owner")), asc(member.createdAt), asc(member.id))
    .limit(1);

/** What a new session has active. Not everyone owns an org, so any they belong to will do. */
export const findDefaultOrg = async (
  db: CloudDatabase,
  userId: string,
): Promise<string | undefined> => (await selectDefaultOrg(db, userId))[0]?.orgId;

/** Moves sessions off an org that was suspended, or that `userId` left. Call after that change. */
export const resetActiveOrg = async (
  tx: CloudDatabase,
  { orgId, userId }: { readonly orgId: string; readonly userId?: string },
): Promise<void> => {
  const match = and(
    eq(session.activeOrganizationId, orgId),
    userId === undefined ? undefined : eq(session.userId, userId),
  );
  await lockSessions(tx, match);
  await tx
    .update(session)
    .set({ activeOrganizationId: sql`(${selectDefaultOrg(tx, session.userId)})` })
    .where(match);
};

const LINKING_ROLES = ["owner", "admin", "member"];

/**
 * Where the user's machines are linked when no org is active. Only someone who may link in none
 * gets an org of their own.
 */
export async function ensureDefaultOrg(
  db: CloudDatabase,
  user: { readonly id: string; readonly name: string },
): Promise<string> {
  const find = async (tx: CloudDatabase) => {
    const mayLink = or(...LINKING_ROLES.map((role) => holdsRole(member.role, role)));
    return (await selectDefaultOrg(tx, user.id, mayLink))[0]?.orgId;
  };
  const existing = await find(db);
  if (existing !== undefined) return existing;
  return db.transaction(async (tx) => {
    // Two first requests of one user must not create two orgs.
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${user.id}, 1))`);
    return (
      (await find(tx)) ??
      (await createOrganization(tx, { name: user.name || "Personal", ownerUserId: user.id })).id
    );
  });
}

/** The org a session has active, if the user may add machines to it now. */
export async function findActiveOrg(
  db: CloudDatabase,
  userId: string,
  activeOrganizationId: string | null,
): Promise<string | undefined> {
  if (activeOrganizationId === null) return undefined;
  const [row] = await db
    .select({ role: member.role })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(
      and(
        eq(member.userId, userId),
        eq(member.organizationId, activeOrganizationId),
        isNull(organization.suspendedAt),
      ),
    )
    .limit(1);
  const roles = parseRoles(row?.role ?? "");
  return LINKING_ROLES.some((role) => roles.has(role)) ? activeOrganizationId : undefined;
}
