import { Persistence, ThreadTriageOutboxStore } from "@t3tools/client-runtime/platform";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { layerStorage } from "./platform.ts";

const KEY = "t3code:thread-triage-outbox";

// A settle and a snooze apps/web queued while their machine was offline, as it stores them.
const queuedInAppsWeb = JSON.stringify({
  entries: [
    {
      environmentId: "studio",
      threadId: "thread-a",
      commandId: "command-a",
      action: { type: "settle" },
      queuedAt: "2026-12-01T12:00:00.000Z",
      seen: "[]",
    },
    {
      environmentId: "studio",
      threadId: "thread-b",
      commandId: "command-b",
      action: { type: "snooze", snoozedUntil: "2026-12-02T09:00:00.000Z" },
      queuedAt: "2026-12-01T12:05:00.000Z",
      seen: "[]",
    },
  ],
});

it.live(
  "settles and snoozes apps/web queued offline are still waiting to sync after the switch",
  () =>
    Effect.gen(function* () {
      window.localStorage.setItem(KEY, queuedInAppsWeb);
      yield* Effect.addFinalizer(() => Effect.sync(() => window.localStorage.removeItem(KEY)));

      const store = yield* ThreadTriageOutboxStore;
      const pending = yield* store.update((stored) => stored);
      assert.deepStrictEqual(
        pending.map((entry) => [entry.commandId, entry.action.type]),
        [
          ["command-a", "settle"],
          ["command-b", "snooze"],
        ],
      );
      // Synced entries leave the shared key, so apps/web doesn't send them again after a rollback.
      yield* store.update((stored) => stored.filter((entry) => entry.commandId !== "command-a"));
      assert.include(window.localStorage.getItem(KEY), "command-b");
      assert.notInclude(window.localStorage.getItem(KEY), "command-a");
      // Removing the environment drops what is still queued for it.
      yield* (yield* Persistence.EnvironmentOwnedDataCleanup).clear(EnvironmentId.make("studio"));
      assert.deepStrictEqual(yield* store.update((stored) => stored), []);
    }).pipe(Effect.provide(layerStorage.pipe(Layer.provide(AtomRegistry.layer))), Effect.scoped),
);

it.live("another tab's offline settle reaches this tab, as in apps/web", () =>
  Effect.gen(function* () {
    const store = yield* ThreadTriageOutboxStore;
    const changed = yield* store.changes.pipe(Stream.runHead, Effect.forkScoped);
    yield* Effect.yieldNow;
    window.dispatchEvent(new StorageEvent("storage", { key: "unrelated" }));
    window.dispatchEvent(new StorageEvent("storage", { key: KEY }));
    assert.isTrue(Option.isSome(yield* Fiber.join(changed)));
  }).pipe(Effect.provide(layerStorage.pipe(Layer.provide(AtomRegistry.layer))), Effect.scoped),
);
