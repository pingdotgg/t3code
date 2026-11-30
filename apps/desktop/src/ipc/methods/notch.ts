import { DesktopNotchStateSchema } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { makeNotchWindow, type NotchWindow } from "../../notch/NotchWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { NOTCH_ACTION_CHANNEL, SET_NOTCH_STATE_CHANNEL } from "../channels.ts";

export const installNotch = Effect.fn("desktop.ipc.installNotch")(function* () {
  const ipc = yield* DesktopIpc.DesktopIpc;
  const platform = yield* HostProcess.Platform;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const electronWindow = yield* ElectronWindow.ElectronWindow;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  if (platform !== "darwin") return;

  let owner: Electron.WebContents | null = null;
  let notch: NotchWindow | null = null;
  const hide = () => notch?.setState(null);
  // Closed, or reloading after a crash, the owner can no longer keep the notch current.
  const follow = (next: Electron.WebContents | null) => {
    owner?.removeListener("destroyed", hide);
    owner?.removeListener("render-process-gone", hide);
    owner = next;
    owner?.once("destroyed", hide);
    owner?.on("render-process-gone", hide);
  };

  yield* ipc.handle(
    DesktopIpc.makeIpcMethod({
      channel: SET_NOTCH_STATE_CHANNEL,
      payload: Schema.NullOr(DesktopNotchStateSchema),
      result: Schema.Void,
      handler: (state, event) =>
        Effect.sync(() => {
          const sender =
            event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
          if (sender === undefined) return;
          if (owner !== sender) follow(sender);
          if (state === null && notch === null) return;
          notch ??= makeNotchWindow({
            preloadPath: environment.path.join(environment.dirname, "notch-preload.cjs"),
            // Auxiliary, so it is never taken for the main window once that one closes.
            createWindow: (options) => runSync(electronWindow.create(options, { auxiliary: true })),
            onAction: (action) => {
              if (owner !== null && !owner.isDestroyed()) owner.send(NOTCH_ACTION_CHANNEL, action);
            },
          });
          notch.setState(state);
        }),
    }),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      follow(null);
      notch?.destroy();
    }),
  );
});
