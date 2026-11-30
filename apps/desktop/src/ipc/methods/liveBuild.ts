import { DesktopLiveBuildResultSchema, DesktopLiveBuildStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLiveBuildUpgrade from "../../liveBuild/DesktopLiveBuildUpgrade.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getLiveBuildState = makeIpcMethod({
  channel: IpcChannels.LIVE_BUILD_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopLiveBuildStateSchema,
  handler: Effect.fn("desktop.ipc.liveBuild.getState")(function* () {
    return yield* (yield* DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade).getState;
  }),
});

export const upgradeLiveBuild = makeIpcMethod({
  channel: IpcChannels.LIVE_BUILD_UPGRADE_CHANNEL,
  payload: Schema.Void,
  result: DesktopLiveBuildResultSchema,
  handler: Effect.fn("desktop.ipc.liveBuild.upgrade")(function* () {
    return yield* (yield* DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade).upgrade;
  }),
});

export const restartLiveBuild = makeIpcMethod({
  channel: IpcChannels.LIVE_BUILD_RESTART_CHANNEL,
  payload: Schema.Void,
  result: DesktopLiveBuildResultSchema,
  handler: Effect.fn("desktop.ipc.liveBuild.restart")(function* () {
    return yield* (yield* DesktopLiveBuildUpgrade.DesktopLiveBuildUpgrade).restart;
  }),
});
