import {
  DesktopProfileCreateInputSchema,
  DesktopProfileIdSchema,
  DesktopProfileOpenInputSchema,
  DesktopProfileSchema,
  DesktopProfilesStateSchema,
  DesktopProfileUpdateInputSchema,
} from "@t3tools/contracts";
import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopProfiles from "../../app/DesktopProfiles.ts";
import * as ElectronApp from "../../electron/ElectronApp.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getProfilesState = makeIpcMethod({
  channel: IpcChannels.PROFILES_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopProfilesStateSchema,
  handler: Effect.fn("desktop.ipc.profiles.getState")(function* () {
    return yield* (yield* DesktopProfiles.DesktopProfiles).state;
  }),
});

export const createProfile = makeIpcMethod({
  channel: IpcChannels.PROFILES_CREATE_CHANNEL,
  payload: DesktopProfileCreateInputSchema,
  result: DesktopProfileSchema,
  handler: Effect.fn("desktop.ipc.profiles.create")(function* (input, event) {
    // Copying this profile's appearance reads its Local Storage files; flush Chromium's lazy writes.
    if (event && input.copy.includes("appearance")) {
      Electron.webContents.fromId(event.sender.id)?.session.flushStorageData();
    }
    return yield* (yield* DesktopProfiles.DesktopProfiles).create(input);
  }),
});

export const updateProfile = makeIpcMethod({
  channel: IpcChannels.PROFILES_UPDATE_CHANNEL,
  payload: DesktopProfileUpdateInputSchema,
  result: DesktopProfilesStateSchema,
  handler: Effect.fn("desktop.ipc.profiles.update")(function* (input) {
    return yield* (yield* DesktopProfiles.DesktopProfiles).update(input);
  }),
});

export const removeProfile = makeIpcMethod({
  channel: IpcChannels.PROFILES_REMOVE_CHANNEL,
  payload: DesktopProfileIdSchema,
  result: DesktopProfilesStateSchema,
  handler: Effect.fn("desktop.ipc.profiles.remove")(function* (id) {
    return yield* (yield* DesktopProfiles.DesktopProfiles).remove(id);
  }),
});

export const setMobileProfile = makeIpcMethod({
  channel: IpcChannels.PROFILES_SET_MOBILE_CHANNEL,
  payload: DesktopProfileIdSchema,
  result: DesktopProfilesStateSchema,
  handler: Effect.fn("desktop.ipc.profiles.setMobile")(function* (id) {
    return yield* (yield* DesktopProfiles.DesktopProfiles).setMobile(id);
  }),
});

export const openProfile = makeIpcMethod({
  channel: IpcChannels.PROFILES_OPEN_CHANNEL,
  payload: DesktopProfileOpenInputSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.profiles.open")(function* (input) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    const profiles = yield* DesktopProfiles.DesktopProfiles;
    const currentId = Option.getOrElse(environment.profileId, () => "default");
    if (input.id === currentId) return;
    const mainWindow = yield* (yield* ElectronWindow.ElectronWindow).currentMainOrFirst;
    // Switching keeps the window where it is; a new window opens wherever its profile last was.
    const windowBounds =
      input.target === "switch"
        ? Option.map(mainWindow, (window) => window.getNormalBounds())
        : Option.none();
    yield* profiles.launch(input.id, { windowBounds });
    if (input.target === "switch") {
      yield* (yield* ElectronApp.ElectronApp).quit;
    }
  }),
});
