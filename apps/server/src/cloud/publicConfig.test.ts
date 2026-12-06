import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import {
  computeHasCloudPublicConfig,
  makeCloudCliOAuthConfig,
  resolveConnectEndpointUrl,
} from "./publicConfig.ts";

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

it("allows self-hosted relay cloud config without Clerk credentials when T3CODE_SELF_HOSTED_RELAY=1", () => {
  assert.equal(
    computeHasCloudPublicConfig({
      T3CODE_RELAY_URL: "http://192.168.1.50:8787",
      T3CODE_SELF_HOSTED_RELAY: "1",
    }),
    true,
  );
  assert.equal(
    computeHasCloudPublicConfig({
      T3CODE_RELAY_URL: "http://192.168.1.50:8787",
    }),
    false,
  );
  assert.equal(
    computeHasCloudPublicConfig({
      T3CODE_RELAY_URL: "http://public.example.com",
      T3CODE_SELF_HOSTED_RELAY: "1",
    }),
    false,
  );
});

it("resolves T3CODE_CONNECT_ENDPOINT_URL direct LAN/VPN origin", () => {
  assert.equal(
    resolveConnectEndpointUrl({ T3CODE_CONNECT_ENDPOINT_URL: "http://192.168.1.10:3773/" }),
    "http://192.168.1.10:3773",
  );
  assert.equal(
    resolveConnectEndpointUrl({ T3CODE_CONNECT_ENDPOINT_URL: "https://devbox.ts.net:3773" }),
    "https://devbox.ts.net:3773",
  );
  assert.equal(
    resolveConnectEndpointUrl({ T3CODE_CONNECT_ENDPOINT_URL: "http://192.168.1.10:3773/path" }),
    null,
  );
});
