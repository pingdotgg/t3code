import { assert, it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

const { startDrag, getFileIcon } = vi.hoisted(() => ({
  startDrag: vi.fn(),
  getFileIcon: vi.fn(async () => "file-icon"),
}));
vi.mock("electron", () => ({
  app: { getFileIcon },
  nativeImage: { createFromBitmap: () => "transparent-icon" },
}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { startFileDrag } from "./fileDrag.ts";

it.effect("only drags existing absolute paths from the host environment and app window", () =>
  Effect.gen(function* () {
    startDrag.mockClear();
    getFileIcon.mockClear();
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const stateDir = yield* fs.makeTempDirectoryScoped();
    const filePath = path.join(stateDir, "file with spaces.txt");
    yield* fs.writeFileString(filePath, "file");
    const secondPath = path.join(stateDir, "second.txt");
    yield* fs.writeFileString(secondPath, "second");
    yield* fs.writeFileString(path.join(stateDir, "environment-id"), "host\n");
    const run = (environmentId: string, target: string | string[], sender = 1) =>
      startFileDrag
        .handler({ environmentId, paths: [target].flat() }, { sender: { id: sender } })
        .pipe(
          Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
            path,
            stateDir,
            homeDirectory: stateDir,
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
          Effect.provideService(ElectronWindow.ElectronWindow, {
            main: Effect.succeedSome({ webContents: { id: 1, startDrag } }),
          } as unknown as ElectronWindow.ElectronWindow["Service"]),
        );
    assert.isFalse(yield* run("remote", filePath));
    assert.isFalse(yield* run("host", "relative.txt"));
    assert.isFalse(yield* run("host", `${filePath}:12`));
    assert.isFalse(yield* run("host", []));
    assert.isFalse(yield* run("host", [filePath, `${secondPath}.missing`]));
    assert.isFalse(yield* run("host", [filePath, "relative.txt"]));
    assert.isFalse(yield* run("host", filePath, 2));
    assert.strictEqual(startDrag.mock.calls.length, 0);
    assert.isTrue(yield* run("host", filePath));
    getFileIcon.mockRejectedValueOnce(new Error("Failed to get file icon."));
    assert.isTrue(yield* run("host", [filePath, secondPath]));
    assert.isTrue(yield* run("host", "~/second.txt"));
    assert.isFalse(yield* run("host", "~/missing.txt"));
    assert.deepEqual(startDrag.mock.calls, [
      [{ file: filePath, files: [filePath], icon: "file-icon" }],
      [{ file: filePath, files: [filePath, secondPath], icon: "transparent-icon" }],
      [{ file: secondPath, files: [secondPath], icon: "file-icon" }],
    ]);
    yield* fs.remove(path.join(stateDir, "environment-id"));
    assert.isFalse(yield* run("host", filePath));
    assert.strictEqual(startDrag.mock.calls.length, 3);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
