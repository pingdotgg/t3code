import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/**
 * The desktop's shell PATH and proxy bypass can arrive after drivers were built against a bare
 * environment. PATH-only updates rebuild missing providers; proxy bypass updates drain-rebuild
 * enabled providers too so installed adapters pick up the new NO_PROXY/no_proxy.
 */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* Stream.merge(
      receiver.pathChanges.pipe(Stream.as("missing" as const)),
      receiver.proxyBypassChanges.pipe(Stream.as("enabled" as const)),
    ).pipe(
      Stream.runForEach((scope) =>
        scope === "enabled"
          ? providers.rebuildEnabledAndRefresh
          : providers.rebuildMissingAndRefresh,
      ),
      Effect.forkScoped,
    );
  }),
);
