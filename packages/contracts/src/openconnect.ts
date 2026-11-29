import * as Schema from "effect/Schema";
import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ExecutionEnvironmentDescriptor } from "./environment.ts";

export const OpenConnectSignupMode = Schema.Literals([
  "owner_bootstrap_token",
  "invite_only",
  "open",
]);
export type OpenConnectSignupMode = typeof OpenConnectSignupMode.Type;

export const OpenConnectOAuthProvider = Schema.Literals(["github", "google", "apple", "oidc"]);
export type OpenConnectOAuthProvider = typeof OpenConnectOAuthProvider.Type;

export const OpenConnectUserProfile = Schema.Struct({
  id: TrimmedNonEmptyString,
  email: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  avatarUrl: Schema.NullOr(Schema.String),
  createdAt: TrimmedNonEmptyString,
  passkeyCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  linkedProviders: Schema.Array(OpenConnectOAuthProvider),
});
export type OpenConnectUserProfile = typeof OpenConnectUserProfile.Type;

export const OpenConnectAuthDiscovery = Schema.Struct({
  issuer: TrimmedNonEmptyString,
  authorization_endpoint: TrimmedNonEmptyString,
  token_endpoint: TrimmedNonEmptyString,
  device_authorization_endpoint: TrimmedNonEmptyString,
  jwks_uri: TrimmedNonEmptyString,
  userinfo_endpoint: TrimmedNonEmptyString,
  grant_types_supported: Schema.Array(TrimmedNonEmptyString),
  response_types_supported: Schema.Array(TrimmedNonEmptyString),
  code_challenge_methods_supported: Schema.Array(Schema.Literal("S256")),
  dpop_signing_alg_values_supported: Schema.Array(Schema.Literal("ES256")),
  token_endpoint_auth_methods_supported: Schema.Array(Schema.Literal("none")),
  scopes_supported: Schema.Array(TrimmedNonEmptyString),
  openconnect_version: Schema.Literal("2"),
  passkeys_enabled: Schema.Boolean,
  signup_mode: OpenConnectSignupMode,
  providers_enabled: Schema.Array(OpenConnectOAuthProvider),
  rp_id: TrimmedNonEmptyString,
  env_domain: Schema.optional(TrimmedNonEmptyString),
});
export type OpenConnectAuthDiscovery = typeof OpenConnectAuthDiscovery.Type;

export const OpenConnectPasskeySummary = Schema.Struct({
  credentialId: TrimmedNonEmptyString,
  label: TrimmedNonEmptyString,
  aaguid: Schema.NullOr(Schema.String),
  createdAt: TrimmedNonEmptyString,
  lastUsedAt: Schema.NullOr(Schema.String),
});
export type OpenConnectPasskeySummary = typeof OpenConnectPasskeySummary.Type;

export const OpenConnectPasskeySignupOptionsRequest = Schema.Struct({
  email: Schema.optional(TrimmedNonEmptyString),
  displayName: Schema.optional(TrimmedNonEmptyString),
  bootstrapToken: Schema.optional(TrimmedNonEmptyString),
  inviteCode: Schema.optional(TrimmedNonEmptyString),
});
export type OpenConnectPasskeySignupOptionsRequest =
  typeof OpenConnectPasskeySignupOptionsRequest.Type;

export const OpenConnectSessionTokenResponse = Schema.Struct({
  access_token: TrimmedNonEmptyString,
  token_type: Schema.Literals(["Bearer", "DPoP"]),
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  refresh_token: Schema.optional(TrimmedNonEmptyString),
  id_token: Schema.optional(TrimmedNonEmptyString),
  scope: TrimmedNonEmptyString,
  user: Schema.optional(OpenConnectUserProfile),
  recovery_codes: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
});
export type OpenConnectSessionTokenResponse = typeof OpenConnectSessionTokenResponse.Type;

export const OpenConnectPasskeyLoginVerifyResponse = OpenConnectSessionTokenResponse;

export const OpenConnectDeviceAuthorizationResponse = Schema.Struct({
  device_code: TrimmedNonEmptyString,
  user_code: TrimmedNonEmptyString,
  verification_uri: TrimmedNonEmptyString,
  verification_uri_complete: TrimmedNonEmptyString,
  expires_in: Schema.Int.check(Schema.isGreaterThan(0)),
  interval: Schema.Int.check(Schema.isGreaterThan(0)),
});
export type OpenConnectDeviceAuthorizationResponse =
  typeof OpenConnectDeviceAuthorizationResponse.Type;

/** Versioned first-frame WebSocket authentication envelope (`t3-rpc-v2` subprotocol). */
export const OpenConnectWsFirstFrameAuth = Schema.Struct({
  type: Schema.Literal("t3_ws_auth_v2"),
  wsTicket: TrimmedNonEmptyString,
  dpop: Schema.optional(TrimmedNonEmptyString),
  e2eeInit: Schema.optional(
    Schema.Struct({
      suite: Schema.Literal("e2ee_v1:p256-hkdf-aes256gcm"),
      environmentId: EnvironmentId,
      clientEphemeralPubRaw: TrimmedNonEmptyString,
      clientNonce: TrimmedNonEmptyString,
      clientDpopThumbprint: Schema.optional(TrimmedNonEmptyString),
    }),
  ),
});
export type OpenConnectWsFirstFrameAuth = typeof OpenConnectWsFirstFrameAuth.Type;

/** Challenge-bound Ed25519 host identity proof for `/.well-known/t3/environment?challenge=<nonce>`. */
export const EnvironmentIdentityChallengeProof = Schema.Struct({
  challenge: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
  environmentPublicKey: TrimmedNonEmptyString,
  issuedAt: TrimmedNonEmptyString,
  signature: TrimmedNonEmptyString,
});
export type EnvironmentIdentityChallengeProof = typeof EnvironmentIdentityChallengeProof.Type;

export const SignedExecutionEnvironmentDescriptor = Schema.Struct({
  ...ExecutionEnvironmentDescriptor.fields,
  identityProof: Schema.optional(EnvironmentIdentityChallengeProof),
});
export type SignedExecutionEnvironmentDescriptor = typeof SignedExecutionEnvironmentDescriptor.Type;

/** Edge uplink hello sent by `apps/server` when attaching to `EnvironmentEdgeDO`. */
export const EdgeUplinkHelloPayload = Schema.Struct({
  environmentId: EnvironmentId,
  environmentPublicKey: TrimmedNonEmptyString,
  descriptor: ExecutionEnvironmentDescriptor,
  lanHints: Schema.optional(Schema.Array(TrimmedNonEmptyString)),
  e2eeSuites: Schema.Array(TrimmedNonEmptyString),
  issuedAt: TrimmedNonEmptyString,
  signature: TrimmedNonEmptyString,
});
export type EdgeUplinkHelloPayload = typeof EdgeUplinkHelloPayload.Type;
