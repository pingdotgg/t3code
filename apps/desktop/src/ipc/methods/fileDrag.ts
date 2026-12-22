import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";
import { getHostEnvironmentId } from "./localEnvironment.ts";

const transparentIcon = () =>
  Electron.nativeImage.createFromBitmap(Buffer.alloc(32 * 32 * 4), { width: 32, height: 32 });

export const startFileDrag = makeIpcMethod({
  channel: IpcChannels.START_FILE_DRAG_CHANNEL,
  payload: Schema.Struct({ environmentId: Schema.String, paths: Schema.Array(Schema.String) }),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.fileDrag.start")(function* (input, event) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const [file] = input.paths;
    if (file === undefined) return false;
    if (!input.paths.every((path) => environment.path.isAbsolute(path))) return false;
    const hostEnvironmentId = yield* getHostEnvironmentId.handler(undefined);
    if (hostEnvironmentId === null || input.environmentId !== hostEnvironmentId) return false;
    const window = yield* (yield* ElectronWindow.ElectronWindow).main;
    if (Option.isNone(window) || event?.sender.id !== window.value.webContents.id) return false;
    const fs = yield* FileSystem.FileSystem;
    for (const path of input.paths) {
      if (!(yield* fs.exists(path))) return false;
    }
    return yield* Effect.promise(async () => {
      try {
        // Linux has no icon for folders and many file types, and an empty icon starts no drag there.
        const icon = await Electron.app
          .getFileIcon(file, { size: "normal" })
          .catch(() => transparentIcon());
        window.value.webContents.startDrag({ file, files: [...input.paths], icon });
        return true;
      } catch {
        return false;
      }
    });
  }),
});
