import { assert, expect, it, vi } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import {
  hostedAppUrlConfig,
  makeCloudCliOAuthConfig,
  makeRelayUrlConfig,
  resolveRelayClientTracingConfig,
} from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

const failureMessage = <A, E>(result: Result.Result<A, E>) =>
  Result.isFailure(result) ? String(result.failure) : "succeeded";

// Build-time parseForkOwnedOrigin rejects these, so runtime overrides must too.
const forkOriginViolations = [
  "https://relay.example.test:8443",
  "https://localhost",
  "https://relay.example.test///",
];

it.effect("accepts only secure relay URL overrides outside the upstream hosts", () =>
  Effect.gen(function* () {
    const relay = (value: string) =>
      makeRelayUrlConfig("https://embedded.example.test").pipe(
        provideEnv({ T3CODE_RELAY_URL: value }),
        Effect.result,
      );
    assert.deepEqual(
      yield* relay("https://relay.fork.example.test/"),
      Result.succeed("https://relay.fork.example.test"),
    );
    for (const value of [
      "http://runtime.example.test",
      "http://localhost:8787",
      "https://relay.t3.codes",
      "https://T3.Codes.",
      ...forkOriginViolations,
    ]) {
      assert.include(failureMessage(yield* relay(value)), "T3CODE_RELAY_URL must be", value);
    }
  }),
);

it.each(forkOriginViolations)("disables cloud public config for relay URL %s", async (value) => {
  vi.resetModules();
  vi.stubEnv("T3CODE_RELAY_URL", value);
  vi.stubEnv("T3CODE_CLERK_PUBLISHABLE_KEY", "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==");
  vi.stubEnv("T3CODE_CLERK_CLI_OAUTH_CLIENT_ID", "oauth_client_runtime");
  try {
    expect((await import("./publicConfig.ts")).hasCloudPublicConfig).toBe(false);
    vi.resetModules();
    vi.stubEnv("T3CODE_RELAY_URL", "https://relay.fork.example.test");
    expect((await import("./publicConfig.ts")).hasCloudPublicConfig).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});

it.effect(
  "accepts fork-owned hosted app URL overrides and loopback HTTP for local development",
  () =>
    Effect.gen(function* () {
      const hostedApp = (value: string) =>
        hostedAppUrlConfig.pipe(provideEnv({ T3CODE_HOSTED_APP_URL: value }), Effect.result);
      for (const [value, origin] of [
        ["https://app.fork.example.test/", "https://app.fork.example.test"],
        ["http://localhost:5733", "http://localhost:5733"],
        ["http://127.0.0.1:5733/", "http://127.0.0.1:5733"],
        ["http://[::1]:5733", "http://[::1]:5733"],
      ] as const) {
        assert.deepEqual(yield* hostedApp(value), Result.succeed(origin), value);
      }
      for (const value of [
        "app.fork.example.test",
        "https://app.t3.codes",
        "https://nightly.app.t3.codes",
        "https://app.fork.example.test:8443",
        "https://app.fork.example.test/nested",
        "https://app.fork.example.test?alias=true",
        "https://user:password@app.fork.example.test",
        "http://app.fork.example.test",
        "http://localhost:5733/nested",
        "http://localhost:5733/?alias=true",
        "http://localhost:5733/#hash",
        "http://user:password@localhost:5733",
        "http://localhost.example.test",
      ]) {
        assert.include(
          failureMessage(yield* hostedApp(value)),
          "T3CODE_HOSTED_APP_URL must be",
          value,
        );
      }
    }),
);

it.effect("rejects upstream or malformed Clerk publishable key overrides", () =>
  Effect.gen(function* () {
    for (const key of [`pk_live_${btoa("clerk.t3.codes$")}`, "pk_live_not-a-key", "invalid"]) {
      const result = yield* makeCloudCliOAuthConfig({
        clerkPublishableKeyFallback: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
        clerkCliOAuthClientIdFallback: "oauth_client_embedded",
      }).pipe(provideEnv({ T3CODE_CLERK_PUBLISHABLE_KEY: key }), Effect.result);
      assert.include(
        failureMessage(result),
        "T3CODE_CLERK_PUBLISHABLE_KEY must be from the fork-owned Clerk instance.",
        key,
      );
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
