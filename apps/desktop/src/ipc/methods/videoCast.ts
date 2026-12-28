import { DesktopVideoCastCommand } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { VideoCastController } from "../../cast/VideoCast.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

export const installVideoCast = Effect.fn("desktop.ipc.installVideoCast")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const windows = yield* ElectronWindow.ElectronWindow;
  const controller = new VideoCastController();
  let owner: Electron.WebContents | undefined;
  const onNavigation = (
    event: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
  ) => {
    if (event.isMainFrame && !event.isSameDocument) release();
  };
  const release = () => {
    controller.close();
    owner?.off("destroyed", release);
    owner?.off("render-process-gone", release);
    owner?.off("did-start-navigation", onNavigation);
    owner = undefined;
  };
  yield* Effect.addFinalizer(() => Effect.sync(release));
  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: IpcChannels.VIDEO_CAST_COMMAND,
      payload: DesktopVideoCastCommand,
      result: Schema.Boolean,
      handler: ({ session, command }) =>
        Effect.map(windows.main, (main) => {
          if (Option.isNone(main) || main.value.isDestroyed()) return false;
          const contents = main.value.webContents;
          if (command.type === "search" && owner !== contents) {
            release();
            owner = contents;
            contents.once("destroyed", release);
            contents.once("render-process-gone", release);
            contents.on("did-start-navigation", onNavigation);
          }
          if (owner !== contents) return false;
          return controller.handle(session, command, (event) => {
            if (!contents.isDestroyed())
              contents.send(IpcChannels.VIDEO_CAST_EVENT, session, event);
          });
        }),
    }),
  );
});
