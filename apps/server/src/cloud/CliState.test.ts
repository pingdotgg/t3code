import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as CliState from "./CliState.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_ENDPOINT_TUNNEL_RELEASED,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

const persistedCloudLinkSecrets = [
  CLOUD_LINKED_USER_ID,
  RELAY_URL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  CLOUD_MINT_PUBLIC_KEY,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_TUNNEL_RELEASED,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
] as const;

const layerTest = () =>
  ServerSecretStore.layer.pipe(
    Layer.provide(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "t3-cloud-cli-state-test-",
      }),
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("CliState", (it) => {
  it.effect("persists desired exposure and clears provisioned relay state", () =>
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;

      assert.isFalse(yield* CliState.readCliDesiredCloudLink);
      yield* CliState.setCliDesiredCloudLink(true);
      assert.isTrue(yield* CliState.readCliDesiredCloudLink);

      for (const name of persistedCloudLinkSecrets) {
        yield* secrets.set(name, new TextEncoder().encode(name));
      }
      yield* CliState.clearPersistedCloudLink;

      assert.isFalse(yield* CliState.readCliDesiredCloudLink);
      for (const name of persistedCloudLinkSecrets) {
        assert.isTrue(Option.isNone(yield* secrets.get(name)));
      }
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("drops only a revoked link, keeping the sign-in and preferences", () =>
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const dropped = [
        CLOUD_LINKED_USER_ID,
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        CLOUD_MINT_PUBLIC_KEY,
        CLOUD_ENDPOINT_RUNTIME_CONFIG,
        CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
        CLOUD_ENDPOINT_TUNNEL_RELEASED,
      ];
      const kept = [RELAY_URL_SECRET, PUBLISH_AGENT_ACTIVITY_SECRET];
      for (const name of [...dropped, ...kept]) {
        yield* secrets.set(name, new TextEncoder().encode(name));
      }
      yield* CliState.setCliDesiredCloudLink(true);

      assert.isFalse(yield* CliState.dropRevokedCloudLink);
      assert.isTrue(Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID)));

      yield* secrets.set(CLOUD_LINK_REVOKED, new TextEncoder().encode("true"));
      assert.isTrue(yield* CliState.dropRevokedCloudLink);
      for (const name of [...dropped, CLOUD_LINK_REVOKED]) {
        assert.isTrue(Option.isNone(yield* secrets.get(name)));
      }
      for (const name of kept) {
        assert.isTrue(Option.isSome(yield* secrets.get(name)));
      }
      assert.isTrue(yield* CliState.readCliDesiredCloudLink);
    }).pipe(Effect.provide(layerTest())),
  );

  it.effect("infers a link request from an older version's mode only while never linked", () =>
    Effect.gen(function* () {
      const secrets = yield* ServerSecretStore.ServerSecretStore;
      const write = (name: string, value: string) =>
        secrets.set(name, new TextEncoder().encode(value));

      assert.isNull(yield* CliState.readCliLinkRequest);
      // An older `t3 connect link --publish-only` that never reached a server start.
      yield* write(CliState.CLOUD_CLI_DESIRED_LINK_SECRET, "publish_only");
      assert.equal(yield* CliState.readCliLinkRequest, "publish_only");
      for (const trace of [CLOUD_LINKED_USER_ID, CLOUD_LINK_REVOKED]) {
        yield* write(trace, "user_test_a");
        assert.isNull(yield* CliState.readCliLinkRequest);
        yield* secrets.remove(trace);
      }

      yield* CliState.setCliDesiredCloudLink(true, "managed");
      assert.equal(yield* CliState.readCliLinkRequest, "managed");
      // Once consumed, an unlinked mode no longer counts as a request.
      yield* CliState.consumeCliLinkRequest;
      assert.isNull(yield* CliState.readCliLinkRequest);
      assert.equal(yield* CliState.readCliDesiredLinkMode, "managed");
    }).pipe(Effect.provide(layerTest())),
  );
});
