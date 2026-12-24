import { DesktopMacPermissionStatesSchema } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopLifecycle from "../../app/DesktopLifecycle.ts";
import * as DesktopCuaDriver from "../../cua/DesktopCuaDriver.ts";
import { readMacPermissionStates } from "../../permissions/macPermissionStatus.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

/** Permission onboarding calls this once grants exist, so a driver that started before them is replaced. */
export const restartCuaDriver = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESTART_CUA_DRIVER_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.cua.restart")(function* () {
    yield* (yield* DesktopCuaDriver.DesktopCuaDriver).restart;
  }),
});

export const getMacPermissionStates = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_MAC_PERMISSION_STATES_CHANNEL,
  payload: Schema.Void,
  result: DesktopMacPermissionStatesSchema,
  handler: Effect.fn("desktop.ipc.cua.getMacPermissionStates")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin") {
      return { screenRecording: "denied", accessibility: "denied" } as const;
    }
    return yield* Effect.promise(readMacPermissionStates);
  }),
});

export const relaunchForMacPermissions = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RELAUNCH_FOR_MAC_PERMISSIONS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.cua.relaunchForMacPermissions")(function* () {
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform !== "darwin") return;
    yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("macPermissions");
  }),
});
