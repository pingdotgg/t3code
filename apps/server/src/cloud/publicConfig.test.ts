import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { cliOidcSettings, makeCloudCliOAuthConfig } from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("derives direct Clerk OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
      clerkCliOAuthClientIdFallback: "oauth_client_embedded",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      tokenEndpoint: "https://clerk.example.test/oauth/token",
      deviceAuthorizationEndpoint: "https://clerk.example.test/oauth/device_authorization",
      clientId: "oauth_client_embedded",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);

it.effect("fails closed on incomplete OIDC overrides even with Clerk defaults", () =>
  Effect.gen(function* () {
    const issuer = "https://login.example.test/tenant";
    const relay = "https://relay.example.test";
    for (const env of [
      { T3CODE_RELAY_URL: relay, T3CODE_OIDC_ISSUER: issuer },
      { T3CODE_RELAY_URL: relay, T3CODE_OIDC_CLIENT_ID: "public" },
      { T3CODE_OIDC_ISSUER: issuer, T3CODE_OIDC_CLIENT_ID: "public" },
      {
        T3CODE_RELAY_URL: relay,
        T3CODE_OIDC_ISSUER: "http://insecure.example.test",
        T3CODE_OIDC_CLIENT_ID: "public",
      },
    ]) {
      assert.isTrue(
        yield* cliOidcSettings.pipe(
          provideEnv({
            ...env,
            T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test",
            T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "other",
          }),
          Effect.isFailure,
        ),
      );
    }
  }),
);
