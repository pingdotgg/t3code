import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Metric from "effect/Metric";
import * as PubSub from "effect/PubSub";

import * as Retained from "./Retained.ts";

const readGauge = (id: string, attributes: Readonly<Record<string, string>>) =>
  Effect.map(Metric.snapshot, (snapshots) => {
    const found = snapshots.find(
      (snapshot) =>
        snapshot.id === id &&
        Object.entries(attributes).every(([key, value]) => snapshot.attributes?.[key] === value),
    );
    return found?.type === "Gauge" ? Number(found.state.value) : undefined;
  });

describe("Retained", () => {
  it.effect("reads structures at snapshot time and unregisters with its scope", () => {
    const registry = new Map();
    const entries = new Map<string, number>();
    let bytes = 0;
    return Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Retained.register("test_structure", {
            entries: () => entries.size,
            bytes: () => bytes,
          });
          entries.set("a", 1);
          bytes = 42;
          assert.equal(
            yield* readGauge("t3_server_retained_entries", { structure: "test_structure" }),
            1,
          );
          assert.equal(
            yield* readGauge("t3_server_retained_bytes", { structure: "test_structure" }),
            42,
          );
        }),
      );
      assert.isUndefined(
        yield* readGauge("t3_server_retained_entries", { structure: "test_structure" }),
      );
    }).pipe(Effect.provideService(Metric.MetricRegistry, registry));
  });

  it.effect("reports PubSub queue depth without publish-side bookkeeping", () =>
    Effect.gen(function* () {
      const registry = new Map();
      yield* Effect.scoped(
        Effect.gen(function* () {
          const pubsub = yield* PubSub.unbounded<number>();
          yield* Retained.registerPubSub("test_pubsub", pubsub);
          const subscription = yield* PubSub.subscribe(pubsub);
          yield* PubSub.publishAll(pubsub, [1, 2, 3]);
          assert.equal(
            yield* readGauge("t3_server_retained_entries", { structure: "test_pubsub" }),
            3,
          );
          yield* PubSub.take(subscription);
          assert.equal(
            yield* readGauge("t3_server_retained_entries", { structure: "test_pubsub" }),
            2,
          );
        }),
      ).pipe(Effect.provideService(Metric.MetricRegistry, registry));
    }),
  );
});
