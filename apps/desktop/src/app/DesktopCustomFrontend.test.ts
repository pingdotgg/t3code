import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type * as Electron from "electron";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as ElectronDialog from "../electron/ElectronDialog.ts";
import * as ElectronShell from "../electron/ElectronShell.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import * as DesktopFrontendPages from "../window/DesktopFrontendPages.ts";
import { pickCustomFrontend } from "../window/DesktopFrontendPicker.ts";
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

  it.effect(
    "preserves folder whitespace while falling back to trimmed pasted paths in the frontend picker",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* realFs.makeTempDirectoryScoped({ prefix: "t3-custom-frontend-" });
        const spacedDist = path.join(root, "dist ");
        const plainSiblingDist = path.join(root, "dist");
        const plainDist = path.join(root, "plain-dist");
        const emptySpacedDist = path.join(root, "empty-dist ");
        const populatedTrimmedDist = path.join(root, "empty-dist");
        const homeDirectory = path.join(root, "home");
        const homePlainDist = path.join(homeDirectory, "plain-dist");
        const homeSpacedDist = path.join(homeDirectory, "spaced-dist ");
        for (const dir of [
          spacedDist,
          plainSiblingDist,
          plainDist,
          populatedTrimmedDist,
          homePlainDist,
          homeSpacedDist,
        ]) {
          yield* realFs.makeDirectory(dir, { recursive: true });
          yield* realFs.writeFileString(path.join(dir, "index.html"), "<html>ok</html>");
        }
        yield* realFs.makeDirectory(emptySpacedDist, { recursive: true });

        type PickerChooseInput = Parameters<
          DesktopCustomFrontend.DesktopCustomFrontend["Service"]["choose"]
        >[0];
        const submitPicker = (
          source: string,
          choose: DesktopCustomFrontend.DesktopCustomFrontend["Service"]["choose"],
        ) =>
          Effect.gen(function* () {
            const loadedUrls = yield* Queue.unbounded<string>();
            let destroyed = false;
            let willNavigate:
              | ((event: { preventDefault: () => void }, url: string) => void)
              | undefined;
            let onClosed: (() => void) | undefined;
            const pickerWindow = {
              isDestroyed: () => destroyed,
              loadURL: (url: string) => {
                Queue.offerUnsafe(loadedUrls, url);
                return Promise.resolve();
              },
              webContents: {
                setWindowOpenHandler: () => {},
                on: (event: string, listener: (...args: readonly unknown[]) => void) => {
                  if (event === "will-navigate") {
                    willNavigate = listener as typeof willNavigate;
                  }
                },
              },
              getContentBounds: () => ({ width: 560, height: 355 }),
              setContentSize: () => {},
              once: (event: string, listener: () => void) => {
                if (event === "closed") onClosed = listener;
              },
              show: () => {},
              close: () => {
                destroyed = true;
                onClosed?.();
              },
              destroy: () => {
                destroyed = true;
              },
            } as unknown as Electron.BrowserWindow;

            const pickerLayer = Layer.mergeAll(
              Layer.effect(
                ElectronWindow.ElectronWindow,
                ElectronWindow.make.pipe(
                  Effect.map((windows) => ({
                    ...windows,
                    create: () => Effect.succeed(pickerWindow),
                  })),
                ),
              ).pipe(Layer.provide(Layer.succeed(HostProcess.Platform, "linux"))),
              ElectronDialog.layer,
              ElectronShell.layer,
              DesktopEnvironment.layer({
                dirname: "/repo/apps/desktop/dist-electron",
                homeDirectory,
                platform: "linux",
                processArch: "arm64",
                appVersion: "1.2.3",
                appPath: "/repo",
                isPackaged: false,
                resourcesPath: "/repo/resources",
                runningUnderArm64Translation: false,
              }).pipe(
                Layer.provide(Layer.mergeAll(NodeServices.layer, DesktopConfig.layerTest({}))),
              ),
            );

            const fiber = yield* pickCustomFrontend(Effect.succeed(null), choose).pipe(
              Effect.provide(pickerLayer),
              Effect.forkScoped,
            );
            yield* Queue.take(loadedUrls);
            let prevented = false;
            willNavigate?.(
              {
                preventDefault: () => {
                  prevented = true;
                },
              },
              `${DesktopFrontendPages.PICKER_ORIGIN}/use?source=${encodeURIComponent(source)}`,
            );
            assert.isTrue(prevented);
            return { fiber, loadedUrls, close: () => pickerWindow.close() };
          });

        const frontendLayer = DesktopCustomFrontend.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(FileSystem.FileSystem, {
                ...realFs,
                watch: () => Stream.never,
              }),
              DesktopAppSettings.layerTest(),
              ElectronDialog.layer,
              Layer.succeed(DesktopWindow.DesktopWindow, {
                runMainContentsCommand: () => Effect.void,
              } as unknown as DesktopWindow.DesktopWindow["Service"]),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const frontend = yield* DesktopCustomFrontend.DesktopCustomFrontend;
          const chooseThroughPicker = (source: string) =>
            Effect.gen(function* () {
              const submission = yield* submitPicker(source, frontend.choose);
              yield* Fiber.join(submission.fiber);
              return frontend.current();
            });

          // Real folder names with trailing spaces work directly and via tilde expansion.
          assert.deepStrictEqual(yield* chooseThroughPicker(spacedDist), {
            assetDirectory: yield* realFs.realPath(spacedDist),
          });
          assert.deepStrictEqual(yield* chooseThroughPicker("~/spaced-dist "), {
            assetDirectory: yield* realFs.realPath(homeSpacedDist),
          });

          // Pasted paths with accidental leading or trailing whitespace fall back to trimmed paths.
          const realPlainDist = yield* realFs.realPath(plainDist);
          assert.deepStrictEqual(yield* chooseThroughPicker(` ${plainDist}`), {
            assetDirectory: realPlainDist,
          });
          assert.deepStrictEqual(yield* chooseThroughPicker(`${plainDist} `), {
            assetDirectory: realPlainDist,
          });
          assert.deepStrictEqual(yield* chooseThroughPicker(" ~/plain-dist"), {
            assetDirectory: yield* realFs.realPath(homePlainDist),
          });
          assert.deepStrictEqual(yield* chooseThroughPicker("~/plain-dist "), {
            assetDirectory: yield* realFs.realPath(homePlainDist),
          });

          // An existing folder missing index.html must not silently fall back to a different folder.
          const missingIndexSubmission = yield* submitPicker(emptySpacedDist, frontend.choose);
          const missingIndexUrl = yield* Queue.take(missingIndexSubmission.loadedUrls);
          missingIndexSubmission.close();
          yield* Fiber.join(missingIndexSubmission.fiber);
          assert.include(decodeURIComponent(missingIndexUrl), `value="${emptySpacedDist}"`);
          assert.deepStrictEqual(frontend.current(), {
            assetDirectory: yield* realFs.realPath(homePlainDist),
          });
        }).pipe(Effect.provide(frontendLayer));

        const serverInputs: PickerChooseInput[] = [];
        const serverSubmission = yield* submitPicker("  http://127.0.0.1:5733  ", (input) => {
          serverInputs.push(input);
          return Effect.undefined;
        });
        yield* Fiber.join(serverSubmission.fiber);
        assert.deepStrictEqual(serverInputs, [{ server: "http://127.0.0.1:5733" }]);

        const blankSubmission = yield* submitPicker("   ", () => Effect.succeed("missing folder"));
        const blankUrl = yield* Queue.take(blankSubmission.loadedUrls);
        blankSubmission.close();
        yield* Fiber.join(blankSubmission.fiber);
        assert.include(decodeURIComponent(blankUrl), 'value=""');
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});
