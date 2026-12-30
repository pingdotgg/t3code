// oxlint-disable effecttsgo/node-builtin-import -- Better Auth callbacks run outside the Effect runtime.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeCrypto from "node:crypto";

import { apiKey } from "@better-auth/api-key";
import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { oauthDeviceAuthorization, oauthProvider } from "@better-auth/oauth-provider";
import type { CabriCodeSignInFacts } from "@t3tools/contracts/cabricodeCloud";
import { betterAuth, type BetterAuthPlugin, type GenericEndpointContext } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin, bearer, jwt, organization } from "better-auth/plugins";
import { adminAc, userAc } from "better-auth/plugins/admin/access";
import { defaultRoles, memberAc } from "better-auth/plugins/organization/access";
import {
  and,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import * as Redacted from "effect/Redacted";

import type * as CloudConfig from "../config.ts";
import { type CloudDatabase, isUniqueViolation, utcNow } from "../db.ts";
import * as authSchema from "../persistence/auth-schema.ts";
import { orgSettings } from "../persistence/schema.ts";
import { consumeRateLimit, hashSubject } from "../rateLimits.ts";
import { adminSso } from "./adminSso.ts";
import { type AuditEvent, CLIENT_IP_HEADER, invitationRef, recordAudit } from "./audit.ts";
import { betterAuthSecrets, renewSignatures } from "./authDataCrypto.ts";
import { findApproval, recordSignIn, rememberApproval } from "./cliSignIn.ts";
import { electron } from "./electron.ts";
import { expo } from "./expo.ts";
import { isMfaEnabled, mfaSignIn, type SecondFactor, withholdSession } from "./mfa.ts";
import { findRefusingOrgs, findSignIn, orgPolicyError } from "./orgAccessPolicy.ts";
import {
  createDefaultScope,
  ensureDefaultOrg,
  findDefaultOrg,
  holdsRole,
  isActiveUser,
  parseRoles,
} from "./organizations.ts";
import { API_KEYS_DISABLED } from "./orgSettings.ts";
import { samlSso } from "./samlSso.ts";
import {
  applyGroups,
  autoProvision,
  checkSsoUser,
  requiresSso,
  sso,
  type SsoSignIn,
} from "./sso.ts";

/**
 * Audience of the JWTs `/api/auth/token` issues. The OAuth provider signs access tokens with the
 * same keys, so this must never be registered as an OAuth resource.
 */
export const SESSION_JWT_AUDIENCE = "cabricode:relay-session";
export const CLI_OAUTH_CLIENT_ID = "cabricode-cli";
export const CLI_LOOPBACK_REDIRECT_URI = "http://127.0.0.1:34338/callback";
export const DEVICE_CODE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
/** Sent with `/sign-up/email` by someone who was invited. */
export const INVITATION_HEADER = "x-cabricode-invitation-id";

/** URL schemes of the native apps. The tunnel domain must never be trusted: it serves user code. */
const NATIVE_SCHEMES = ["cabricode", "cabricode-dev", "cabricode-preview"];
const NATIVE_ORIGINS = NATIVE_SCHEMES.flatMap((scheme) => [`${scheme}:/`, `${scheme}://`]);

export const trustedOrigins = (
  config: Pick<CloudConfig.CloudConfig["Service"], "publicOrigin" | "webOrigins">,
): ReadonlyArray<string> => [config.publicOrigin, ...config.webOrigins, ...NATIVE_ORIGINS];

/** pnpm links these packages to another copy of the same core version, whose types do not unify. */
const linked = <P>(plugin: P) => plugin as P & Omit<BetterAuthPlugin, "endpoints">;

/**
 * Better Auth's own endpoints that `/v1/admin` and `/v1/account` replace. They skip the locks
 * behind the last owner and superadmin, leave tunnels and grants open, and some write no audit
 * entry. Some also hand out session tokens, or leave API keys and machines signed in, and
 * `verify-password` tells whether a guess is right, past our limit and without an audit entry.
 */
const REPLACED_PATH =
  /^\/api\/auth\/(admin|organization\/(update-member-role|remove-member|delete|leave)|change-password|verify-password|list-sessions|revoke-session|revoke-sessions|revoke-other-sessions)(\/|$)/;

/** It becomes a segment of the policy's address, where `..` would lead elsewhere. */
const ORG_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,98}[a-z0-9])?$/;

