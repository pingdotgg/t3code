import { ClientSettingsPatch, ClientSettingsSchema, type ClientSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import { applyLanguage } from "../../i18n/messages.ts";
import * as DesktopClientSettings from "../../settings/DesktopClientSettings.ts";
import * as DesktopSnapShot from "../../snapShot/DesktopSnapShot.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

const applyCommittedClientSettings = Effect.fn("desktop.ipc.clientSettings.applyCommitted")(
  function* (settings: ClientSettings) {
    const snapShot = yield* DesktopSnapShot.DesktopSnapShot;
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    // Broadcast inside the settings write lock right after disk commit so all windows see writes in order.
    yield* electronWindow.sendAll(IpcChannels.CLIENT_SETTINGS_CHANGED_CHANNEL, settings);
    yield* snapShot.configure(settings);
    yield* applyLanguage(settings.language);
  },
);

export const getClientSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CLIENT_SETTINGS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(ClientSettingsSchema),
  handler: Effect.fn("desktop.ipc.clientSettings.get")(function* () {
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    return Option.getOrNull(yield* clientSettings.get);
  }),
});

export const setClientSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CLIENT_SETTINGS_CHANNEL,
  payload: ClientSettingsSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clientSettings.set")(function* (settings) {
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    yield* clientSettings.set(settings, applyCommittedClientSettings);
  }),
});

export const patchClientSettings = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.PATCH_CLIENT_SETTINGS_CHANNEL,
  payload: Schema.Struct({
    patch: ClientSettingsPatch,
    expected: Schema.optionalKey(ClientSettingsPatch),
  }),
  result: Schema.Struct({
    applied: Schema.Boolean,
    settings: ClientSettingsSchema,
  }),
  handler: Effect.fn("desktop.ipc.clientSettings.patch")(function* ({ patch, expected }) {
    const clientSettings = yield* DesktopClientSettings.DesktopClientSettings;
    return yield* clientSettings.patch(patch, {
      expected,
      onCommitted: applyCommittedClientSettings,
    });
  }),
});
