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
import { and, eq, exists, gt, isNull, notExists, or, sql } from "drizzle-orm";
import * as Redacted from "effect/Redacted";

import type * as CloudConfig from "../config.ts";
import { type CloudDatabase, utcNow } from "../db.ts";
import * as authSchema from "../persistence/auth-schema.ts";
import { type AuditEvent, CLIENT_IP_HEADER, invitationRef, recordAudit } from "./audit.ts";
import { electron } from "./electron.ts";
import { expo } from "./expo.ts";
import {
  createDefaultScope,
  ensureDefaultOrg,
  findDefaultOrg,
  holdsRole,
  isActiveUser,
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

/**
 * Better Auth's own endpoints that `/v1/admin` replaces. They skip the locks behind the last owner
 * and the last superadmin, leave tunnels and grants open, and some write no audit entry.
 */
const REPLACED_PATH =
  /^\/api\/auth\/(admin|organization\/(update-member-role|remove-member|delete|leave))(\/|$)/;

const isSuperadmin = (role: string | null | undefined) => parseRoles(role ?? "").has("superadmin");

/** The pending invitation `id` names, unless it expired or whoever sent it could not send it now. */
export const findPendingInvitation = async (db: CloudDatabase, id: string) => {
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
        isActiveUser,
        or(holdsRole(user.role, "superadmin"), exists(inviterManagesOrg)),
      ),
    )
    .limit(1);
  return row;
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
  readonly activeOrganizationId: string | null;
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
        const request = auditedRequest.getStore();
        const text = (value: unknown) => (typeof value === "string" ? value : "");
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
        if (ctx.path !== "/sign-up/email") return;
        const invitationId = ctx.headers?.get(INVITATION_HEADER);
        const invitation = invitationId ? await findPendingInvitation(db, invitationId) : undefined;
        const email = text(ctx.body?.email);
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
          beforeAcceptInvitation: async ({ invitation }) => {
            if (await findPendingInvitation(db, invitation.id)) return;
            throw new APIError("BAD_REQUEST", {
              code: "INVITATION_NOT_FOUND",
              message: "Invitation not found",
            });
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
      electron(),
      expo(),
    ],
  });
  return {
    ...auth,
    handler: async (request: Request) => {
      const { headers } = request;
      const path = new URL(request.url).pathname;
      if (REPLACED_PATH.test(path)) return new Response(null, { status: 404 });
      // Asked here because our own hooks run before the plugin that reads bearer tokens.
      const session = path.startsWith("/api/auth/organization/")
        ? await auth.api.getSession({ headers, query: { disableRefresh: true } })
        : null;
      const actor = {
        actorUserId: session?.user.id,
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
