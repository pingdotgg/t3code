import { EnvironmentId } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import type { ConnectionCatalogEntry } from "../connection/catalog.ts";
import type { NetworkStatus } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import { ShellSnapshotLoader } from "./shellSnapshotHttp.ts";
import * as EnvironmentShells from "./environmentShells.ts";

const environmentId = EnvironmentId.make("env-quiet");

let syncs = 0;
const started = Deferred.makeUnsafe<void>();
const followStream = () => {
  syncs += 1;
  return Stream.fromEffect(Deferred.succeed(started, undefined)).pipe(
    Stream.drain,
    Stream.concat(Stream.never),
  );
};
// The fake sync never reads the cache or the HTTP snapshot it is handed.
const services = Layer.mergeAll(
  Layer.unwrap(
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>
      >(new Map());
      const networkStatus = yield* SubscriptionRef.make<NetworkStatus>("online");
      return Layer.mock(EnvironmentRegistry.EnvironmentRegistry, {
        entries,
        networkStatus,
        followStream,
      });
    }),
  ),
  Layer.mock(EnvironmentCacheStore, {}),
  Layer.mock(ShellSnapshotLoader, {}),
);

it.effect("a quiet read never starts an environment's shell sync, and follows one running", () =>
  Effect.gen(function* () {
    const shells = yield* EnvironmentShells.EnvironmentShells;
    const seen = yield* Queue.unbounded<EnvironmentShells.EnvironmentShellState>();
    const quiet = yield* shells.quietChanges(environmentId).pipe(
      Stream.runForEach((state) => Queue.offer(seen, state)),
      Effect.forkChild,
    );
    assert.strictEqual(yield* Queue.take(seen), EnvironmentShells.EMPTY_SHELL_STATE);
    assert.strictEqual(syncs, 0);

    // Another reader starts the sync; the quiet read follows its state without a sync of its own.
    const reader = yield* shells.changes(environmentId).pipe(Stream.runDrain, Effect.forkChild);
    yield* Queue.take(seen);
    yield* Deferred.await(started);
    assert.strictEqual(syncs, 1);

    // Once that reader has left and the sync has stopped, the quiet read keeps nothing alive.
    yield* Fiber.interrupt(reader);
    yield* TestClock.adjust("31 seconds");
    assert.strictEqual(yield* Queue.take(seen), EnvironmentShells.EMPTY_SHELL_STATE);
    assert.strictEqual(syncs, 1);
    yield* Fiber.interrupt(quiet);
  }).pipe(Effect.provide(EnvironmentShells.layer.pipe(Layer.provide(services)))),
);
