import * as ConnectOidc from "@t3tools/shared/connectOidc";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ClerkIdentityProvider from "./ClerkIdentityProvider.ts";
import * as OidcIdentityProvider from "./OidcIdentityProvider.ts";

const identifier = Schema.NonEmptyString.check(Schema.isTrimmed());
const httpsUrl = identifier.check(
  Schema.makeFilter((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash && !url.search;
  }),
);

const optionalSecret = (name: string) =>
  Config.option(Config.Redacted(name)).pipe(
    Config.map((secret) =>
      Option.getOrUndefined(
        Option.filter(secret, (value) => Redacted.value(value).trim().length > 0),
      ),
    ),
  );

export const load = Effect.gen(function* () {
  const provider = yield* Config.schema(
    Schema.Literals(["clerk", "oidc", "oidc-id-token"]),
    "RELAY_IDENTITY_PROVIDER",
  ).pipe(Config.withDefault("clerk"));
  if (provider === "oidc-id-token") {
    const issuer = yield* Config.schema(ConnectOidc.Issuer, "OIDC_ISSUER");
    const clientId = yield* Config.schema(identifier, "OIDC_AUDIENCE");
    return {
      settings: {},
      layer: OidcIdentityProvider.layerIdToken({ issuer, clientId }),
    };
  }
  if (provider === "oidc") {
    const appClientId = yield* Config.schema(identifier, "OIDC_APP_CLIENT_ID");
    const cliClientId = yield* Config.schema(
      identifier.check(
        Schema.makeFilter((id) => id !== appClientId || "Use a separate CLI client."),
      ),
      "OIDC_CLI_CLIENT_ID",
    );
    return {
      settings: {},
      layer: OidcIdentityProvider.layer({
        issuer: yield* Config.schema(httpsUrl, "OIDC_ISSUER"),
        jwksUrl: yield* Config.schema(httpsUrl, "OIDC_JWKS_URL"),
        userInfoUrl: yield* Config.schema(httpsUrl, "OIDC_USERINFO_URL"),
        audience: yield* Config.schema(identifier, "OIDC_AUDIENCE"),
        appClientId,
        cliClientId,
      }),
    };
  }

  // The deletion webhook and T3 Chat link protocol both address users by Clerk ID.
  const clerkWebhookSigningSecret = yield* optionalSecret("CLERK_WEBHOOK_SIGNING_SECRET");
  const linkSecret = yield* optionalSecret("T3CHAT_LINK_SECRET");
  const baseUrl = yield* Config.String("T3CHAT_URL").pipe(Config.withDefault("https://t3.chat"));
  return {
    layer: ClerkIdentityProvider.layer({
      secretKey: yield* Config.Redacted("CLERK_SECRET_KEY"),
      publishableKey: yield* Config.schema(identifier, "CLERK_PUBLISHABLE_KEY"),
      audience: yield* Config.schema(identifier, "CLERK_JWT_AUDIENCE"),
    }),
    settings: {
      ...(clerkWebhookSigningSecret ? { clerkWebhookSigningSecret } : {}),
      ...(linkSecret ? { t3Chat: { baseUrl, linkSecret } } : {}),
    },
  };
});
