import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import { BearerConnectionProfile } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import { BearerConnectionTarget } from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes } from "./routes.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("saved-environment");
const saved = new BearerConnectionTarget({
  environmentId,
  connectionId: "bearer:existing",
  label: "Saved",
});
const profile = new BearerConnectionProfile({
  connectionId: saved.connectionId,
  environmentId,
  label: saved.label,
  httpBaseUrl: "https://example.test/",
  wsBaseUrl: "wss://example.test/",
});
const target = {
  alias: "devbox",
  hostname: "devbox.example.test",
  username: "developer",
  port: 22,
};

describe("SSH route onboarding", () => {
  it.effect.each([
    { failure: "ConnectionPersistenceError", provisionedId: environmentId },
    { failure: "ConnectionBlockedError", provisionedId: EnvironmentId.make("different-machine") },
  ] as const)("releases the unsaved route after $failure", ({ failure, provisionedId }) =>
    Effect.gen(function* () {
      const settlements: boolean[] = [];
      const dependencies = Layer.mergeAll(
        Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
          rememberCheckedDescriptor: () => Effect.void,
        }),
        Layer.succeed(ClientCapabilities.ClientPresentation, { metadata: {} }),
        FetchHttpClient.layer,
        Layer.mock(Persistence.ConnectionTargetStore)({
          list: Effect.succeed([saved]),
          listDisabled: Effect.succeed([]),
        }),
        Layer.mock(Persistence.ConnectionRegistrationStore)({
          register: () =>
            Effect.fail(
              new Persistence.ConnectionPersistenceError({
                operation: "register-connection",
                message: "Storage unavailable",
              }),
            ),
        }),
        Layer.mock(Persistence.EnvironmentCacheStore)({}),
        Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({
          get: () => Effect.succeedSome(profile),
        }),
        Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({}),
        Layer.mock(ClientCapabilities.SshEnvironmentGateway)({
          provision: () =>
            Effect.succeed({
              environmentId: provisionedId,
              label: "Devbox",
              bootstrap: {
                target,
                httpBaseUrl: "http://127.0.0.1:3201",
                wsBaseUrl: "ws://127.0.0.1:3201",
                pairingToken: "pairing-token",
              },
              bearerToken: "bearer-token",
              finishTunnelClaim: (retain) =>
                Effect.sync(() => {
                  settlements.push(retain);
                }),
            }),
        }),
        Layer.mock(Connectivity.Connectivity)({ status: Effect.succeed("online") }),
        Layer.mock(ConnectionDriver.ConnectionDriver)({ connect: () => Effect.never }),
        Layer.mock(ConnectionWakeups.ConnectionWakeups)({ changes: Stream.never }),
      );
      const layer = Onboarding.layer.pipe(
        Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))),
      );
      yield* Effect.gen(function* () {
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        const error = yield* onboarding
          .registerSsh({ target, expectedEnvironmentId: environmentId })
          .pipe(Effect.flip);
        const entry = (yield* SubscriptionRef.get(registry.entries)).get(environmentId);
        assert(entry !== undefined);
        assert.deepStrictEqual(
          connectionRoutes(entry).map(({ target }) => target),
          [saved],
        );
        assert.strictEqual(error._tag, failure);
        assert.deepStrictEqual(settlements, [false]);
      }).pipe(Effect.provide(layer));
    }),
  );
});
