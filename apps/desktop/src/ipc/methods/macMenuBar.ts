import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as MacMenuBar from "../../window/MacMenuBar.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getHideDockIcon = makeSyncIpcMethod({
  channel: IpcChannels.GET_HIDE_DOCK_ICON_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.macMenuBar.getHideDockIcon")(function* () {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    return (yield* appSettings.get).hideDockIcon;
  }),
});

export const setHideDockIcon = makeIpcMethod({
  channel: IpcChannels.SET_HIDE_DOCK_ICON_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.macMenuBar.setHideDockIcon")(function* (enabled) {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const menuBar = yield* MacMenuBar.MacMenuBar;
    const previous = (yield* appSettings.get).hideDockIcon;
    const active = yield* menuBar.apply(enabled);
    // Persist the effective state so a failed tray creation does not leave hideDockIcon stuck true.
    const nextValue = enabled ? active : false;
    yield* appSettings
      .setHideDockIcon(nextValue)
      .pipe(Effect.tapError(() => menuBar.apply(previous).pipe(Effect.ignore)));
  }),
});
