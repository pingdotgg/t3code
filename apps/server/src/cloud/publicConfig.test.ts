import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { makeCloudCliOAuthConfig } from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("derives direct relay OAuth endpoints from statically injected public config", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig({
      relayUrlFallback: "https://relay.example.test",
    }).pipe(provideEnv({}));

    assert.deepEqual(config, {
      authorizeEndpoint: "https://relay.example.test/v1/auth/authorize",
      tokenEndpoint: "https://relay.example.test/v1/auth/token",
      deviceAuthorizationEndpoint: "https://relay.example.test/v1/auth/device",
      revocationEndpoint: "https://relay.example.test/v1/auth/revoke",
      clientId: "t3-cli",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);
