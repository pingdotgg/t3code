import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeThreadProjectionFixture } from "../test-fixtures";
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

describe("IndexedDB thread cache", () => {
  it.effect("a background save fills a missing copy and replaces only an older one", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("thread-background-save");
      const projection = makeThreadProjectionFixture();
      const snapshot = (snapshotSequence: number, eventLogId?: string) => ({
        snapshotSequence,
        ...(eventLogId === undefined ? {} : { eventLogId }),
        projection,
      });
      const sequenceAfter = (
        snapshotSequence: number,
        { eventLogId, wanted = true }: { eventLogId?: string; wanted?: boolean } = {},
      ) =>
        cache
          .saveThreadIfNewer(environmentId, snapshot(snapshotSequence, eventLogId), () => wanted)
          .pipe(
            Effect.andThen(cache.loadThread(environmentId, projection.thread.id)),
            Effect.map(Option.map((stored) => stored.snapshotSequence)),
          );
      expect(yield* sequenceAfter(11, { wanted: false })).toEqual(Option.none());
      expect(yield* sequenceAfter(11)).toEqual(Option.some(11));
      yield* cache.saveThread(environmentId, snapshot(12));
      expect(yield* sequenceAfter(11)).toEqual(Option.some(12));
      expect(yield* sequenceAfter(13)).toEqual(Option.some(13));
      yield* cache.saveThread(environmentId, snapshot(500, "log-before-restore"));
      expect(yield* sequenceAfter(100, { eventLogId: "log-restored" })).toEqual(Option.some(100));
      yield* cache.saveThread(environmentId, snapshot(500, "log-before-restore"));
      expect(yield* sequenceAfter(499, { eventLogId: "log-before-restore" })).toEqual(
        Option.some(500),
      );
      yield* cache.clear(environmentId);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});
