import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import { makeCloudCliOAuthConfig } from "./publicConfig.ts";

const provideEnv = (env: Readonly<Record<string, string>>) =>
  Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env })));

it.effect("signs the CLI in with the cloud named by the embedded relay URL", () =>
  Effect.gen(function* () {
    const config = yield* makeCloudCliOAuthConfig("https://cloud.example.test").pipe(
      provideEnv({}),
    );

    assert.deepEqual(config, {
      relayUrl: "https://cloud.example.test",
      tokenEndpoint: "https://cloud.example.test/api/auth/oauth2/token",
      deviceAuthorizationEndpoint: "https://cloud.example.test/api/auth/device/code",
      clientId: "cabricode-cli",
      loopbackPort: 34338,
      redirectUri: "http://127.0.0.1:34338/callback",
      scopes: ["openid", "profile", "email", "offline_access"],
    });
  }),
);
