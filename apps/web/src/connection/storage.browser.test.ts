import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

describe("IndexedDB connection catalog", () => {
  it.effect("pins saved from two tabs at once both survive", () =>
    Effect.gen(function* () {
      const openTab = Effect.map(Layer.build(ConnectionStorage.layer), (context) =>
        Effect.provide(context),
      );
      const first = yield* openTab;
      const second = yield* openTab;
      const pin = (environmentId: EnvironmentId) =>
        Effect.gen(function* () {
          yield* (yield* Persistence.ConnectionRegistrationStore).setPinned(environmentId, true);
        });
      const a = EnvironmentId.make("pin-first-tab");
      const b = EnvironmentId.make("pin-second-tab");

      yield* Effect.all([pin(a).pipe(first), pin(b).pipe(second)], { concurrency: "unbounded" });

      const reload = yield* openTab;
      const pinned = yield* Effect.gen(function* () {
        return yield* (yield* Persistence.ConnectionTargetStore).listPinned;
      }).pipe(reload);
      expect(pinned.toSorted()).toEqual([a, b]);
    }).pipe(Effect.scoped),
  );
});
