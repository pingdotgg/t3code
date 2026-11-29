import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import * as LazyResource from "../LazyResource.ts";
import { ProviderInstallation } from "./ProviderInstallationDefinition.ts";

/** Installation management is only needed by setup and update actions, not status hydration. */
export const layer = LazyResource.layer(
  ProviderInstallation,
  Effect.gen(function* () {
    const { get } = yield* LazyResource.makeLayer(
      ProviderInstallation,
      Effect.map(
        Effect.promise(() => import("./providerInstallation.ts")),
        (live) => live.layer,
      ),
    );
    return ProviderInstallation.of({
      start: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.start(...args));
      }),
      cancel: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.cancel(...args));
      }),
      subscribe: (...args) =>
        Stream.unwrap(Effect.map(get, (service) => service.subscribe(...args))),
      remove: Effect.fnUntraced(function* (...args) {
        return yield* Effect.flatMap(get, (service) => service.remove(...args));
      }),
    });
  }),
);
