import { DEFAULT_OPENCONNECT_RELAY_URL } from "@t3tools/shared/relayUrl";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  hostedAppUrlConfig,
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

it.effect("requires relay URL when unconfigured by default and honors MNCODE_RELAY_URL", () =>
  Effect.gen(function* () {
    assert.equal(DEFAULT_OPENCONNECT_RELAY_URL, "");
    const unset = yield* makeRelayUrlConfig().pipe(provideEnv({}), Effect.result);
    assert.isTrue(Result.isFailure(unset));
    assert.equal(
      yield* makeRelayUrlConfig("https://fallback.example.test/").pipe(provideEnv({})),
      "https://fallback.example.test",
    );
    assert.equal(
      yield* makeRelayUrlConfig().pipe(
        provideEnv({
          MNCODE_RELAY_URL: "https://mncode.example.test/",
          T3CODE_RELAY_URL: "https://legacy.example.test/",
        }),
      ),
      "https://mncode.example.test",
    );
    const disabled = yield* makeRelayUrlConfig().pipe(
      provideEnv({ T3CODE_RELAY_URL: "none" }),
      Effect.result,
    );
    assert.isTrue(Result.isFailure(disabled));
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

it("disables cloud config when unconfigured and supports overrides or explicit opt-out", () => {
  assert.isFalse(resolveHasCloudPublicConfig({}));
  assert.isTrue(resolveHasCloudPublicConfig({}, "https://relay.example.test"));
  assert.isFalse(
    resolveHasCloudPublicConfig({ T3CODE_RELAY_URL: "none" }, "https://relay.example.test"),
  );
  assert.isFalse(
    resolveHasCloudPublicConfig({ MNCODE_RELAY_URL: "disabled" }, "https://relay.example.test"),
  );
  assert.isTrue(
    resolveHasCloudPublicConfig({ T3CODE_RELAY_URL: "https://relay.example.test" }, ""),
  );
  assert.isTrue(
    resolveHasCloudPublicConfig({ MNCODE_RELAY_URL: "https://relay.example.test" }, ""),
  );
  assert.isFalse(
    resolveHasCloudPublicConfig({ T3CODE_RELAY_URL: "http://relay.example.test" }, ""),
  );
  assert.isFalse(resolveHasCloudPublicConfig({}, ""));
});

it.effect("uses OpenConnect OIDC discovery with default or overridden relay URL", () =>
  Effect.gen(function* () {
    const custom = yield* makeCloudCliOAuthStrategyConfig().pipe(
      provideEnv({ T3CODE_RELAY_URL: "https://openconnect.example.test" }),
    );
    assert.deepEqual(custom, {
      _tag: "OpenConnectDiscovery",
      relayUrl: "https://openconnect.example.test",
      discoveryUrl: "https://openconnect.example.test/.well-known/oauth-authorization-server",
      clientId: "t3-cli",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });

    const fallback = yield* makeCloudCliOAuthStrategyConfig({
      relayUrlFallback: "https://fallback.example.test",
    }).pipe(provideEnv({ T3CODE_OPENCONNECT_CLI_CLIENT_ID: "mncode-cli" }));
    assert.deepEqual(fallback, {
      _tag: "OpenConnectDiscovery",
      relayUrl: "https://fallback.example.test",
      discoveryUrl: "https://fallback.example.test/.well-known/oauth-authorization-server",
      clientId: "mncode-cli",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);
