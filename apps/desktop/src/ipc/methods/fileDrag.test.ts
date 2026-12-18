import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

const { startDrag, getFileIcon, getPath, fetch } = vi.hoisted(() => ({
  startDrag: vi.fn(),
  getFileIcon: vi.fn(async () => "file-icon"),
  getPath: vi.fn(),
  fetch: vi.fn(),
}));
vi.mock("electron", () => ({ app: { getFileIcon, getPath } }));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { cancelFileDrag, startFileDrag } from "./fileDrag.ts";

it.effect("only drags existing absolute paths from the host environment and app window", () =>
  Effect.gen(function* () {
    startDrag.mockClear();
    getFileIcon.mockClear();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const filePath = path.join(stateDir, "file with spaces.txt");
    yield* fs.writeFileString(filePath, "file");
    yield* fs.writeFileString(path.join(stateDir, "environment-id"), "host\n");
    const start = (input: unknown, platform = "darwin", sender = 1) =>
      startFileDrag.handler(input, { sender: { id: sender } }).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          path,
          stateDir,
          platform,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({ webContents: { id: 1, startDrag, session: { fetch } } }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
      );
    const run = (environmentId: string, target: string, platform?: string, sender?: number) =>
      start({ environmentId, path: target }, platform, sender);
    assert.isFalse(yield* run("remote", filePath));
    assert.isFalse(yield* run("host", "relative.txt"));
    assert.isFalse(yield* run("host", `${filePath}:12`));
    assert.isFalse(yield* run("host", filePath, "linux"));
    assert.isFalse(yield* run("host", filePath, "darwin", 2));
    assert.strictEqual(startDrag.mock.calls.length, 0);
    assert.isTrue(yield* run("host", filePath));
    assert.isTrue(yield* run("host", filePath, "win32"));
    assert.deepEqual(startDrag.mock.calls, [
      [{ file: filePath, icon: "file-icon" }],
      [{ file: filePath, icon: "file-icon" }],
    ]);
    yield* fs.remove(path.join(stateDir, "environment-id"));
    assert.isFalse(yield* run("host", filePath));
    assert.strictEqual(startDrag.mock.calls.length, 2);

    // Another environment's file is fetched to this computer, then dragged from there.
    getPath.mockReturnValue(stateDir);
    const url = "https://remote.example/api/assets/token/report.txt";
    fetch.mockImplementation(async () => new Response("remote file"));
    assert.isFalse(yield* start({ url: "file:///etc/passwd", name: "passwd" }));
    assert.isFalse(yield* start({ url, name: ".." }));
    assert.isFalse(yield* start({ url, name: "report.txt" }, "darwin", 2));
    assert.isFalse(yield* start({ url, name: "report.txt" }, "win32"));
    assert.strictEqual(fetch.mock.calls.length, 0);
    assert.isTrue(yield* start({ url, name: "../a:b/report.txt" }));
    const dragged: string = startDrag.mock.calls[2]![0].file;
    assert.strictEqual(path.basename(dragged), ".._a_b_report.txt");
    assert.isTrue(dragged.startsWith(path.join(stateDir, "t3code-file-drag")));
    assert.strictEqual(yield* fs.readFileString(dragged), "remote file");

    // The next drag replaces the fetched file; a failed or cancelled fetch drags nothing.
    fetch.mockImplementation(async () => new Response("gone", { status: 404 }));
    assert.isFalse(yield* start({ url, name: "report.txt" }));
    assert.isFalse(yield* fs.exists(dragged));
    const fetching = Promise.withResolvers<AbortSignal>();
    fetch.mockImplementation((_url: string, init: { signal: AbortSignal }) => {
      fetching.resolve(init.signal);
      return new Promise(() => {});
    });
    const released = yield* Effect.forkChild(start({ url, name: "report.txt" }));
    const signal = yield* Effect.promise(() => fetching.promise);
    yield* cancelFileDrag.handler(undefined);
    assert.isFalse(yield* Fiber.join(released));
    assert.isTrue(signal.aborted);
    assert.strictEqual(startDrag.mock.calls.length, 3);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
