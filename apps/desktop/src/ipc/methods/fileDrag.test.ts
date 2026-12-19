import { assert, it } from "@effect/vitest";
import type { DesktopFileDownload } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { vi } from "vite-plus/test";

const { startDrag, getFileIcon } = vi.hoisted(() => ({
  startDrag: vi.fn(),
  getFileIcon: vi.fn(async () => "file-icon"),
}));
vi.mock("electron", () => ({ app: { getFileIcon } }));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { reportFileDownloads, resumeFileDownload, startFileDrag } from "./fileDrag.ts";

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
    const run = (environmentId: string, target: string, platform = "darwin", sender = 1) =>
      startFileDrag.handler({ environmentId, path: target }, { sender: { id: sender } }).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          path,
          stateDir,
          platform,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
        Effect.provideService(ElectronWindow.ElectronWindow, {
          main: Effect.succeedSome({ webContents: { id: 1, startDrag } }),
        } as unknown as ElectronWindow.ElectronWindow["Service"]),
      );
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
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("reports a window's downloads by their first address and resumes them by id", () =>
  Effect.gen(function* () {
    const sessionListeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
    const itemListeners = new Map<string, (...args: ReadonlyArray<unknown>) => void>();
    const send = vi.fn();
    const resume = vi.fn();
    reportFileDownloads({
      isDestroyed: () => false,
      once: vi.fn(),
      webContents: {
        send,
        session: {
          on: (name: string, listener: () => void) => sessionListeners.set(name, listener),
        },
      },
    } as unknown as Electron.BrowserWindow);
    sessionListeners.get("will-download")?.(
      {},
      {
        getURLChain: () => ["https://remote.test/file", "https://remote.test/redirected"],
        getURL: () => "https://remote.test/redirected",
        canResume: () => true,
        getReceivedBytes: () => 5,
        getTotalBytes: () => 9,
        resume,
        on: (name: string, listener: () => void) => itemListeners.set(name, listener),
        once: (name: string, listener: () => void) => itemListeners.set(name, listener),
      },
    );
    itemListeners.get("updated")?.({}, "interrupted");
    const reported = send.mock.calls.at(-1)?.[1] as DesktopFileDownload;
    assert.strictEqual(typeof reported.id, "number");
    assert.deepEqual(reported, {
      id: reported.id,
      url: "https://remote.test/file",
      state: "interrupted",
      canResume: true,
      receivedBytes: 5,
      totalBytes: 9,
    });
    yield* resumeFileDownload.handler(reported.id);
    assert.strictEqual(resume.mock.calls.length, 1);
    itemListeners.get("done")?.({}, "completed");
    yield* resumeFileDownload.handler(reported.id);
    assert.strictEqual(resume.mock.calls.length, 1);
  }),
);
