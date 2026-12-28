// oxlint-disable effecttsgo/node-builtin-import -- Better Auth hooks run outside the Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";

import type { AuthContext, BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import { and, asc, eq, isNull } from "drizzle-orm";
import * as Schema from "effect/Schema";
import { createRemoteJWKSet, decodeJwt } from "jose";

import type * as CloudConfig from "../config.ts";
import { type CloudDatabase, utcNow } from "../db.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import { ssoProviders } from "../persistence/schema.ts";
import { type AuditHeaders, recordAudit } from "./audit.ts";
import { isActiveUser } from "./organizations.ts";
import { decryptClientSecret } from "./ssoCrypto.ts";

const FETCH_TIMEOUT_MS = 10_000;
/** Real documents take a few kilobytes. */
const MAX_DOCUMENT_BYTES = 256 * 1024;

const Discovery = Schema.Struct({
  issuer: Schema.String,
  authorization_endpoint: Schema.String,
  token_endpoint: Schema.String,
  userinfo_endpoint: Schema.optional(Schema.String),
  jwks_uri: Schema.String,
  id_token_signing_alg_values_supported: Schema.NonEmptyArray(Schema.String),
});
const decodeDiscovery = Schema.decodeUnknownPromise(Discovery);

interface UserProfile {
  readonly sub?: string | undefined;
  readonly picture?: string | undefined;
  readonly email_verified?: unknown;
}
const decodeUserProfile = Schema.decodeUnknownPromise(
  Schema.Struct({
    sub: Schema.String,
    email: Schema.optional(Schema.String),
    email_verified: Schema.optional(Schema.Unknown),
    name: Schema.optional(Schema.String),
    picture: Schema.optional(Schema.String),
  }),
);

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

const loopback = new NodeNet.BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");
/** Networks that only this server can reach, cloud metadata services among them. */
const internal = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  internal.addSubnet(network, prefix, "ipv4");
}
internal.addAddress("::", "ipv6");
internal.addSubnet("fc00::", 7, "ipv6");
internal.addSubnet("fe80::", 10, "ipv6");

/** `URL` has already turned other spellings of an IPv4 address, such as `0x7f.1`, into this one. */
const placeOf = ({ hostname }: URL) => {
  const host = hostname.replace(/^\[|\]$|\.$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  const version = NodeNet.isIP(host);
  if (version === 0) return "public";
  // These also find an IPv4 address written as an IPv6 one.
  const family = version === 4 ? "ipv4" : "ipv6";
  if (loopback.check(host, family)) return "loopback";
  return internal.check(host, family) ? "internal" : "public";
};

/**
 * Whether the server may send requests to `url`: over HTTPS to a public address, and to this
 * machine only for a provider that runs on it.
 * shortcut: a name that resolves to an internal address passes, because self-hosted providers often
 * have one; check the address on connecting if issuers ever come from someone but a superadmin.
 */
const mayContact = (url: string, issuer: string) => {
  if (!URL.canParse(url)) return false;
  const target = new URL(url);
  const place = placeOf(target);
  if (place === "loopback") {
    return /^https?:$/.test(target.protocol) && placeOf(new URL(issuer)) === "loopback";
  }
  return place === "public" && target.protocol === "https:";
};

const fetchDocument = (
  url: string,
  fetch: typeof globalThis.fetch,
  headers: Readonly<Record<string, string>> = {},
) =>
  fetch(url, {
    headers: { accept: "application/json", ...headers },
    // One could lead to an address that was refused here.
    redirect: "error",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

const readJson = async (response: Response): Promise<unknown> => {
  const chunks: Array<Uint8Array> = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    // Leaving the loop cancels the download.
    if (size > MAX_DOCUMENT_BYTES) throw new Error("The document is too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
};

/**
 * Reads what the issuer says about itself. Rejects unless it names exactly the issuer configured,
 * or another one's tokens would be accepted, and only addresses this server may contact.
 */
export const discover = async (issuer: string, fetch: typeof globalThis.fetch) => {
  if (!mayContact(issuer, issuer)) {
    throw new DiscoveryError({ detail: "The issuer's address is not allowed." });
  }
  const response = await fetchDocument(discoveryUrl(issuer), fetch).catch((cause) => {
    throw new DiscoveryError({ detail: "The issuer could not be reached.", cause });
  });
  if (!response.ok) {
    throw new DiscoveryError({
      detail: `The issuer answered its discovery document with status ${response.status}.`,
    });
  }
  const discovery = await readJson(response)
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
  for (const name of [
    "authorization_endpoint",
    "token_endpoint",
    "userinfo_endpoint",
    "jwks_uri",
  ] as const) {
    const url = discovery[name];
    if (url !== undefined && !mayContact(url, issuer)) {
      throw new DiscoveryError({
        detail: `The discovery document's ${name} is not allowed: ${url.slice(0, 200)}`,
      });
    }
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
  const discovery = await discover(row.issuer, globalThis.fetch);
  // Without `discoveryUrl`, which it would fetch again with none of the checks above.
  const plugin = genericOAuth({
    config: [
      {
        providerId: row.providerId,
        name: row.displayName,
        authorizationUrl: discovery.authorization_endpoint,
        tokenUrl: discovery.token_endpoint,
        accountSubject: ({ profile }) => String(profile.id),
        // Called once the ID token below is verified. Its own version follows redirects.
        getUserInfo: async ({ idToken, accessToken }) => {
          if (!idToken) return null;
          const claims = decodeJwt(idToken);
          const profile: UserProfile | null =
            claims.email || !discovery.userinfo_endpoint
              ? claims
              : await fetchDocument(discovery.userinfo_endpoint, globalThis.fetch, {
                  authorization: `Bearer ${accessToken}`,
                })
                  .then(readJson)
                  .then(decodeUserProfile)
                  .catch(() => null);
          if (!profile || profile.sub !== claims.sub) return null;
          return {
            ...profile,
            id: claims.sub,
            image: profile.picture,
            emailVerified: profile.email_verified === true || profile.email_verified === "true",
          };
        },
        clientId: row.clientId,
        clientSecret: decryptClientSecret(
          config.authSecret,
          row.providerId,
          row.clientSecretEncrypted,
        ),
        scopes: [...new Set(["openid", ...row.scopes])],
        pkce: true,
        // Better Auth links to an existing account only when the address counts as verified.
        ...(row.trustEmailClaim && { mapProfileToUser: () => ({ emailVerified: true }) }),
      },
    ],
  });
  const built = await plugin.init({ ...context, socialProviders: [] });
  const provider = built.context.socialProviders[0];
  // What it sets up by itself only from a `discoveryUrl`. It reads `idToken` on every sign-in.
  return (
    provider &&
    Object.assign(provider, {
      issuer: row.issuer,
      idToken: {
        jwks: createRemoteJWKSet(new URL(discovery.jwks_uri)),
        issuer: row.issuer,
        audience: row.clientId,
        algorithms: [...discovery.id_token_signing_alg_values_supported],
      },
      requiresIdTokenNonce: true,
    })
  );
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
