import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";

import type * as Electron from "electron";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopSshEnvironment from "../ssh/DesktopSshEnvironment.ts";
import * as DesktopSystemResume from "./DesktopSystemResume.ts";

const makeHarness = Effect.fn("makeHarness")(function* (options: {
  readonly hasMainWindow: boolean;
  readonly revalidate: (call: number) => Effect.Effect<void>;
}) {
  const events: Array<string> = [];
  const signal = yield* Queue.unbounded<string>();
  const record = (event: string) => {
    events.push(event);
    Queue.offerUnsafe(signal, event);
  };
  const listeners = new Set<() => void>();
  let revalidations = 0;

  const powerMonitor = Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
    onSimpleEvent: (eventName, listener) =>
      eventName === "resume"
        ? Effect.acquireRelease(
            Effect.sync(() => {
              listeners.add(listener);
            }),
            () =>
              Effect.sync(() => {
                listeners.delete(listener);
              }),
          ).pipe(Effect.asVoid)
        : Effect.void,
  });

  const ssh = Layer.mock(DesktopSshEnvironment.DesktopSshEnvironment, {
    revalidateTunnels: Effect.suspend(() => {
      revalidations += 1;
      record(`revalidate:${revalidations}`);
      return options.revalidate(revalidations).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            record(`revalidated:${revalidations}`);
          }),
        ),
      );
    }),
  });

  const mainWindow = {
    webContents: {
      send: (channel: string) => {
        record(`send:${channel}`);
      },
    },
  } as unknown as Electron.BrowserWindow;
  const windows = Layer.mock(ElectronWindow.ElectronWindow, {
    main: Effect.succeed(options.hasMainWindow ? Option.some(mainWindow) : Option.none()),
    create: () => Effect.die("a resume must never create a window"),
    reveal: () => Effect.die("a resume must never reveal a window"),
    currentMainOrFirst: Effect.die("a resume must only use the main window"),
  });

  return {
    layer: DesktopSystemResume.layer.pipe(
      Layer.provide(Layer.mergeAll(powerMonitor, ssh, windows)),
    ),
    resume: () => {
      for (const listener of listeners) listener();
    },
    listenerCount: () => listeners.size,
    events,
    signal,
  };
});

describe("DesktopSystemResume", () => {
  it.effect("revalidates SSH forwards, then tells the main window the system resumed", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ hasMainWindow: true, revalidate: () => Effect.void });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);

      harness.resume();
      for (let i = 0; i < 3; i++) yield* Queue.take(harness.signal);

      assert.deepStrictEqual(harness.events, [
        "revalidate:1",
        "revalidated:1",
        "send:desktop:system-resumed",
      ]);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("sends nothing when the renderer's window is gone but still repairs forwards", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ hasMainWindow: false, revalidate: () => Effect.void });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);

      harness.resume();
      assert.strictEqual(yield* Queue.take(harness.signal), "revalidate:1");
      assert.strictEqual(yield* Queue.take(harness.signal), "revalidated:1");
      harness.resume();
      assert.strictEqual(yield* Queue.take(harness.signal), "revalidate:2");
      assert.strictEqual(yield* Queue.take(harness.signal), "revalidated:2");

      assert.deepStrictEqual(harness.events, [
        "revalidate:1",
        "revalidated:1",
        "revalidate:2",
        "revalidated:2",
      ]);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("collapses resumes that arrive during a repair pass into one more pass", () =>
    Effect.gen(function* () {
      const started = yield* Queue.unbounded<number>();
      const release = yield* Queue.unbounded<void>();
      const harness = yield* makeHarness({
        hasMainWindow: true,
        revalidate: (call) => Queue.offer(started, call).pipe(Effect.andThen(Queue.take(release))),
      });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);

      harness.resume();
      assert.strictEqual(yield* Queue.take(started), 1);
      harness.resume();
      harness.resume();
      harness.resume();
      yield* Queue.offer(release, undefined);
      assert.strictEqual(yield* Queue.take(started), 2);
      yield* Queue.offer(release, undefined);
      let sends = 0;
      while (sends < 2) {
        if ((yield* Queue.take(harness.signal)).startsWith("send:")) sends += 1;
      }

      yield* Effect.yieldNow;
      assert.isTrue(Option.isNone(yield* Queue.poll(started)));
      yield* Scope.close(scope, Exit.void);
    }),
  );

  it.effect("stops listening for resume when its scope closes", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ hasMainWindow: true, revalidate: () => Effect.void });
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(harness.layer, scope);
      assert.strictEqual(harness.listenerCount(), 1);

      yield* Scope.close(scope, Exit.void);

      assert.strictEqual(harness.listenerCount(), 0);
    }),
  );
});