const alreadyMember = () =>
  new APIError("BAD_REQUEST", {
    code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
    message: "User is already a member of this organization",
  });

/** Shared by every path that is no route, or each would get a count, and a row, of its own. */
const UNKNOWN_ROUTE_LIMIT = { max: 30, windowSeconds: 60 };

/** Finds the route a path belongs to, such as `/callback/:id` for `/callback/acme`. */
const matchRoutes = (endpoints: ReadonlyArray<{ readonly path?: string | undefined }>) => {
  const routes = [...new Set(endpoints.flatMap(({ path }) => path ?? []))];
  const fixed = new Set(routes.filter((route) => !route.includes(":")));
  const patterns = routes
    .filter((route) => route.includes(":"))
    .map((route) => ({ route, pattern: new RegExp(`^${route.replace(/:\w+/g, "[^/]+")}$`) }));
  return (path: string) =>
    fixed.has(path) ? path : patterns.find(({ pattern }) => pattern.test(path))?.route;
};

const isSuperadmin = (role: string | null | undefined) => parseRoles(role ?? "").has("superadmin");

/** Pending, not expired, and from someone who could still send it, to an org not suspended. */
const selectPendingInvitations = (db: CloudDatabase, match: SQL) => {
  const { invitation, member, organization: org, user } = authSchema;
  const inviterManagesOrg = db
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, invitation.organizationId),
        eq(member.userId, invitation.inviterId),
        or(
          holdsRole(member.role, "owner"),
          and(
            holdsRole(member.role, "admin"),
            sql`${holdsRole(invitation.role, "owner")} is not true`,
          ),
        ),
      ),
    );
  return db
    .select({
      id: invitation.id,
      email: invitation.email,
      role: invitation.role,
      expiresAt: invitation.expiresAt,
      organizationName: org.name,
      inviterRole: user.role,
    })
    .from(invitation)
    .innerJoin(org, eq(org.id, invitation.organizationId))
    .innerJoin(user, eq(user.id, invitation.inviterId))
    .where(
      and(
        match,
        eq(invitation.status, "pending"),
        gt(invitation.expiresAt, utcNow),
        isNull(org.suspendedAt),
        isActiveUser,
        or(holdsRole(user.role, "superadmin"), exists(inviterManagesOrg)),
      ),
    )
    .limit(1);
};

export const findPendingInvitation = async (db: CloudDatabase, id: string) =>
  (await selectPendingInvitations(db, eq(authSchema.invitation.id, id)))[0];

const isInvitedByAdmin = async (db: CloudDatabase, email: string) => {
  const { invitation, user } = authSchema;
  const rows = await selectPendingInvitations(
    db,
    and(sql`lower(${invitation.email}) = ${email}`, holdsRole(user.role, "superadmin"))!,
  );
  return rows.length > 0;
};

/** Its claims are read during the sign-in. Nothing reads the stored one, and it is not encrypted. */
const keepNoIdToken = async () => ({ data: { idToken: null } });

/** Where a session is opened with a password. */
const PASSWORD_PATHS = new Set(["/sign-in/email", "/sign-up/email", "/mfa/complete"]);

/** Organization endpoints that name no org, or where the active one is not what they act on. */
const IGNORES_ACTIVE_ORG = new Set([
  "/organization/create",
  "/organization/check-slug",
  "/organization/list",
  "/organization/list-user-invitations",
  "/organization/set-active",
  "/organization/accept-invitation",
  "/organization/reject-invitation",
  "/organization/cancel-invitation",
  "/organization/get-invitation",
]);

/**
 * Why an org the request names, by itself or through an invitation, refuses it: it is suspended, or
 * its sign-in rules want more of the caller. Those leave alone what somebody does to join an org or
 * to pick one, which shows nothing of it.
 */
