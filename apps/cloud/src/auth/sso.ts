import type { CabriCodeSsoMappedRole } from "@t3tools/contracts/cabricodeAdmin";
import type { AuthContext, BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { genericOAuth } from "better-auth/plugins";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import * as Schema from "effect/Schema";
import { createRemoteJWKSet, decodeJwt } from "jose";

import type * as CloudConfig from "../config.ts";
import type { CloudDatabase } from "../db.ts";
import { placeOf } from "../outboundAddress.ts";
import { member, organization, user } from "../persistence/auth-schema.ts";
import {
  samlGroupMappings,
  samlProviders,
  ssoGroupMappings,
  ssoProviders,
} from "../persistence/schema.ts";
import { ADMIN_SSO_START_PATH } from "./adminSso.ts";
import type { AuditHeaders } from "./audit.ts";
import { addMember, changeRoles } from "./memberships.ts";
import { highestOrgRole, holdsRole, isActiveUser } from "./organizations.ts";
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

type Config = CloudConfig.AuthSecrets &
  Pick<CloudConfig.CloudConfig["Service"], "allowPublicSignup">;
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

export const listEnabledProviders = async (db: CloudDatabase) => {
  const list = (table: typeof ssoProviders | typeof samlProviders) =>
    db
      .select({ providerId: table.providerId, displayName: table.displayName })
      .from(table)
      .where(eq(table.enabled, true))
      .orderBy(asc(table.displayName), asc(table.providerId));
  // `kind` stays the same for clients that know no other.
  const oidc = (await list(ssoProviders)).map((row) => ({ ...row, protocol: "oidc" as const }));
  const saml = (await list(samlProviders)).map((row) => ({ ...row, protocol: "saml" as const }));
  return [...oidc, ...saml].map((row) => ({ ...row, kind: "oidc" as const }));
};

/** How `account` names a SAML provider, apart from any OpenID Connect provider. */
export const samlAccountProvider = (providerId: string) => `saml:${providerId}`;
const samlProviderOf = (accountProvider: string) =>
  accountProvider.startsWith("saml:") ? accountProvider.slice("saml:".length) : undefined;

/** What decides whom an enabled provider lets in. */
const findVouching = async (db: CloudDatabase, accountProvider: string) => {
  const samlProviderId = samlProviderOf(accountProvider);
  if (samlProviderId === undefined) return findEnabledProvider(db, accountProvider);
  const [row] = await db
    .select()
    .from(samlProviders)
    .where(and(eq(samlProviders.providerId, samlProviderId), eq(samlProviders.enabled, true)));
  // The provider signs the address, and nothing in SAML says whether it verified it.
  return row && { ...row, trustEmailClaim: true };
};

const domainOf = (address: string) => address.slice(address.lastIndexOf("@") + 1);

/**
 * Whose the domain of a lowercase address is, by the providers that superadmins set up: whether an
 * enabled one claims it, and whether one of those brings people into this org.
 */
export const domainClaim = async (db: CloudDatabase, address: string, orgId: string) => {
  const list = (
    table: typeof ssoProviders | typeof samlProviders,
    mappings: typeof ssoGroupMappings | typeof samlGroupMappings,
  ) =>
    db
      .select({
        domains: table.domains,
        servesOrg: sql<boolean>`(${table.autoProvisionOrgId} = ${orgId} or exists (
          select 1 from ${mappings}
          where ${mappings.providerId} = ${table.providerId}
            and ${mappings.orgId} = ${orgId})) is true`,
      })
      .from(table)
      .where(eq(table.enabled, true));
  const providers = [
    ...(await list(ssoProviders, ssoGroupMappings)),
    ...(await list(samlProviders, samlGroupMappings)),
  ];
  const claiming = providers.filter(({ domains }) => domains.includes(domainOf(address)));
  return {
    claimed: claiming.length > 0,
    authorized: claiming.some(({ servesOrg }) => servesOrg),
  };
};

/**
 * Whether this address has to use a provider rather than a password. Superadmins keep theirs, or a
 * broken provider would lock everyone out of the page that repairs it.
 */
export const requiresSso = async (
  db: CloudDatabase,
  email: string,
  { exceptSuperadmins }: { readonly exceptSuperadmins: boolean },
) => {
  const address = email.trim().toLowerCase();
  const domain = domainOf(address);
  const enforcingOf = (table: typeof ssoProviders | typeof samlProviders) =>
    db
      .select({ domains: table.domains })
      .from(table)
      .where(and(eq(table.enabled, true), eq(table.enforceSso, true)));
  const enforcing = [...(await enforcingOf(ssoProviders)), ...(await enforcingOf(samlProviders))];
  if (!enforcing.some(({ domains }) => domains.includes(domain))) return false;
  if (!exceptSuperadmins) return true;
  const superadmins = await db
    .select({ id: user.id })
    .from(user)
    .where(and(eq(user.email, address), holdsRole(user.role, "superadmin")));
  return superadmins.length === 0;
};

/** Where the profile of a sign-in holds the groups for `checkSsoUser`. */
export const GROUPS = "cabricodeGroups";
/** Entra ID stops listing them at 200 as well. */
const MAX_GROUPS = 200;

/** The groups a claim lists, or the one it names. */
const groupsIn = (claims: unknown, claim: string): ReadonlyArray<string> => {
  if (typeof claims !== "object" || claims === null || !Object.hasOwn(claims, claim)) return [];
  const names = [Reflect.get(claims, claim) as unknown].flat().flatMap((name) => {
    const trimmed = typeof name === "string" ? name.trim() : "";
    return trimmed === "" ? [] : [trimmed];
  });
  return [...new Set(names)].slice(0, MAX_GROUPS);
};

const isMapped = async (db: CloudDatabase, providerId: string) =>
  (
    await db
      .select({ id: ssoGroupMappings.id })
      .from(ssoGroupMappings)
      .where(eq(ssoGroupMappings.providerId, providerId))
      .limit(1)
  ).length > 0;

const buildProvider = async (
  row: ProviderRow,
  hasMappings: boolean,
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
          const url = discovery.userinfo_endpoint;
          const lacksGroups = hasMappings && !Object.hasOwn(claims, row.groupClaim);
          const answer: unknown =
            url && (!claims.email || lacksGroups)
              ? await fetchDocument(url, globalThis.fetch, {
                  authorization: `Bearer ${accessToken}`,
                })
                  .then(readJson)
                  .catch(() => null)
              : undefined;
          const answered = answer ? await decodeUserProfile(answer).catch(() => null) : null;
          const profile: UserProfile | null = claims.email || !url ? claims : answered;
          if (!profile || profile.sub !== claims.sub) return null;
          const groups = [
            ...groupsIn(claims, row.groupClaim),
            // Of someone else, for all we know, when it names another subject.
            ...(answered?.sub === claims.sub ? groupsIn(answer, row.groupClaim) : []),
          ];
          return {
            ...profile,
            id: claims.sub,
            image: profile.picture,
            emailVerified: profile.email_verified === true || profile.email_verified === "true",
            [GROUPS]: [...new Set(groups)].slice(0, MAX_GROUPS),
          };
        },
        clientId: row.clientId,
        clientSecret: decryptClientSecret(config, row.providerId, row.clientSecretEncrypted),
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
 * disabling one ends it at once, for sign-ins under way too. Only these three endpoints see them:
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
    const provider = await buildProvider(
      row,
      await isMapped(db, providerId),
      config,
      context,
    ).catch((error) => {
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
          matcher: ({ path }) =>
            path === "/sign-in/social" || path === "/callback/:id" || path === ADMIN_SSO_START_PATH,
          handler: createAuthMiddleware(async (ctx) => {
            const isSignIn = ctx.path === "/sign-in/social";
            if (isSignIn && REFUSED_PARAMETERS.some((name) => ctx.body?.[name] !== undefined)) {
              throw new APIError("BAD_REQUEST", {
                code: "INVALID_SSO_REQUEST",
                message: `Single sign-on does not accept ${REFUSED_PARAMETERS.join(", ")}.`,
              });
            }
            const providerId: unknown = isSignIn
              ? ctx.body?.provider
              : ctx.path === ADMIN_SSO_START_PATH
                ? ctx.query?.providerId
                : ctx.params?.id;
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
interface AutoProvision {
  readonly orgId: string;
  readonly role: CabriCodeSsoMappedRole;
}
/** A sign-in that a provider vouched for, until its session exists. */
export interface SsoSignIn {
  /** As `account` has it. */
  readonly providerId: string;
  readonly groups: ReadonlyArray<string>;
  readonly autoProvision?: AutoProvision;
}

type ValidateUserInfo = NonNullable<NonNullable<BetterAuthOptions["user"]>["validateUserInfo"]>;
type UserInfo = Parameters<ValidateUserInfo>[0];

const refuse = (error: string, errorDescription: string) => ({ error, errorDescription });

/** The highest role that these groups give someone in each org that is not suspended. */
const rolesFromGroups = async (
  db: CloudDatabase,
  { providerId, groups }: Pick<SsoSignIn, "providerId" | "groups">,
) => {
  if (groups.length === 0) return [];
  const samlProviderId = samlProviderOf(providerId);
  const table = samlProviderId === undefined ? ssoGroupMappings : samlGroupMappings;
  const mappings = await db
    .select({ groupName: table.groupName, orgId: table.orgId, role: table.role })
    .from(table)
    .innerJoin(organization, eq(organization.id, table.orgId))
    .where(
      and(eq(table.providerId, samlProviderId ?? providerId), isNull(organization.suspendedAt)),
    );
  // Compared here: a claim may hold characters that PostgreSQL refuses.
  const held = Map.groupBy(
    mappings.filter(({ groupName }) => groups.includes(groupName)),
    ({ orgId }) => orgId,
  );
  return [...held].map(([orgId, matching]) => ({
    orgId,
    role: highestOrgRole(matching.map(({ role }) => role).join(","))!,
  }));
};

/** Decides who may sign in through a provider. Everyone who does passes here, every time. */
export const checkSsoUser = async (
  db: CloudDatabase,
  config: Config,
  { user: info, source }: UserInfo,
  {
    isInvitedByAdmin,
    onSignIn,
  }: {
    readonly isInvitedByAdmin: (email: string) => Promise<boolean>;
    readonly onSignIn: (signIn: SsoSignIn) => void;
  },
) => {
  if (source.method !== "oauth") return undefined;
  const providerId = source.oauth?.providerId ?? "";
  const row = await findVouching(db, providerId);
  if (!row) return refuse("sso_provider_disabled", "This sign-in provider is not available.");
  const email = (info.email ?? "").trim().toLowerCase();
  if (info.emailVerified !== true && !row.trustEmailClaim) {
    return refuse("email_not_verified", "The provider has not verified your email address.");
  }
  if (!row.domains.includes(domainOf(email))) {
    return refuse("email_domain_not_allowed", "Your email address may not use this provider.");
  }
  const groups = groupsIn(source.oauth?.profile, GROUPS);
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
    onSignIn({ providerId, groups });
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
  const mayJoin =
    target !== undefined || (await rolesFromGroups(db, { providerId, groups })).length > 0;
  if (!mayJoin && !config.allowPublicSignup && !(await isInvitedByAdmin(email))) {
    return refuse("invitation_required", "Ask an administrator of this server for an invitation.");
  }
  onSignIn({
    providerId,
    groups,
    ...(target && { autoProvision: { ...target, role: row.defaultRole } }),
  });
  return undefined;
};

/** False once the org is suspended or gone. Otherwise it stays as it is until the end. */
const holdActiveOrg = async (tx: CloudDatabase, orgId: string) =>
  (
    await tx
      .select({ id: organization.id })
      .from(organization)
      .where(and(eq(organization.id, orgId), isNull(organization.suspendedAt)))
      .for("share")
  ).length > 0;

/**
 * Adds the account just created to the org its provider names, unless that was suspended since.
 * Returns the org it joined.
 */
export const autoProvision = (
  db: CloudDatabase,
  userId: string,
  { providerId, autoProvision: target }: SsoSignIn,
  headers: AuditHeaders,
): Promise<string | undefined> =>
  db.transaction(async (tx) => {
    if (!target || !(await holdActiveOrg(tx, target.orgId))) return undefined;
    await addMember(
      tx,
      { ...target, userId },
      { actorUserId: userId, headers, metadata: { ssoProviderId: providerId } },
    );
    return target.orgId;
  });

/**
 * Gives someone the roles that their groups at the provider stand for. It never touches an owner,
 * and leaves alone the orgs that no group of theirs is mapped to. Machines hear of a lost role from
 * what this queues, within a heartbeat of their tunnel.
 */
export const applyGroups = async (
  db: CloudDatabase,
  userId: string,
  signIn: SsoSignIn,
  headers: AuditHeaders,
) => {
  const by = {
    actorUserId: userId,
    headers,
    metadata: { source: "sso_group_mapping", providerId: signIn.providerId },
  };
  for (const { orgId, role } of await rolesFromGroups(db, signIn)) {
    // One transaction per org, so that none holds locks of one while it waits for another.
    await db.transaction(async (tx) => {
      if (!(await holdActiveOrg(tx, orgId))) return;
      const [held] = await tx
        .select({
          id: member.id,
          orgId: member.organizationId,
          userId: member.userId,
          role: member.role,
        })
        .from(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, userId)))
        .orderBy(asc(member.id))
        .for("update");
      if (!held) {
        await addMember(tx, { orgId, userId, role }, by);
        return;
      }
      const current = highestOrgRole(held.role);
      if (current === "owner" || current === role) return;
      await changeRoles(tx, [{ member: held, role }], by);
    });
  }
};
