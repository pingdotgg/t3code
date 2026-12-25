// What one synced MCP login carries between environments, and how accounts are told apart.
// The payload holds tokens and secrets: it only leaves an environment sealed.
import { McpServerName, suggestMcpServerName } from "@t3tools/contracts/agentTools";
import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { SecretRevision } from "./McpLoginSecrets.ts";

/** The grant as `McpClientOAuth` stores it. */
export const OAuthGrant = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.optional(Schema.String),
  /** Epoch milliseconds. */
  expiresAt: Schema.optional(Schema.Number),
  tokenEndpoint: Schema.String,
  clientId: Schema.String,
  /** Only a secret the server issued at registration; a registered client's stays in settings. */
  issuedClientSecret: Schema.optional(Schema.String),
  /** The client came from settings, so its secret is read from there and only for this client. */
  configuredClient: Schema.optional(Schema.Boolean),
  /** The authorization server that issued the grant; refresh only goes to its token endpoint. */
  issuer: Schema.String,
  /** The token endpoint takes the client secret only as HTTP Basic. */
  basicAuth: Schema.optional(Schema.Boolean),
  resource: Schema.String,
  /** The server's URL when it was signed in; a changed URL needs a new sign-in. */
  url: Schema.String,
});

export const McpLoginGrantPayload = Schema.Struct({
  /** Monotonic per server; the newest wins. */
  version: NonNegativeInt,
  serverName: McpServerName,
  url: Schema.String,
  accountId: Schema.String,
  accountLabel: Schema.optional(Schema.String),
  /** Absent for a server that only has secrets. */
  oauth: Schema.optional(OAuthGrant),
  /** Secret header, env and OAuth client secret values by `kind:variable` name. */
  secrets: Schema.Record(Schema.String, Schema.String),
  /** How often each secret changed; one listed here without a value in `secrets` was removed. */
  secretRevisions: Schema.optional(Schema.Record(Schema.String, SecretRevision)),
  revoked: Schema.Boolean,
  /** The approval this login came from, kept while refreshes change its tokens. */
  signIn: Schema.optional(
    Schema.Struct({
      id: Schema.String,
      /** The version it was first shared as; a sign-out refuses it unless this is newer. */
      version: NonNegativeInt,
      /** Epoch milliseconds. */
      at: NonNegativeInt,
    }),
  ),
  /** How to add the server where it is missing. No secrets: those are in `secrets`. */
  definition: Schema.optional(
    Schema.Struct({
      /** As configured, with any `${NAME}` reference; `url` is what it expands to. */
      url: Schema.String,
      oauth: Schema.optionalKey(
        Schema.Struct({
          clientId: Schema.String,
          issuer: Schema.optionalKey(Schema.String),
          tokenEndpoint: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
});
export type McpLoginGrantPayload = typeof McpLoginGrantPayload.Type;

const decodeClaims = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ sub: Schema.optional(Schema.Unknown), email: Schema.optional(Schema.Unknown) }),
  ),
);

export interface McpLoginAccount {
  /** `unknown` when nothing says whose the login is. */
  readonly accountId: string;
  readonly accountLabel: string | undefined;
}

/** The account that a token's claims, or the issuer's answer about it, name. */
export function accountFromClaims(
  claims: { readonly sub?: unknown; readonly email?: unknown } | undefined,
): McpLoginAccount {
  const sub = typeof claims?.sub === "string" ? claims.sub : undefined;
  const email = typeof claims?.email === "string" ? claims.email : undefined;
  return {
    accountId: sub || email || "unknown",
    accountLabel: email?.split("@")[0] || undefined,
  };
}

/**
 * Which account a grant belongs to. The claims are read unverified: they only group the user's
 * own grants and never authorize anything. A token that names no account is `unknown`: an
 * issuer and client can't tell accounts apart.
 */
export function accountIdentity(oauth: {
  readonly accessToken: string;
  readonly issuer: string;
  readonly clientId: string;
}): McpLoginAccount {
  const parts = oauth.accessToken.split(".");
  return accountFromClaims(
    parts.length === 3
      ? Option.getOrUndefined(decodeClaims(Buffer.from(parts[1]!, "base64url").toString("utf8")))
      : undefined,
  );
}

/** The name for a second account's server: `base-label`, else `base-2`, `base-3`, ... */
export function splitServerName(
  base: string,
  taken: ReadonlySet<string>,
  accountLabel: string | undefined,
): string {
  return suggestMcpServerName(accountLabel ? `${base}-${accountLabel}` : base, taken);
}