const findOrgRefusal = async (
  db: CloudDatabase,
  ctx: { readonly path: string; readonly body?: unknown; readonly query?: unknown },
  caller: { readonly userId: string; readonly signIn: CabriCodeSignInFacts | null } | undefined,
  activeOrganizationId: string | null,
) => {
  const { invitation, organization: org } = authSchema;
  const sent = { ...(ctx.query as object | undefined), ...(ctx.body as object | undefined) };
  const text = (name: string) => {
    const value: unknown = Reflect.get(sent, name);
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  const invitationId =
    text("invitationId") ?? (ctx.path === "/organization/get-invitation" ? text("id") : undefined);
  const orgIds = [
    text("organizationId"),
    IGNORES_ACTIVE_ORG.has(ctx.path) ? undefined : activeOrganizationId,
  ].filter((id) => id != null);
  const slug = text("organizationSlug");
  const named = or(
    orgIds.length > 0 ? inArray(org.id, orgIds) : undefined,
    slug === undefined ? undefined : eq(org.slug, slug),
    invitationId === undefined
      ? undefined
      : inArray(
          org.id,
          db
            .select({ id: invitation.organizationId })
            .from(invitation)
            .where(eq(invitation.id, invitationId)),
        ),
  );
  if (named === undefined) return undefined;
  const rows = await db
    .select({ id: org.id })
    .from(org)
    .where(and(named, isNotNull(org.suspendedAt)))
    .limit(1);
  if (rows.length > 0) return "suspended";
  const joins = IGNORES_ACTIVE_ORG.has(ctx.path) && ctx.path !== "/organization/cancel-invitation";
  if (caller === undefined || joins) return undefined;
  const [refusing] = await findRefusingOrgs(db, caller.userId, caller.signIn, named);
  return refusing?.code;
};

/** Whether the org keeps API keys to those who manage it, and this person does not. */
const refusesApiKeysOf = async (db: CloudDatabase, userId: string, orgId: string) => {
  const { member, user } = authSchema;
  const rows = await db
    .select({ orgId: orgSettings.orgId })
    .from(orgSettings)
    .innerJoin(user, eq(user.id, userId))
    .leftJoin(member, and(eq(member.userId, user.id), eq(member.organizationId, orgSettings.orgId)))
    .where(
      and(
        eq(orgSettings.orgId, orgId),
        eq(orgSettings.allowMemberApiKeys, false),
        sql`${or(
          holdsRole(user.role, "superadmin"),
          holdsRole(member.role, "owner"),
          holdsRole(member.role, "admin"),
        )} is not true`,
      ),
    );
  return rows.length > 0;
};

/** Whether an owner's pending invitation would be replaced or canceled by someone who is none. */
const touchesOwnerInvitation = async (
  db: CloudDatabase,
  actorUserId: string,
  target: { readonly id: string } | { readonly orgId: string; readonly email: string },
) => {
  const { invitation, member, user } = authSchema;
  const managesOwners = db
    .select({ id: user.id })
    .from(user)
    .leftJoin(
      member,
      and(eq(member.userId, user.id), eq(member.organizationId, invitation.organizationId)),
    )
    .where(
      and(
        eq(user.id, actorUserId),
        or(holdsRole(user.role, "superadmin"), holdsRole(member.role, "owner")),
      ),
    );
  const rows = await db
    .select({ id: invitation.id })
    .from(invitation)
    .where(
      and(
        "id" in target
          ? eq(invitation.id, target.id)
          : and(
              eq(invitation.organizationId, target.orgId),
              sql`lower(${invitation.email}) = ${target.email.toLowerCase()}`,
            ),
        eq(invitation.status, "pending"),
        holdsRole(invitation.role, "owner"),
        notExists(managesOwners),
      ),
    )
    .limit(1);
  return rows.length > 0;
};

/**
 * The request behind an audit entry. Better Auth passes organization hooks no request, and names
 * the person changed rather than who changed them.
 */
const auditedRequest = new NodeAsyncHooks.AsyncLocalStorage<{
  readonly headers: Headers;
  readonly path: string;
  readonly actorUserId: string | undefined;
  readonly sessionId: string | undefined;
  readonly activeOrganizationId: string | null;
  /** The instance admin invited this address, which vouches that it belongs to the invitee. */
  invitedByAdmin?: boolean;
  /** The provider that vouched for the person signing in, and what it says of them. */
  sso?: SsoSignIn;
  /** What they gave besides their password. */
  mfa?: SecondFactor;
  /** How the person signed in who approved the device code that is traded for tokens. */
  deviceApproval?: CabriCodeSignInFacts | undefined;
}>();

export const makeAuth = (
  db: CloudDatabase,
  config: Pick<
    CloudConfig.CloudConfig["Service"],
    "publicOrigin" | "webOrigins" | "authSecret" | "previousAuthSecrets" | "allowPublicSignup"
  >,
  legacySecret?: Redacted.Redacted<string>,
) => {
  const webApp = config.webOrigins[0] ?? config.publicOrigin;
  const audit = (event: AuditEvent, ctx?: GenericEndpointContext | null) => {
    const request = auditedRequest.getStore();
    return recordAudit(db, {
      actorUserId:
        (ctx?.context.session ?? ctx?.context.newSession)?.user.id ?? request?.actorUserId ?? null,
      headers: request?.headers ?? ctx?.headers,
      ...event,
      metadata: { ...event.metadata, ...(request && { path: request.path }) },
    });
  };

  /**
   * The transaction Better Auth has open. A check it runs inside must use that one: waiting for a
   * second connection while holding the first locks up a busy pool.
   */
  const openTransaction = new NodeAsyncHooks.AsyncLocalStorage<CloudDatabase>();
  const adapterDb: CloudDatabase = Object.assign(Object.create(db) as CloudDatabase, {
    transaction: ((body, options) =>
      db
        .transaction((tx) => openTransaction.run(tx, () => body(tx)), options)
        .catch((cause: unknown) => {
          // Someone who accepts an invitation while their directory adds them.
          throw isUniqueViolation(cause, "member_organization_user_uidx") ? alreadyMember() : cause;
        })) satisfies CloudDatabase["transaction"],
  });

  /** Set below, once Better Auth has said which routes there are. */
  let routeOf: (path: string) => string | undefined = () => undefined;
  const auth = betterAuth({
    appName: "CabriCode",
    baseURL: config.publicOrigin,
    ...betterAuthSecrets(config, legacySecret),
    trustedOrigins: [...trustedOrigins(config)],
    telemetry: { enabled: false },
    database: drizzleAdapter(adapterDb, { provider: "pg", schema: authSchema, transaction: true }),
    emailAndPassword: { enabled: true },
    account: {
      encryptOAuthTokens: true,
      accountLinking: { trustedProviders: [], requireLocalEmailVerified: true },
    },
    user: {
      validateUserInfo: (data) => {
        const tx = openTransaction.getStore() ?? db;
        return checkSsoUser(tx, config, data, {
          isInvitedByAdmin: (email) => isInvitedByAdmin(tx, email),
          onSignIn: (signIn) => {
            const request = auditedRequest.getStore();
            if (request) request.sso = signIn;
          },
        });
      },
    },
    session: {
      expiresIn: 7 * 24 * 60 * 60,
      updateAge: 24 * 60 * 60,
      additionalFields: {
        authMethod: { type: "string", required: false, input: false, returned: false },
      },
    },
    advanced: {
      // Pages on tunnel hostnames can set cookies for a parent domain they share with the cloud.
      // Browsers refuse those under `__Host-`, but not under Better Auth's own `__Secure-`.
      ...(config.publicOrigin.startsWith("https://")
        ? {
            cookiePrefix: "__Host-cabricode",
            useSecureCookies: false,
            defaultCookieAttributes: { secure: true, sameSite: "lax", httpOnly: true, path: "/" },
          }
        : { cookiePrefix: "cabricode" }),
      crossSubDomainCookies: { enabled: false },
      disableCSRFCheck: false,
      // Better Auth turns this check off by itself when it detects a test run.
      disableOriginCheck: false,
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    rateLimit: {
      enabled: true,
      // Its own counting in the database blocks a client until it has been quiet for a window.
      customStorage: {
        consume: async (key, { max, window }) => {
          // `address|path`; a path may hold another bar.
          const split = key.indexOf("|");
          const route = routeOf(key.slice(split + 1));
          const { allowed, retryAfterSeconds } = await consumeRateLimit(db, {
            bucket: "auth",
            // Starts with the client's address.
            subject: hashSubject(config, `${key.slice(0, split)}|${route ?? "unknown"}`),
            ...(route === undefined ? UNKNOWN_ROUTE_LIMIT : { max, windowSeconds: window }),
          });
          return { allowed, retryAfter: allowed ? null : retryAfterSeconds };
        },
      },
      // Not used; it keeps the table in the generated schema.
      storage: "database",
      window: 60,
      max: 300,
      customRules: {
        "/sign-in/*": { window: 60, max: 10 },
        "/sign-up/*": { window: 60, max: 5 },
        "/admin-sso/*": { window: 60, max: 10 },
        "/organization/invite-member": { window: 60, max: 20 },
        "/device/code": { window: 60, max: 10 },
        "/device/approve": { window: 60, max: 10 },
        "/electron/token": { window: 60, max: 10 },
        // The CLI polls every five seconds while it waits for a device approval.
        "/oauth2/token": { window: 60, max: 60 },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        const request = auditedRequest.getStore();
        const text = (value: unknown) => (typeof value === "string" ? value : "");
        const slug: unknown =
          ctx.path === "/organization/create"
            ? ctx.body?.slug
            : ctx.path === "/organization/update"
              ? ctx.body?.data?.slug
              : undefined;
        if (typeof slug === "string" && !ORG_SLUG.test(slug)) {
          throw new APIError("BAD_REQUEST", { message: "Invalid organization slug." });
        }
        const caller = request?.actorUserId
          ? {
              userId: request.actorUserId,
              signIn: request.sessionId ? await findSignIn(db, request.sessionId) : null,
            }
          : undefined;
        if (ctx.path === "/device/approve" && caller?.signIn) {
          await rememberApproval(ctx, caller.userId, text(ctx.body?.userCode), caller.signIn);
        }
        if (request && ctx.path === "/oauth2/token" && ctx.body?.grant_type === DEVICE_CODE_GRANT) {
          request.deviceApproval = await findApproval(db, ctx, text(ctx.body.device_code));
        }
        const refusal = ctx.path?.startsWith("/organization/")
          ? await findOrgRefusal(db, ctx, caller, request?.activeOrganizationId ?? null)
          : // A key reaches every org of theirs, and nobody can tell how its owner had signed in.
            ctx.path === "/api-key/create" && caller
            ? (await findRefusingOrgs(db, caller.userId, caller.signIn))[0]?.code
            : undefined;
        if (refusal === "suspended") {
          throw new APIError("FORBIDDEN", {
            code: "ORGANIZATION_SUSPENDED",
            message: "The organization is suspended.",
          });
        }
        if (refusal) {
          throw new APIError(refusal === "MFA_REQUIRED" ? "FORBIDDEN" : "UNAUTHORIZED", {
            code: refusal,
            message: orgPolicyError(refusal).detail,
          });
        }
        // Better Auth lets an org's admins do both to an invitation they could not have sent.
        if (
          request?.actorUserId !== undefined &&
          (ctx.path === "/organization/invite-member" ||
            ctx.path === "/organization/cancel-invitation") &&
          (await touchesOwnerInvitation(
            db,
            request.actorUserId,
            ctx.path === "/organization/cancel-invitation"
              ? { id: text(ctx.body?.invitationId) }
              : {
                  orgId: text(ctx.body?.organizationId) || (request.activeOrganizationId ?? ""),
                  email: text(ctx.body?.email),
                },
          ))
        ) {
          throw new APIError("FORBIDDEN", {
            message: "Only an owner can manage the organization's owners.",
          });
        }
        // The person may activate another org and make one there, so each org also checks the key.
        if (
          ctx.path === "/api-key/create" &&
          request?.actorUserId !== undefined &&
          request.activeOrganizationId !== null &&
          (await refusesApiKeysOf(db, request.actorUserId, request.activeOrganizationId))
        ) {
          throw new APIError("FORBIDDEN", { message: API_KEYS_DISABLED });
        }
        const isSignUp = ctx.path === "/sign-up/email";
        if (!isSignUp && ctx.path !== "/sign-in/email") return;
        const email = text(ctx.body?.email);
        if (await requiresSso(db, email, { exceptSuperadmins: !isSignUp })) {
          throw new APIError("FORBIDDEN", {
            code: "SSO_REQUIRED",
            message: "Sign in with single sign-on for this email domain.",
          });
        }
        if (!isSignUp) return;
        const invitationId = ctx.headers?.get(INVITATION_HEADER);
        const invitation = invitationId ? await findPendingInvitation(db, invitationId) : undefined;
        // Anyone may invite any address to their own org, so only an instance admin's invitation
        // verifies the address, and lets in someone who has no account yet.
        const invitedByAdmin =
          invitation?.email.trim().toLowerCase() === email.trim().toLowerCase() &&
          isSuperadmin(invitation?.inviterRole);
        if (request) request.invitedByAdmin = invitedByAdmin;
        if (!invitedByAdmin && !config.allowPublicSignup) {
          throw new APIError("FORBIDDEN", {
            code: "INVITATION_REQUIRED",
            message:
              "Sign-up needs a pending invitation for this email address from an administrator of this server.",
          });
        }
      }),
      after: createAuthMiddleware(async (ctx) => {
        // A refreshed token takes over what its first one says.
        if (ctx.path !== "/oauth2/token" || ctx.body?.grant_type === "refresh_token") return;
        const issued: unknown = ctx.context.returned;
        const refreshToken: unknown =
          typeof issued === "object" && issued !== null && Reflect.get(issued, "refresh_token");
        if (typeof refreshToken !== "string") return;
        await recordSignIn(db, refreshToken, auditedRequest.getStore()?.deviceApproval);
      }),
    },
    databaseHooks: {
      user: {
        create: {
          before: async () =>
            auditedRequest.getStore()?.invitedByAdmin
              ? { data: { emailVerified: true } }
              : undefined,
          after: async (user, ctx) => {
            const orgId = await ensureDefaultOrg(db, user);
            const request = auditedRequest.getStore();
            if (request?.sso) await autoProvision(db, user.id, request.sso, request.headers);
            await audit(
              {
                action: "user.created",
                orgId,
                actorUserId: ctx?.context.session?.user.id ?? user.id,
                targetType: "user",
                targetId: user.id,
              },
              ctx,
            );
          },
        },
        update: {
          after: async (user, ctx) => {
            await audit(
              {
                action: "user.updated",
                targetType: "user",
                targetId: user.id,
                metadata: { role: user.role, banned: user.banned, email: user.email },
              },
              ctx,
            );
          },
        },
        delete: {
          after: (user, ctx) =>
            audit({ action: "user.deleted", targetType: "user", targetId: user.id }, ctx),
        },
      },
      session: {
        create: {
          before: async (session, ctx) => {
            // Before there is a session: the right password alone must leave nothing to steal.
            if (ctx?.path === "/sign-in/email" && (await isMfaEnabled(db, session.userId))) {
              await withholdSession(db, session.userId);
            }
            // One made from another session brings its own.
            if (session.authMethod !== undefined) return undefined;
            const byPassword = PASSWORD_PATHS.has(ctx?.path ?? "");
            const authMethod = auditedRequest.getStore()?.sso ? "sso" : byPassword && "password";
            return { data: { authMethod: authMethod || null } };
          },
          after: async (session, ctx) => {
            const request = auditedRequest.getStore();
            // Before the browser gets the session, so that it never has a role someone lost.
            if (request?.sso) await applyGroups(db, session.userId, request.sso, request.headers);
            // Not in `before`: a sign-up opens its session before the user's own org exists.
            const activeOrganizationId = await findDefaultOrg(db, session.userId);
            await db
              .update(authSchema.session)
              .set({ activeOrganizationId: activeOrganizationId ?? null })
              .where(
                and(
                  eq(authSchema.session.id, session.id),
                  isNull(authSchema.session.activeOrganizationId),
                ),
              );
            await audit(
              {
                action: "session.created",
                actorUserId: session.userId,
                targetType: "session",
                targetId: session.id,
                ...(request?.mfa && { metadata: { mfa: request.mfa } }),
              },
              ctx,
            );
          },
        },
        delete: {
          after: (session, ctx) =>
            audit(
              {
                action: "session.revoked",
                targetType: "session",
                targetId: session.id,
                metadata: { userId: session.userId },
              },
              ctx,
            ),
        },
      },
      account: {
        create: {
          before: keepNoIdToken,
          after: (account, ctx) =>
            audit(
              {
                action: "account.linked",
                targetType: "user",
                targetId: account.userId,
                metadata: { providerId: account.providerId },
              },
              ctx,
            ),
        },
        update: {
          before: keepNoIdToken,
          after: (account, ctx) =>
            audit(
              {
                action: "account.updated",
                targetType: "user",
                targetId: account.userId,
                metadata: { providerId: account.providerId },
              },
              ctx,
            ),
        },
        delete: {
          after: (account, ctx) =>
            audit(
              {
                action: "account.unlinked",
                targetType: "user",
                targetId: account.userId,
                metadata: { providerId: account.providerId },
              },
              ctx,
            ),
        },
      },
    },
    plugins: [
      organization({
        roles: { ...defaultRoles, viewer: memberAc },
        // Its issues and linked machines would go with it. Suspending the org is reversible.
        disableOrganizationDeletion: true,
        invitationExpiresIn: 7 * 24 * 60 * 60,
        cancelPendingInvitationsOnReInvite: true,
        schema: {
          organization: {
            additionalFields: {
              suspendedAt: { type: "date", required: false, input: false, returned: false },
              suspendedReason: { type: "string", required: false, input: false, returned: false },
            },
          },
        },
        organizationHooks: {
          afterCreateOrganization: async ({ organization: org, user }) => {
            await createDefaultScope(db, org);
            await audit({
              action: "organization.created",
              orgId: org.id,
              actorUserId: user.id,
              targetType: "organization",
              targetId: org.id,
            });
          },
          afterUpdateOrganization: async ({ organization: org, user }) => {
            if (org === null) return;
            await audit({
              action: "organization.updated",
              orgId: org.id,
              actorUserId: user.id,
              targetType: "organization",
              targetId: org.id,
            });
          },
          afterAddMember: ({ member, organization: org }) =>
            audit({
              action: "member.added",
              orgId: org.id,
              targetType: "user",
              targetId: member.userId,
              metadata: { role: member.role },
            }),
          afterRemoveMember: ({ member, organization: org }) =>
            audit({
              action: "member.removed",
              orgId: org.id,
              targetType: "user",
              targetId: member.userId,
            }),
          afterUpdateMemberRole: ({ member, previousRole, organization: org }) =>
            audit({
              action: "member.role_changed",
              orgId: org.id,
              targetType: "user",
              targetId: member.userId,
              metadata: { from: previousRole, to: member.role },
            }),
          afterCreateInvitation: ({ invitation, inviter, organization: org }) =>
            audit({
              action: "invitation.created",
              orgId: org.id,
              actorUserId: inviter.id,
              targetType: "invitation",
              targetId: invitationRef(invitation.id),
              metadata: { email: invitation.email, role: invitation.role },
            }),
          beforeAcceptInvitation: async ({ invitation, user }) => {
            if (!(await findPendingInvitation(db, invitation.id))) {
              throw new APIError("BAD_REQUEST", {
                code: "INVITATION_NOT_FOUND",
                message: "Invitation not found",
              });
            }
            const { member } = authSchema;
            const [held] = await db
              .select({ id: member.id })
              .from(member)
              .where(
                and(
                  eq(member.organizationId, invitation.organizationId),
                  eq(member.userId, user.id),
                ),
              );
            if (held) throw alreadyMember();
          },
          afterAcceptInvitation: ({ invitation, user, organization: org }) =>
            audit({
              action: "invitation.accepted",
              orgId: org.id,
              actorUserId: user.id,
              targetType: "invitation",
              targetId: invitationRef(invitation.id),
              metadata: { role: invitation.role },
            }),
          afterRejectInvitation: ({ invitation, user, organization: org }) =>
            audit({
              action: "invitation.rejected",
              orgId: org.id,
              actorUserId: user.id,
              targetType: "invitation",
              targetId: invitationRef(invitation.id),
            }),
          afterCancelInvitation: ({ invitation, cancelledBy, organization: org }) =>
            audit({
              action: "invitation.canceled",
              orgId: org.id,
              actorUserId: cancelledBy.id,
              targetType: "invitation",
              targetId: invitationRef(invitation.id),
            }),
        },
      }),
      admin({
        roles: { superadmin: adminAc, user: userAc },
        adminRoles: ["superadmin"],
        defaultRole: "user",
      }),
      jwt({
        disableSettingJwtHeader: true,
        jwt: {
          issuer: config.publicOrigin,
          audience: SESSION_JWT_AUDIENCE,
          expirationTime: "15m",
          getSubject: ({ user }) => user.id,
          definePayload: ({ session }) => ({ sid: session.id }),
        },
      }),
      bearer(),
      // Issue polling makes several requests a second at worst; the default is ten a day.
      linked(
        apiKey({
          defaultPrefix: "cabri_",
          rateLimit: { enabled: true, timeWindow: 60_000, maxRequests: 1_200 },
        }),
      ),
      linked(
        oauthProvider({
          loginPage: `${webApp}/sign-in`,
          consentPage: `${webApp}/oauth/consent`,
          scopes: ["openid", "profile", "email", "offline_access"],
          // Two CLI processes may refresh at once; the second must not revoke the session.
          refreshTokenReuseInterval: 30,
          // Only the seeded CLI client exists.
          clientPrivileges: async () => false,
        }),
      ),
      linked(oauthDeviceAuthorization({ verificationUri: `${webApp}/device` })),
      sso(db, config),
      adminSso(config),
      samlSso(db, config),
      mfaSignIn(db, config, (factor) => {
        const request = auditedRequest.getStore();
        if (request) request.mfa = factor;
      }),
      electron(),
      expo(),
    ],
  });
  routeOf = matchRoutes(Object.values(auth.api));
  return {
    ...auth,
    handler: async (received: Request) => {
      const headers = renewSignatures(config, received.headers);
      const request = headers === received.headers ? received : new Request(received, { headers });
      const path = new URL(request.url).pathname;
      if (REPLACED_PATH.test(path)) return new Response(null, { status: 404 });
      // Asked here because our own hooks run before the plugin that reads bearer tokens.
      const session = /^\/api\/auth\/(organization\/|api-key\/|device\/approve$)/.test(path)
        ? await auth.api.getSession({ headers, query: { disableRefresh: true } })
        : null;
      const actor = {
        actorUserId: session?.user.id,
        sessionId: session?.session.id,
        activeOrganizationId: session?.session.activeOrganizationId ?? null,
      };
      return auditedRequest.run({ headers, path, ...actor }, () => auth.handler(request));
    },
  };
};
export type CloudAuth = ReturnType<typeof makeAuth>;

/** Registers the public OAuth client the `cabricode` CLI signs in with. */
export const seedCliClient = async (db: CloudDatabase): Promise<void> => {
  const { oauthClient } = authSchema;
  const client = {
    name: "CabriCode CLI",
    redirectUris: [CLI_LOOPBACK_REDIRECT_URI],
    grantTypes: ["authorization_code", "refresh_token", DEVICE_CODE_GRANT],
    responseTypes: ["code"],
    scopes: ["openid", "profile", "email", "offline_access"],
    tokenEndpointAuthMethod: "none",
    type: "native",
    public: true,
    requirePKCE: true,
    updatedAt: utcNow,
  };
  await db
    .insert(oauthClient)
    .values({
      id: NodeCrypto.randomUUID(),
      clientId: CLI_OAUTH_CLIENT_ID,
      createdAt: utcNow,
      ...client,
    })
    .onConflictDoUpdate({ target: oauthClient.clientId, set: client });
};
