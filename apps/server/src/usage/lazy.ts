import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as LazyResource from "../LazyResource.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { UsageService } from "./UsageServiceDefinition.ts";

/** Keeps transcript readers, pricing tables and provider usage adapters out of server boot. */
export const layer = <E, R>(
  settingsLayer: Layer.Layer<ServerSettings.ServerSettingsService, E, R>,
) =>
  LazyResource.layer(
    UsageService,
    Effect.gen(function* () {
      const { get } = yield* LazyResource.makeLayer(
        UsageService,
        Effect.gen(function* () {
          const [
            usage,
            antigravity,
            muse,
            cursorAccounts,
            cursorReader,
            codexHistory,
            providerHost,
          ] = yield* Effect.all([
            Effect.promise(() => import("./UsageService.ts")),
            Effect.promise(() => import("../provider/Drivers/AntigravityUsage.ts")),
            Effect.promise(() => import("@t3tools/provider-muse/server/MuseUsageHome")),
            Effect.promise(() => import("@t3tools/provider-cursor/server/CursorUsageAccounts")),
            Effect.promise(() => import("@t3tools/provider-cursor/server/CursorAccountReader")),
            Effect.promise(() => import("./CodexUsageHistory.ts")),
            Effect.promise(() => import("../provider/ProviderHostLive.ts")),
          ] as const);
          const optional = Layer.mergeAll(
            antigravity.layer,
            muse.layer,
            cursorAccounts.layer.pipe(Layer.provide(cursorReader.layer)),
            codexHistory.layer,
          ).pipe(Layer.provide(providerHost.layer.pipe(Layer.provide(ServerSecretStore.layer))));
          return usage.layer.pipe(Layer.provide(optional), Layer.provide(settingsLayer));
        }),
      );
      return UsageService.of({
        readSummary: Effect.fnUntraced(function* (...args) {
          return yield* Effect.flatMap(get, (service) => service.readSummary(...args));
        }),
        refreshRates: Effect.flatMap(get, (service) => service.refreshRates),
      });
    }),
  );
