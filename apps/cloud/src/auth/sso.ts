// oxlint-disable effecttsgo/node-builtin-import -- Better Auth hooks run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";

import type { AuthContext, BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import { and, asc, eq, isNull } from "drizzle-orm";
import * as Schema from "effect/Schema";

import type * as CloudConfig from "../config.ts";
import { type CloudDatabase, utcNow } from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { ssoProviders } from "../persistence/schema.ts";
import { type AuditHeaders, recordAudit } from "./audit.ts";
import { isActiveUser } from "./organizations.ts";
import { decryptClientSecret } from "./ssoCrypto.ts";

const DISCOVERY_TIMEOUT_MS = 10_000;

const Discovery = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  jwks_uri: Schema.String,
  id_token_signing_alg_values_supported: Schema.NonEmptyArray(Schema.String),
});
const decodeDiscovery = Schema.decodeUnknownPromise(Discovery);

/** `message` says what is wrong with the provider, for the superadmin who configures it. */
export class DiscoveryError extends Schema.TaggedError<DiscoveryError>()("DiscoveryError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

const discoveryUrl = (issuer: string) =>
  `${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;

/**
 * Reads what the issuer says about itself. Rejects unless it names exactly the issuer configured:
 * another one's tokens would be accepted otherwise.
 */
export const discover = async (issuer: string, fetch: typeof globalThis.fetch) => {
  const response = await fetch(discoveryUrl(issuer), {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS),
  }).catch((cause) => {
    throw new DiscoveryError({ detail: "The issuer could not be reached.", cause });
  });
  if (!response.ok) {
    throw new DiscoveryError({
      detail: `The issuer answered its discovery document with status ${response.status}.`,
    });
  }
  const discovery = await response
    .json()
    .then(decodeDiscovery)
    .catch((cause) => {
      throw new DiscoveryError({
        detail: "The issuer has no usable OpenID Connect discovery document.",
        cause,
      });
    });
  if (discovery.issuer !== issuer) {
    throw new DiscoveryError({
      detail: `The discovery document names another issuer: ${discovery.issuer.slice(0, 200)}`,
    });
  }
  return discovery;
};

type Config = Pick<CloudConfig.CloudConfig["Service"], "authSecret" | "allowPublicSignup">;
type ProviderRow = typeof ssoProviders.$inferSelect;
type SocialProvider = AuthContext["socialProviders"][number];

const findEnabledProvider = async (
  db: CloudDatabase,
  providerId: string,
): Promise<ProviderRow | undefined> => {
  const [row] = await db
    .select()
    .from(ssoProviders)
    .where(and(eq(ssoProviders.providerId, providerId), eq(ssoProviders.enabled, true)));
  return row;
};

export const listEnabledProviders = (db: CloudDatabase) =>
  db
    .select({
      providerId: ssoProviders.providerId,
      displayName: ssoProviders.displayName,
      kind: ssoProviders.kind,
    })
    .from(ssoProviders)
    .where(eq(ssoProviders.enabled, true))
    .orderBy(asc(ssoProviders.displayName), asc(ssoProviders.providerId));

const buildProvider = async (
  row: ProviderRow,
  config: Config,
  context: AuthContext,
): Promise<SocialProvider | undefined> => {
  await discover(row.issuer, globalThis.fetch);
  const plugin = genericOAuth({
    config: [
      {
        providerId: row.providerId,
        name: row.displayName,
        discoveryUrl: discoveryUrl(row.issuer),
        clientId: row.clientId,
        clientSecret: decryptClientSecret(
          config.authSecret,
          row.providerId,
          row.clientSecretEncrypted,
        ),
        scopes: [...row.scopes],
        pkce: true,
        requireIdTokenVerification: true,
        // Better Auth links to an existing account only when the address counts as verified.
        ...(row.trustEmailClaim && { mapProfileToUser: () => ({ emailVerified: true }) }),
      },
    ],
  });
  const built = await plugin.init({ ...context, socialProviders: [] });
  const provider = built.context.socialProviders[0];
  // It read the document a second time.
  return provider?.issuer === row.issuer ? provider : undefined;
};

/** Parameters of `/sign-in/social` that would let the browser change what is asked of the provider. */
const REFUSED_PARAMETERS = ["idToken", "scopes", "additionalParams"];

/**
 * Single sign-on through the providers stored in the database. They are read on every request, so
 * disabling one ends it at once, for sign-ins under way too. Only these two endpoints see them:
 * nobody links a provider to an account by hand.
 */
export const sso = (db: CloudDatabase, config: Config) => {
  /** By provider; replaced when the row changes. */
  const built = new Map<
    string,
    { readonly updatedAt: number; readonly provider: SocialProvider }
  >();
  const load = async (providerId: string, context: AuthContext) => {
    const row = await findEnabledProvider(db, providerId);
    if (!row) return undefined;
    const updatedAt = row.updatedAt.getTime();
    const cached = built.get(providerId);
    if (cached?.updatedAt === updatedAt) return cached.provider;
    const provider = await buildProvider(row, config, context).catch((error) => {
      context.logger.error(`Single sign-on provider "${providerId}" is not usable`, error);
      return undefined;
    });
    if (provider) built.set(providerId, { updatedAt, provider });
    return provider;
  };
  return {
    id: "cabricode-sso",
    hooks: {
      before: [
        {
          matcher: ({ path }) => path === "/sign-in/social" || path === "/callback/:id",
          handler: createAuthMiddleware(async (ctx) => {
            const isSignIn = ctx.path === "/sign-in/social";
            if (isSignIn && REFUSED_PARAMETERS.some((name) => ctx.body?.[name] !== undefined)) {
              throw new APIError("BAD_REQUEST", {
                code: "INVALID_SSO_REQUEST",
                message: `Single sign-on does not accept ${REFUSED_PARAMETERS.join(", ")}.`,
              });
            }
            const providerId: unknown = isSignIn ? ctx.body?.provider : ctx.params?.id;
            const provider =
              typeof providerId === "string" ? await load(providerId, ctx.context) : undefined;
            return { context: { context: { socialProviders: provider ? [provider] : [] } } };
          }),
        },
      ],
    },
  } satisfies BetterAuthPlugin;
};

/** What a new account gets from the provider it was created through. */
export interface AutoProvision {
  readonly providerId: string;
  readonly orgId: string;
  readonly role: ProviderRow["defaultRole"];
}

type ValidateUserInfo = NonNullable<NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]>;
type UserInfo = Parameters<ValidateUserInfo>[0];

const refuse = (error: string, errorDescription: string) => ({ error, errorDescription });

/** Decides who may sign in through a provider. Everyone who does passes here, every time. */
export const checkSsoUser = async (
  db: CloudDatabase,
  config: Config,
  { user: info, source }: UserInfo,
  {
    isInvitedByAdmin,
    onAutoProvision,
  }: {
    readonly isInvitedByAdmin: (email: string) => Promise<boolean>;
    readonly onAutoProvision: (provision: AutoProvision) => void;
  },
) => {
  if (source.method !== "oauth") return undefined;
  const row = await findEnabledProvider(db, source.oauth?.providerId ?? "");
  if (!row) return refuse("sso_provider_disabled", "This sign-in provider is not available.");
  const email = (info.email ?? "").trim().toLowerCase();
  if (info.emailVerified !== true && !row.trustEmailClaim) {
    return refuse("email_not_verified", "The provider has not verified your email address.");
  }
  if (!row.domains.includes(email.slice(email.lastIndexOf("@") + 1))) {
    return refuse("email_domain_not_allowed", "Your email address may not use this provider.");
  }
  if (source.action !== "create-user") {
    const [active] = await db
      .select({ emailVerified: user.emailVerified })
      .from(user)
      .where(and(eq(user.id, String(info.id)), isActiveUser));
    if (!active) return refuse("account_disabled", "This account is not active.");
    // Whoever signed up with an address they never proved must not share the account of its owner.
    if (source.action === "link-account" && !active.emailVerified) {
      return refuse("account_not_linked", "This account's own email address is not verified.");
    }
    return undefined;
  }
  const [target] =
    row.autoProvisionOrgId === null
      ? []
      : await db
          .select({ orgId: organization.id })
          .from(organization)
          .where(
            and(eq(organization.id, row.autoProvisionOrgId), isNull(organization.suspendedAt)),
          );
  if (!target && !config.allowPublicSignup && !(await isInvitedByAdmin(email))) {
    return refuse("invitation_required", "Ask an administrator of this server for an invitation.");
  }
  if (target) onAutoProvision({ ...target, providerId: row.providerId, role: row.defaultRole });
  return undefined;
};

/** Adds the account just created to the org its provider names, unless that was suspended since. */
export const autoProvision = (
  db: CloudDatabase,
  userId: string,
  { providerId, orgId, role }: AutoProvision,
  headers: AuditHeaders,
) =>
  db.transaction(async (tx) => {
    const [org] = await tx
      .select({ id: organization.id })
      .from(organization)
      .where(and(eq(organization.id, orgId), isNull(organization.suspendedAt)))
      .for("share");
    if (!org) return;
    await tx.insert(member).values({
      id: NodeCrypto.randomUUID(),
      organizationId: orgId,
      userId,
      role,
      createdAt: utcNow,
    });
    await recordAudit(tx, {
      action: "member.added",
      orgId,
      actorUserId: userId,
      targetType: "user",
      targetId: userId,
      metadata: { role, ssoProviderId: providerId },
      headers,
    });
  });
