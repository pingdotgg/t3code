import type { RelayDpopAccessTokenScope } from "@t3tools/contracts/relay";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const RELAY_DPOP_ACCESS_TOKEN_TYP = "t3-relay-dpop-access+jwt" as const;
const DIRECT_DPOP_EXPIRY_SKEW_MS = 5_000;

const DirectDpopHeaderJson = Schema.fromJsonString(
  Schema.Struct({
    typ: Schema.Literal(RELAY_DPOP_ACCESS_TOKEN_TYP),
  }),
);
const decodeDirectDpopHeader = Schema.decodeUnknownOption(DirectDpopHeaderJson);

const DirectDpopPayloadJson = Schema.fromJsonString(
  Schema.Struct({
    sub: Schema.optional(Schema.String),
    exp: Schema.Number,
    scope: Schema.optional(Schema.String),
    cnf: Schema.Struct({
      jkt: Schema.String.check(Schema.isNonEmpty()),
    }),
  }),
);
const decodeDirectDpopPayload = Schema.decodeUnknownOption(DirectDpopPayloadJson);

export interface DirectDpopAccessTokenMatch {
  readonly accessToken: string;
  readonly accountId: string;
  readonly thumbprint: string;
  readonly expiresAtMillis: number;
  readonly scopes: ReadonlyArray<string>;
}

/**
 * If the cloud session token is already an OpenConnect DPoP-bound relay access token
 * (`typ: "t3-relay-dpop-access+jwt"` with `cnf.jkt` matching the client's DPoP thumbprint),
 * returns its claims so `ManagedRelayClient` skips `POST /v1/client/dpop-token`.
 */
export function matchDirectRelayDpopAccessToken(input: {
  readonly token: string;
  readonly expectedThumbprint: string;
  readonly requiredScopes: ReadonlyArray<RelayDpopAccessTokenScope>;
  readonly nowMillis: number;
}): DirectDpopAccessTokenMatch | null {
  const parts = input.token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
    return null;
  }
  const headerRaw = Base64Url.decodeString(parts[0]);
  const payloadRaw = Base64Url.decodeString(parts[1]);
  if (headerRaw._tag !== "Success" || payloadRaw._tag !== "Success") {
    return null;
  }
  const header = decodeDirectDpopHeader(headerRaw.success);
  const payload = decodeDirectDpopPayload(payloadRaw.success);
  if (Option.isNone(header) || Option.isNone(payload)) {
    return null;
  }
  if (payload.value.cnf.jkt !== input.expectedThumbprint) {
    return null;
  }
  const expiresAtMillis = payload.value.exp * 1_000;
  if (
    !Number.isFinite(expiresAtMillis) ||
    expiresAtMillis <= input.nowMillis + DIRECT_DPOP_EXPIRY_SKEW_MS
  ) {
    return null;
  }
  const grantedScopes = payload.value.scope
    ? payload.value.scope.split(/\s+/u).filter((s) => s.length > 0)
    : [];
  if (!input.requiredScopes.every((scope) => grantedScopes.includes(scope))) {
    return null;
  }
  return {
    accessToken: input.token,
    accountId: payload.value.sub ?? "",
    thumbprint: payload.value.cnf.jkt,
    expiresAtMillis,
    scopes: grantedScopes,
  };
}
