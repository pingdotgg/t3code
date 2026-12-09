import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { runEnvironmentLabelRelaySync } from "./EnvironmentLabelRelaySync.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";

// The label subscription and the relay sync both live as long as the server
// does; upstream's startup no longer carries the sequential reactor scope
// this used to hang off, so callers hand over a dedicated one.
export const startEnvironmentLabelFollowers = Effect.fn("startEnvironmentLabelFollowers")(
  function* (scope: Scope.Scope) {
    const settings = yield* ServerSettings.ServerSettingsService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const changes = yield* settings.subscribeChanges.pipe(Scope.provide(scope));
    const initialSettings = yield* settings.getSettings;
    yield* environment.setEnvironmentLabel(initialSettings.environmentLabel);
    yield* changes.pipe(
      Stream.runForEach((next) => environment.setEnvironmentLabel(next.environmentLabel)),
      Scope.provide(scope),
      Effect.forkIn(scope),
    );
    // The sync reads relay credentials from the secret store and performs its
    // own HTTP; both layers are bound here so the startup requirement stays
    // narrow (matches how the reactor binds the relay publisher).
    yield* runEnvironmentLabelRelaySync().pipe(
      Effect.provide(Layer.merge(ServerSecretStore.layer, FetchHttpClient.layer)),
      Scope.provide(scope),
      Effect.forkScoped,
    );
  },
);
