import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as TandemScreenLock from "./TandemScreenLock.ts";

it.effect(
  "hears the screen lock and unlock, also when it was locked before the app started",
  () => {
    const listeners = new Map<string, () => void>();
    const seen: Array<boolean> = [];
    return Effect.gen(function* () {
      yield* TandemScreenLock.watch((isLocked) => seen.push(isLocked));
      listeners.get("unlock-screen")?.();
      listeners.get("lock-screen")?.();
      assert.deepStrictEqual(seen, [true, false, true]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(ElectronApp.ElectronApp, {
            ...ElectronApp.make,
            whenReady: Effect.void,
          }),
          Layer.succeed(ElectronPowerMonitor.ElectronPowerMonitor, {
            ...ElectronPowerMonitor.make,
            getSystemIdleState: () => Effect.succeed("locked"),
            onSimpleEvent: (name, listener) =>
              Effect.acquireRelease(
                Effect.sync(() => void listeners.set(name, listener)),
                () => Effect.sync(() => void listeners.delete(name)),
              ),
          }),
        ),
      ),
    );
  },
);
