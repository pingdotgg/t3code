import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  hostedAppUrlConfig,
  makeCloudCliOAuthConfig,
  makeCloudCliOAuthStrategyConfig,
  makeRelayUrlConfig,
  resolveHasCloudPublicConfig,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("rejects an insecure runtime relay URL override", () =>
  makeRelayUrlConfig("https://embedded.example.test").pipe(
    provideEnv({ T3CODE_RELAY_URL: "http://runtime.example.test" }),
    Effect.flip,
  ),
);

it.effect("rejects malformed or insecure hosted app URLs", () =>
  Effect.gen(function* () {
    for (const value of [
      "app.t3.codes",
      "http://app.t3.codes",
      "https://app.t3.codes/nested",
      "https://app.t3.codes?alias=true",
    ]) {
      const result = yield* hostedAppUrlConfig.pipe(
        provideEnv({ T3CODE_HOSTED_APP_URL: value }),
        Effect.result,
      );
      assert.isTrue(Result.isFailure(result), value);
    }
  }),
);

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

it("product opt-out disables relay tracing with either built-in or runtime credentials", () => {
  const fallback = {
    tracesUrl: "https://embedded.example.test/v1/traces",
    tracesDataset: "embedded-dataset",
    tracesToken: "embedded-token",
  };
  const env = {
    T3CODE_TELEMETRY_ENABLED: "false",
    T3CODE_OTEL_SDK_DISABLED: "false",
  };

  assert.equal(resolveRelayClientTracingConfig(env, fallback), null);
  assert.equal(
    resolveRelayClientTracingConfig(
      {
        ...env,
        T3CODE_RELAY_CLIENT_OTLP_TRACES_URL: "https://runtime.example.test/v1/traces",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_DATASET: "runtime-dataset",
        T3CODE_RELAY_CLIENT_OTLP_TRACES_TOKEN: "runtime-token",
      },
      fallback,
    ),
    null,
  );
});

it("enables cloud config from T3CODE_RELAY_URL alone without Clerk env vars", () => {
  assert.isTrue(
    resolveHasCloudPublicConfig({ T3CODE_RELAY_URL: "https://relay.example.test" }, ""),
  );
  assert.isFalse(
    resolveHasCloudPublicConfig({ T3CODE_RELAY_URL: "http://relay.example.test" }, ""),
  );
  assert.isFalse(resolveHasCloudPublicConfig({}, ""));
});

it.effect(
  "uses OpenConnect OIDC discovery when Clerk keys are absent or openconnect mode is forced",
  () =>
    Effect.gen(function* () {
      const noClerk = yield* makeCloudCliOAuthStrategyConfig().pipe(
        provideEnv({ T3CODE_RELAY_URL: "https://openconnect.example.test" }),
      );
      assert.deepEqual(noClerk, {
        _tag: "OpenConnectDiscovery",
        relayUrl: "https://openconnect.example.test",
        discoveryUrl: "https://openconnect.example.test/.well-known/oauth-authorization-server",
        clientId: "t3-cli",
        loopbackPort: 34338,
        redirectUri: "http://127.0.0.1:34338/callback",
        scopes: ["openid", "profile", "email", "offline_access"],
      });

      const forcedOpenConnect = yield* makeCloudCliOAuthStrategyConfig({
        clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
        clerkCliOAuthClientIdFallback: "oauth_client_embedded",
      }).pipe(
        provideEnv({
          T3CODE_RELAY_URL: "https://openconnect.example.test",
          T3CODE_OPENCONNECT_AUTH_MODE: "openconnect",
        }),
      );
      assert.equal(forcedOpenConnect._tag, "OpenConnectDiscovery");

      const legacyClerk = yield* makeCloudCliOAuthStrategyConfig({
        clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
        clerkCliOAuthClientIdFallback: "oauth_client_embedded",
      }).pipe(provideEnv({}));
      assert.equal(legacyClerk._tag, "Clerk");
    }),
);
