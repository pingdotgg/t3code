import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";

const Endpoint = Schema.NonEmptyString.check(
  Schema.isTrimmed(),
  Schema.makeFilter((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  }),
);

export const Issuer = Endpoint.check(
  Schema.makeFilter(
    (value) => !value.includes("?") && !value.includes("|") && !value.includes("#"),
  ),
);

export const Discovery = Schema.Struct({
  issuer: Issuer,
  jwks_uri: Endpoint,
  authorization_endpoint: Endpoint,
  token_endpoint: Endpoint,
  device_authorization_endpoint: Schema.optionalKey(Endpoint),
});

class OidcIssuerMismatch extends Schema.TaggedError<OidcIssuerMismatch>()(
  "OidcIssuerMismatch",
  {},
) {}

export const discover = Effect.fn("ConnectOidc.discover")(function* (issuer: string) {
  const client = yield* HttpClient.HttpClient;
  const document = yield* client
    .get(`${issuer.replace(/\/+$/u, "")}/.well-known/openid-configuration`)
    .pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Discovery)),
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.timeout("10 seconds"),
    );
  if (document.issuer !== issuer) return yield* new OidcIssuerMismatch();
  return document;
});

// This registration must be dedicated to Connect sign-in. An API access token from the
// same issuer can also have a JWT header, especially with Entra and Keycloak.
export const idTokenClaims = (issuer: string, clientId: string) =>
  Schema.Struct({
    iss: Schema.Literal(issuer),
    aud: Schema.Union([Schema.Literal(clientId), Schema.Tuple([Schema.Literal(clientId)])]),
    azp: Schema.optionalKey(Schema.Literal(clientId)),
    sub: Schema.NonEmptyString.check(Schema.isTrimmed()),
    exp: Schema.Finite,
    iat: Schema.Finite,
    nonce: Schema.optionalKey(Schema.String),
    typ: Schema.optionalKey(Schema.Literal("ID")),
    type: Schema.optionalKey(Schema.Literal("id-token")),
    token_use: Schema.optionalKey(Schema.Literal("id")),
    idtyp: Schema.optionalKey(Schema.Literal("user")),
    events: Schema.optionalKey(Schema.Never),
    scp: Schema.optionalKey(Schema.Never),
    scope: Schema.optionalKey(Schema.Never),
    client_id: Schema.optionalKey(Schema.Never),
  });
