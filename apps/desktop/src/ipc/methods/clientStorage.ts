import {
  DesktopClientStorageModeSchema,
  DesktopClientStorageSettingsSchema,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopClientStorage from "../../settings/DesktopClientStorage.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getClientStorage = makeSyncIpcMethod({
  channel: IpcChannels.GET_CLIENT_STORAGE_CHANNEL,
  result: DesktopClientStorageSettingsSchema,
  handler: Effect.fn("desktop.ipc.clientStorage.get")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    return {
      mode: environment.privateClient ? ("memory" as const) : ("persistent" as const),
      managed: environment.clientStorageManaged === true,
    };
  }),
});

export const setClientStorage = makeIpcMethod({
  channel: IpcChannels.SET_CLIENT_STORAGE_CHANNEL,
  payload: DesktopClientStorageModeSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.clientStorage.set")(function* (mode) {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.clientStorageManaged) {
      return yield* new DesktopClientStorage.DesktopClientStorageConfigurationError({
        message: "Client storage is managed by this app's configuration.",
      });
    }
    if ((environment.privateClient ? "memory" : "persistent") === mode) return;
    const file = environment.clientStoragePreferencePath;
    if (file === undefined)
      return yield* new DesktopClientStorage.DesktopClientStorageConfigurationError({
        message: "Client storage configuration is unavailable.",
      });
    yield* DesktopClientStorage.writePreference(file, mode);
    const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
    yield* lifecycle.relaunch(`clientStorage=${mode}`);
  }),
});
