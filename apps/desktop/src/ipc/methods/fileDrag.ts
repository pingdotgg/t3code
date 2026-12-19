import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { DesktopFileDownload } from "@t3tools/contracts";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { getHostEnvironmentId } from "./localEnvironment.ts";

export const startFileDrag = makeIpcMethod({
  channel: IpcChannels.START_FILE_DRAG_CHANNEL,
  payload: Schema.Struct({ environmentId: Schema.String, path: Schema.String }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.fileDrag.start")(function* (input, event) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin" && environment.platform !== "win32") return false;
    if (!environment.path.isAbsolute(input.path)) return false;
    const hostEnvironmentId = yield* getHostEnvironmentId.handler(undefined);
    if (hostEnvironmentId === null || input.environmentId !== hostEnvironmentId) return false;
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isNone(window) || event?.sender.id !== window.value.webContents.id) return false;
    const fs = yield* FileSystem.FileSystem;
    if (!(yield* fs.exists(input.path))) return false;
    return yield* Effect.promise(async () => {
      try {
        const icon = await Electron.app.getFileIcon(input.path, { size: "normal" });
        window.value.webContents.startDrag({ file: input.path, icon });
        return true;
      } catch {
        return false;
      }
    });
  }),
});

const downloads = new Map<number, Electron.DownloadItem>();
let lastDownloadId = 0;

/**
 * Tells the window how its downloads go. A file dragged out of it downloads after the drop, into a
 * place only Chromium knows, so the window can show progress and resume it but not find the file.
 */
export const reportFileDownloads = (window: Electron.BrowserWindow) => {
  const session = window.webContents.session;
  const onDownload = (_event: Electron.Event, item: Electron.DownloadItem) => {
    const url = item.getURLChain()[0] ?? item.getURL();
    // A Save from the window is a `blob:` download with its own dialog; only links are dragged out.
    if (!/^https?:/.test(url)) return;
    const id = ++lastDownloadId;
    const report = (state: DesktopFileDownload["state"]) => {
      if (window.isDestroyed()) return;
      window.webContents.send(IpcChannels.FILE_DOWNLOAD_CHANNEL, {
        id,
        url,
        state,
        canResume: state === "interrupted" && item.canResume(),
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
      } satisfies DesktopFileDownload);
    };
    downloads.set(id, item);
    item.on("updated", (_updated, state) => report(state));
    item.once("done", (_done, state) => {
      downloads.delete(id);
      report(state);
    });
    report("progressing");
  };
  session.on("will-download", onDownload);
  window.once("closed", () => {
    session.off("will-download", onDownload);
    // An interrupted download never ends by itself, and its Resume button went with the window.
    downloads.clear();
  });
};

export const resumeFileDownload = makeIpcMethod({
  channel: IpcChannels.RESUME_FILE_DOWNLOAD_CHANNEL,
  payload: Schema.Number,
  result: Schema.Void,
  handler: (id) =>
    Effect.sync(() => {
      const item = downloads.get(id);
      if (item?.canResume()) item.resume();
    }),
});
