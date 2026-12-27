// oxlint-disable effecttsgo/node-builtin-import -- Better Auth callbacks run outside the Effect runtime.
import * as NodeAsyncHooks from "node:async_hooks";
import * as NodeCrypto from "node:crypto";

import { apiKey } from "@better-auth/api-key";
import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import { oauthDeviceAuthorization, oauthProvider } from "@better-auth/oauth-provider";
import { betterAuth, type BetterAuthPlugin, type GenericEndpointContext } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { admin, bearer, jwt, organization } from "better-auth/plugins";
import { adminAc, userAc } from "better-auth/plugins/admin/access";
import { defaultRoles, memberAc } from "better-auth/plugins/organization/access";
import { and, eq, gt, isNull } from "drizzle-orm";
import * as Redacted from "effect/Redacted";

import type * as CloudConfig from "../config.ts";
import { type CloudDatabase, utcNow } from "../db.ts";
import * as authSchema from "../persistence/auth-schema.ts";
import { type AuditEvent, CLIENT_IP_HEADER, recordAudit } from "./audit.ts";
import { electron } from "./electron.ts";
import { expo } from "./expo.ts";
import {
  createDefaultScope,
  ensureDefaultOrg,
  findDefaultOrg,
  parseRoles,
} from "./organizations.ts";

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
const NATIVE_ORIGINS = ["cabricode:/", "cabricode://", "cabricode-dev:/", "cabricode-dev://"];

export const trustedOrigins = (
  config: Pick<CloudConfig.CloudConfig["Service"], "publicOrigin" | "webOrigins">,
): ReadonlyArray<string> => [config.publicOrigin, ...config.webOrigins, ...NATIVE_ORIGINS];

/** pnpm links these packages to another copy of the same core version, whose types do not unify. */
const linked = <P>(plugin: P) => plugin as P & Omit<BetterAuthPlugin, "endpoints">;

/** Better Auth's own admin endpoints: they skip the last-superadmin guard and leave tunnels open. */
const PLUGIN_ADMIN_PATH = /^\/api\/auth\/admin(\/|$)/;

const INSTANCE_ADMIN_ROLES = ["superadmin", "admin"];
const isInstanceAdmin = (role: string | null | undefined) => {
  const roles = parseRoles(role ?? "");
  return INSTANCE_ADMIN_ROLES.some((admin) => roles.has(admin));
};

/** The pending invitation `id` names, unless it expired. */
export const findPendingInvitation = async (db: CloudDatabase, id: string) => {
  const { invitation, organization: org, user } = authSchema;
  const [row] = await db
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
        eq(invitation.id, id),
        eq(invitation.status, "pending"),
        gt(invitation.expiresAt, utcNow),
      ),
    )
    .limit(1);
  return row;
};

/**
 * The request behind an audit entry. Better Auth passes organization hooks no request, and names
 * the person changed rather than who changed them.
 */
const auditedRequest = new NodeAsyncHooks.AsyncLocalStorage<{
  readonly headers: Headers;
  readonly path: string;
  readonly actorUserId: string | undefined;
  /** The instance admin invited this address, which vouches that it belongs to the invitee. */
  invitedByAdmin?: boolean;
}>();

export const makeAuth = (
  db: CloudDatabase,
  config: Pick<
    CloudConfig.CloudConfig["Service"],
    "publicOrigin" | "webOrigins" | "authSecret" | "allowPublicSignup"
  >,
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

  const auth = betterAuth({
    appName: "CabriCode",
    baseURL: config.publicOrigin,
    secret: Redacted.value(config.authSecret),
    trustedOrigins: [...trustedOrigins(config)],
    telemetry: { enabled: false },
    database: drizzleAdapter(db, { provider: "pg", schema: authSchema, transaction: true }),
    emailAndPassword: { enabled: true },
    account: { encryptOAuthTokens: true },
    session: { expiresIn: 7 * 24 * 60 * 60, updateAge: 24 * 60 * 60 },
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
      storage: "database",
      window: 60,
      max: 300,
      customRules: {
        "/sign-in/*": { window: 60, max: 10 },
        "/sign-up/*": { window: 60, max: 5 },
        "/change-password": { window: 60, max: 5 },
        "/device/code": { window: 60, max: 10 },
        "/device/approve": { window: 60, max: 10 },
        "/electron/token": { window: 60, max: 10 },
        // The CLI polls every five seconds while it waits for a device approval.
        "/oauth2/token": { window: 60, max: 60 },
      },
    },
    hooks: {
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/sign-up/email") return;
        const request = auditedRequest.getStore();
        const invitationId = ctx.headers?.get(INVITATION_HEADER);
        const invitation = invitationId ? await findPendingInvitation(db, invitationId) : undefined;
        const email = typeof ctx.body?.email === "string" ? ctx.body.email : "";
        // Anyone may invite any address to their own org, so only an instance admin's invitation
        // verifies the address, and lets in someone who has no account yet.
        const invitedByAdmin =
          invitation?.email.trim().toLowerCase() === email.trim().toLowerCase() &&
          isInstanceAdmin(invitation?.inviterRole);
        if (request) request.invitedByAdmin = invitedByAdmin;
        if (!invitedByAdmin && !config.allowPublicSignup) {
          throw new APIError("FORBIDDEN", {
            code: "INVITATION_REQUIRED",
            message:
              "Sign-up needs a pending invitation for this email address from an administrator of this server.",
          });
        }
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
          after: async (session, ctx) => {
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
        // Its issues and linked machines would go with it. Phase 2 suspends orgs instead.
        disableOrganizationDeletion: true,
        invitationExpiresIn: 7 * 24 * 60 * 60,
        cancelPendingInvitationsOnReInvite: true,
        schema: {
          organization: {
            additionalFields: {
              suspendedAt: { type: "date", required: false, input: false, returned: false },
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
              targetId: invitation.id,
              metadata: { email: invitation.email, role: invitation.role },
            }),
          afterAcceptInvitation: ({ invitation, user, organization: org }) =>
            audit({
              action: "invitation.accepted",
              orgId: org.id,
              actorUserId: user.id,
              targetType: "invitation",
              targetId: invitation.id,
              metadata: { role: invitation.role },
            }),
          afterRejectInvitation: ({ invitation, user, organization: org }) =>
            audit({
              action: "invitation.rejected",
              orgId: org.id,
              actorUserId: user.id,
              targetType: "invitation",
              targetId: invitation.id,
            }),
          afterCancelInvitation: ({ invitation, cancelledBy, organization: org }) =>
            audit({
              action: "invitation.canceled",
              orgId: org.id,
              actorUserId: cancelledBy.id,
              targetType: "invitation",
              targetId: invitation.id,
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
      electron(),
      expo(),
    ],
  });
  return {
    ...auth,
    handler: async (request: Request) => {
      const { headers } = request;
      const path = new URL(request.url).pathname;
      // Administration goes through `/v1/admin` alone.
      if (PLUGIN_ADMIN_PATH.test(path)) return new Response(null, { status: 404 });
      // Asked here because our own hooks run before the plugin that reads bearer tokens.
      const session = path.startsWith("/api/auth/organization/")
        ? await auth.api.getSession({ headers, query: { disableRefresh: true } })
        : null;
      return auditedRequest.run({ headers, path, actorUserId: session?.user.id }, () =>
        auth.handler(request),
      );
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
