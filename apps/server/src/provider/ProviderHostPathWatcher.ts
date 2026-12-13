import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as DesktopTelemetryReceiver from "../resourceTelemetry/DesktopTelemetryReceiver.ts";
import { ServerLifecycleEvents } from "../serverLifecycleEvents.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

/** The desktop's shell PATH can arrive after drivers were built and checked against a bare one. */
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const receiver = yield* DesktopTelemetryReceiver.DesktopTelemetryReceiver;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const lifecycle = yield* ServerLifecycleEvents;
    yield* receiver.pathChanges.pipe(
      Stream.runForEach(() =>
        lifecycle.awaitProviderStartup.pipe(Effect.andThen(providers.rebuildMissingAndRefresh)),
      ),
      Effect.forkScoped,
    );
  }),
);
