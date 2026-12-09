import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getSystemTitleBar = makeSyncIpcMethod({
  channel: IpcChannels.GET_SYSTEM_TITLE_BAR_CHANNEL,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.systemTitleBar.get")(function* () {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    return (yield* appSettings.get).systemTitleBar;
  }),
});

export const setSystemTitleBar = makeIpcMethod({
  channel: IpcChannels.SET_SYSTEM_TITLE_BAR_CHANNEL,
  payload: Schema.Boolean,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.systemTitleBar.set")(function* (enabled) {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    const change = yield* appSettings.setSystemTitleBar(enabled);
    if (change.changed) {
      yield* lifecycle.relaunch(`systemTitleBar=${enabled}`);
    }
  }),
});
