import { UsageReadError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Semaphore from "effect/Semaphore";

import type * as UsageServiceLive from "./UsageServiceLive.ts";
import { UsageService } from "./UsageServiceTag.ts";

type UsageServiceLiveEnv = Layer.Services<typeof UsageServiceLive.layerLive>;

let liveModulePromise: Promise<typeof UsageServiceLive> | undefined;
const loadUsageServiceLive = (): Promise<typeof UsageServiceLive> =>
  (liveModulePromise ??= import("./UsageServiceLive.ts").catch((error) => {
    liveModulePromise = undefined;
    throw error;
  }));

export const layer: Layer.Layer<UsageService, never, UsageServiceLiveEnv> = Layer.effect(
  UsageService,
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const services = yield* Effect.context<UsageServiceLiveEnv>();
    const mutex = yield* Semaphore.make(1);
    let cached: UsageService["Service"] | undefined;

    const load: Effect.Effect<UsageService["Service"], UsageReadError> = mutex.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          if (cached !== undefined) return cached;
          const mod = yield* Effect.tryPromise({
            try: loadUsageServiceLive,
            catch: (cause) =>
              new UsageReadError({
                reason: "scanFailed",
                detail: "Failed to load usage service.",
                cause,
              }),
          });
          const built = yield* Layer.buildWithScope(mod.layerLive, scope).pipe(
            Effect.provideContext(services),
          );
          cached = Context.get(built, UsageService);
          return cached;
        }),
      ),
    );

    return UsageService.of({
      readSummary: Effect.fn("UsageService.readSummary")(function* (input) {
        return yield* (yield* load).readSummary(input);
      }),
      refreshRates: Effect.flatMap(Effect.orDie(load), (service) => service.refreshRates),
    });
  }),
);
