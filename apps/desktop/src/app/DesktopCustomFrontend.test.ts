import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";
import * as DesktopCustomFrontend from "./DesktopCustomFrontend.ts";

const unused = Effect.die("unused");

describe("DesktopCustomFrontend", () => {
  it.effect("does not reload when a watched build file changes without a new index.html", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-custom-frontend-" });
      const dist = path.join(root, "dist");
      yield* realFs.makeDirectory(path.join(dist, "assets"), { recursive: true });
      yield* realFs.writeFileString(path.join(dist, "index.html"), "<script src=/assets/a.js>");
      yield* realFs.writeFileString(path.join(dist, "assets", "chunk.js"), "export {}");

      // Windows reports an NTFS last-access update after a read as a change event.
      const events = yield* Queue.unbounded<FileSystem.WatchEvent>();
      const reloads = yield* Ref.make(0);
      const reloaded = yield* Queue.unbounded<void>();
      // The debounce starts its timer as it sees an event; adjusting before then wakes nothing.
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      const timers = yield* Queue.unbounded<void>();
      const clock: Clock.Clock = {
        ...testClock,
        sleep: (duration) =>
          Queue.offer(timers, undefined).pipe(Effect.andThen(testClock.sleep(duration))),
      };
      const layer = DesktopCustomFrontend.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(FileSystem.FileSystem, {
              ...realFs,
              watch: (watched, options) =>
                options?.recursive ? Stream.fromQueue(events) : Stream.never,
            }),
            DesktopAppSettings.layerTest(),
            Layer.succeed(ElectronDialog.ElectronDialog, {
              pickFolder: () => unused,
              pickFiles: () => unused,
              pickSavePath: () => unused,
              showMessageBox: () => unused,
              showMessageBoxSync: () => unused,
              showErrorBox: () => unused,
            }),
            Layer.succeed(DesktopWindow.DesktopWindow, {
              runMainContentsCommand: () =>
                Ref.update(reloads, (n) => n + 1).pipe(
                  Effect.andThen(Queue.offer(reloaded, undefined)),
                ),
            } as unknown as DesktopWindow.DesktopWindow["Service"]),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
        const error = yield* frontend.choose({ directory: dist }, () => Effect.succeed(true));
        assert.strictEqual(error, undefined);
        assert.strictEqual(yield* Ref.get(reloads), 1);

        yield* Queue.clear(reloaded);
        yield* Queue.offer(events, { _tag: "Update", path: path.join(dist, "assets", "chunk.js") });
        yield* Queue.take(timers);
        yield* testClock.adjust("1 second");

        // The watcher handles one event at a time, so the next timer means this one is done.
        yield* Queue.offer(events, { _tag: "Update", path: path.join(dist, "index.html") });
        yield* Queue.take(timers);
        assert.strictEqual(yield* Ref.get(reloads), 1);

        yield* realFs.writeFileString(
          path.join(dist, "index.html"),
          "<script src=/assets/rebuilt.js>",
        );
        yield* testClock.adjust("1 second");
        yield* Queue.take(reloaded);
        assert.strictEqual(yield* Ref.get(reloads), 2);
      }).pipe(Effect.provide(layer), Effect.provideService(Clock.Clock, clock));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
