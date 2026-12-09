import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import { Wakeups } from "@t3tools/client-runtime/connection";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";

import type { NetworkPath } from "app-t3platform";

const signals = vi.hoisted(() => ({
  path: { status: "online", kind: "wifi" } as NetworkPath,
  pathListener: Promise.withResolvers<(path: NetworkPath) => void>(),
}));

vi.mock("nitro-ui-core", () => ({ Platform: { OS: "ios" } }));
vi.mock("./cache.ts", async () => {
  const { empty } = await import("effect/Layer");
  return { layer: empty, queryStoreLayer: empty };
});
vi.mock("../platform/deviceSignals.ts", () => ({
  currentAppState: () => "active",
  currentNetworkPath: () => signals.path,
  lastBackgroundDurationMs: () => undefined,
  onAppStateChange: () => () => {},
  onNetworkPathChange: (listener: (path: NetworkPath) => void) => {
    signals.pathListener.resolve(listener);
    return () => {};
  },
}));

import { layer } from "./platform.ts";

describe("network path wakeups", () => {
  it.effect("wakes on a Wi-Fi to cellular move through a brief offline path", () =>
    Effect.gen(function* () {
      const wakeups = yield* Wakeups.ConnectionWakeups;
      const first = yield* wakeups.changes.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      const emit = yield* Effect.promise(() => signals.pathListener.promise);

      emit({ status: "offline", kind: "none" });
      emit({ status: "online", kind: "cellular" });

      expect(yield* Fiber.join(first)).toEqual(["network-changed"]);
    }).pipe(Effect.provide(layer)),
  );
});
