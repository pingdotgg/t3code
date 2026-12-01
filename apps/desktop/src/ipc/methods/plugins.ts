import { DesktopPluginTrust, ScopedThreadRef, SetDesktopPluginTrust } from "@t3tools/contracts";
import { dialog } from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { m } from "../../i18n/messages.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import { closePluginThreadWindows } from "../../window/DesktopPluginWindows.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, type DesktopIpcInvokeEvent } from "../DesktopIpc.ts";

const primaryWindow = Effect.fn("desktop.ipc.plugins.primaryWindow")(function* (
  event: DesktopIpcInvokeEvent | undefined,
) {
  const windows = yield* ElectronWindow.ElectronWindow;
  return Option.filter(
    yield* windows.main,
    (window) =>
      window.webContents.id === event?.sender.id &&
      window.webContents.mainFrame === event.senderFrame,
  );
});

export const getDesktopPluginTrust = makeIpcMethod({
  channel: IpcChannels.GET_DESKTOP_PLUGIN_TRUST_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopPluginTrust),
  handler: Effect.fn("desktop.ipc.plugins.getTrust")(function* (_input, event) {
    if (Option.isNone(yield* primaryWindow(event))) return null;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    return (yield* settings.get).pluginTrust;
  }),
});

export const setDesktopPluginTrust = makeIpcMethod({
  channel: IpcChannels.SET_DESKTOP_PLUGIN_TRUST_CHANNEL,
  payload: SetDesktopPluginTrust,
  result: Schema.NullOr(DesktopPluginTrust),
  handler: Effect.fn("desktop.ipc.plugins.setTrust")(function* ({ capability, allowed }, event) {
    const owner = yield* primaryWindow(event);
    if (Option.isNone(owner)) return null;
    const settings = yield* DesktopAppSettings.DesktopAppSettings;
    if (allowed && !(yield* settings.get).pluginTrust[capability]) {
      const approved = yield* Effect.promise(() =>
        dialog.showMessageBox(owner.value, {
          type: "question",
          message:
            capability === "closeToTray"
              ? m(
                  msg(
                    "Allow T3 Code to keep running in the system tray when you close its window?",
                  ),
                )
              : m(msg("Allow threads to open in separate T3 Code windows on this device?")),
          buttons: [m(msg("Cancel")), m(msg("Allow on this device"))],
          cancelId: 0,
          defaultId: 0,
        }),
      );
      if (approved.response !== 1) return (yield* settings.get).pluginTrust;
    }
    const updated = yield* settings.setPluginTrust(capability, allowed);
    if (capability === "threadPopout" && !allowed) closePluginThreadWindows();
    return updated.settings.pluginTrust;
  }),
});

export const openPluginThreadWindow = makeIpcMethod({
  channel: IpcChannels.OPEN_PLUGIN_THREAD_WINDOW_CHANNEL,
  payload: ScopedThreadRef,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.plugins.openThreadWindow")(function* (ref, event) {
    if (Option.isNone(yield* primaryWindow(event))) return false;
    const window = yield* DesktopWindow.DesktopWindow;
    return yield* window.openPluginThreadWindow?.(ref) ?? Effect.succeed(false);
  }),
});
