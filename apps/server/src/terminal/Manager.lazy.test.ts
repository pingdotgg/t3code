import { assert, it } from "@effect/vitest";
import type { TerminalMetadataStreamEvent } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi, expect } from "vite-plus/test";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as Manager from "./Manager.ts";

const runtime = vi.hoisted(() => ({ builds: 0 }));
vi.mock("./ManagerLive.ts", async () => {
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Manager = await import("./Manager.ts");
  const Events = await import("./TerminalEvents.ts");
  return {
    layer: () =>
      Layer.effectContext(
        Effect.gen(function* () {
          runtime.builds++;
          const events = yield* Events.TerminalEvents;
          if (events === undefined) return yield* Effect.die("missing shared events");
          return yield* Layer.build(
            Layer.mock(Manager.TerminalManager)({
              getShell: (input) =>
                Effect.sync(() => events.publishMetadata({ type: "removed", ...input })).pipe(
                  Effect.andThen(events.publish({ type: "closed", ...input })),
                  Effect.as("bash"),
                ),
            }),
          );
        }),
      ),
  };
});

it.effect("keeps metadata and event subscribers live without initializing terminal execution", () =>
  Effect.scoped(
    Effect.gen(function* () {
      runtime.builds = 0;
      // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off -- The mocked implementation needs no platform services.
      const layer = Manager.layer(
        deriveProviderInstanceConfigMap,
      ) as Layer.Layer<Manager.TerminalManager>;
      const context = yield* Layer.build(layer);
      const manager = Context.get(context, Manager.TerminalManager);
      const removed = yield* Deferred.make<void>();
      const metadata: TerminalMetadataStreamEvent[] = [];
      let events = 0;
      const stopMetadata = yield* manager.subscribeMetadata((event) =>
        Effect.sync(() => {
          metadata.push(event);
          if (event.type === "remove") Deferred.doneUnsafe(removed, Effect.void);
        }),
      );
      const stopEvents = yield* manager.subscribe(() =>
        Effect.sync(() => {
          events++;
        }),
      );
      assert.strictEqual(runtime.builds, 0);
      expect(metadata[0]).toEqual({
        type: "snapshot",
        managerId: expect.any(String),
        terminals: [],
      });
      assert.strictEqual(
        yield* manager.getShell({ threadId: "thread", terminalId: "terminal" }),
        "bash",
      );
      yield* Deferred.await(removed);
      assert.strictEqual(runtime.builds, 1);
      assert.strictEqual(events, 1);
      assert.deepEqual(metadata[1], { type: "remove", threadId: "thread", terminalId: "terminal" });
      stopMetadata();
      stopEvents();
      yield* manager.getShell({ threadId: "thread", terminalId: "terminal" });
      assert.strictEqual(events, 1);
      assert.strictEqual(metadata.length, 2);
    }),
  ),
);
