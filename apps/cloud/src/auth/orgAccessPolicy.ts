import {
  CabriCodeAuthError,
  CabriCodeForbiddenError,
  type CabriCodeOrgPolicyCode,
  type CabriCodeSignInFacts,
} from "@t3tools/contracts/cabricodeCloud";
import { and, eq, exists, isNotNull, ne, not, or, type SQL, sql } from "drizzle-orm";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";

import type { CloudDatabase } from "../db.ts";
import { account, member, organization, session, user } from "../persistence/auth-schema.ts";
import { orgSettings, userMfa } from "../persistence/schema.ts";
import { PASSWORD_PROVIDER } from "./credentials.ts";

export const hasLinkedProvider = (db: CloudDatabase) =>
  exists(
    db
      .select({ id: account.id })
      .from(account)
      .where(and(eq(account.userId, user.id), ne(account.providerId, PASSWORD_PROVIDER))),
  );

/** Whether they may have come in with a password alone. */
const mayUsePassword = (db: CloudDatabase, { method }: CabriCodeSignInFacts) => {
  if (method !== null) return method === "password" ? sql`true` : sql`false`;
  const hasPassword = exists(
    db
      .select({ id: account.id })
      .from(account)
      .where(
        and(
          eq(account.userId, user.id),
          eq(account.providerId, PASSWORD_PROVIDER),
          isNotNull(account.password),
        ),
      ),
  );
  return and(hasPassword, not(hasLinkedProvider(db)))!;
};

/**
 * Why the org refuses this sign-in, or null, for a query that joins `user` and left joins
 * `orgSettings`. Someone who used a provider needs no second factor here: that is the provider's to
 * ask for. An API key, which no sign-in dates, has no age, and a linked machine has neither.
 */
export const orgPolicyRefusal = (db: CloudDatabase, signIn: CabriCodeSignInFacts | null) => {
  if (signIn === null) return sql<CabriCodeOrgPolicyCode | null>`null::text`;
  const enrolled = exists(
    db
      .select({ userId: userMfa.userId })
      .from(userMfa)
      .where(and(eq(userMfa.userId, user.id), eq(userMfa.enabled, true))),
  );
  const at = signIn.at?.toISOString() ?? null;
  return sql<CabriCodeOrgPolicyCode | null>`case
    when ${at}::timestamptz < now() - make_interval(days => ${orgSettings.sessionMaxAgeDays})
      then 'SESSION_EXPIRED_BY_ORG_POLICY'
    when ${orgSettings.requireMfaForPasswordUsers} and ${mayUsePassword(db, signIn)} and ${not(enrolled)}
      then 'MFA_REQUIRED'
  end`;
};

/** Which of someone's orgs, among those that match, refuse this sign-in. */
export const findRefusingOrgs = async (
  db: CloudDatabase,
  userId: string,
  signIn: CabriCodeSignInFacts | null,
  match?: SQL,
) => {
  if (signIn === null) return [];
  const rows = await db
    .select({ orgId: organization.id, code: orgPolicyRefusal(db, signIn) })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .innerJoin(user, eq(user.id, member.userId))
    .innerJoin(orgSettings, eq(orgSettings.orgId, organization.id))
    .where(
      and(
        eq(member.userId, userId),
        or(isNotNull(orgSettings.sessionMaxAgeDays), orgSettings.requireMfaForPasswordUsers),
        match,
      ),
    );
  return rows.flatMap(({ orgId, code }) => (code === null ? [] : [{ orgId, code }]));
};

const NEVER = DateTime.toDateUtc(DateTime.makeUnsafe(0));

export const signInOf = (row: {
  readonly createdAt: Date | null;
  readonly authMethod: string | null;
}): CabriCodeSignInFacts => ({
  at: row.createdAt,
  method: row.authMethod === "password" || row.authMethod === "sso" ? row.authMethod : null,
});

/**
 * For what outlives the session behind it and keeps how the person signed in: what is not known
 * counts as the worst it could be, so that no policy lets it through.
 */
export const keptSignInOf = (row: Parameters<typeof signInOf>[0]): CabriCodeSignInFacts => {
  const { at, method } = signInOf(row);
  return { at: at ?? NEVER, method: method ?? "password" };
};

/** For a session made from another one: still the same sign-in, and as old. */
export const sameSignIn = (source: { readonly createdAt: Date }) => ({
  createdAt: source.createdAt,
  authMethod: (source as { readonly authMethod?: string | null }).authMethod ?? null,
});

/** Null once the session is gone. */
export const findSignIn = async (db: CloudDatabase, sessionId: string) => {
  const [row] = await db
    .select({ createdAt: session.createdAt, authMethod: session.authMethod })
    .from(session)
    .where(eq(session.id, sessionId));
  return row ? signInOf(row) : null;
};

const DETAILS = {
  SESSION_EXPIRED_BY_ORG_POLICY:
    "This organization asks for a more recent sign-in. Sign out, then sign in again.",
  MFA_REQUIRED:
    "This organization requires two-factor authentication. Set it up in your account settings.",
  /** Nothing links without an org, and nobody gets one of their own. */
  LINKING_ORG_REQUIRED:
    "You must belong to an active organization with permission to link machines.",
};

export const orgPolicyError = (code: CabriCodeOrgPolicyCode) =>
  code === "SESSION_EXPIRED_BY_ORG_POLICY"
    ? new CabriCodeAuthError({ code, detail: DETAILS[code] })
    : new CabriCodeForbiddenError({ code, detail: DETAILS[code] });

/** For the relay, whose errors have a shape of their own. */
export class OrgPolicyRefused extends Schema.TaggedError<OrgPolicyRefused>()("OrgPolicyRefused", {
  code: Schema.Literals(["SESSION_EXPIRED_BY_ORG_POLICY", "MFA_REQUIRED", "LINKING_ORG_REQUIRED"]),
}) {
  override get message(): string {
    return DETAILS[this.code];
  }
}
