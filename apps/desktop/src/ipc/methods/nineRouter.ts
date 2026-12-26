import { NineRouterAction, NineRouterResult } from "@t3tools/contracts/ipc";
import { shell } from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { logsFolder, readNineRouterLogs, runNineRouter } from "../../app/NineRouter.ts";
import * as channels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

class NineRouterIpcError extends Schema.TaggedError<NineRouterIpcError>()("NineRouterIpcError", {
  cause: Schema.Defect(),
}) {}

export const control = makeIpcMethod({
  channel: channels.NINE_ROUTER_CHANNEL,
  payload: NineRouterAction,
  result: NineRouterResult,
  handler: (action) =>
    Effect.tryPromise({
      try: () => runNineRouter(action),
      catch: (cause) => new NineRouterIpcError({ cause }),
    }),
});
export const logs = makeIpcMethod({
  channel: channels.NINE_ROUTER_LOGS_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(Schema.String),
  handler: () =>
    Effect.tryPromise({
      try: readNineRouterLogs,
      catch: (cause) => new NineRouterIpcError({ cause }),
    }),
});
export const folder = makeIpcMethod({
  channel: channels.NINE_ROUTER_FOLDER_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: () =>
    Effect.tryPromise({
      try: async () => {
        const error = await shell.openPath(logsFolder);
        if (error) throw new Error(error);
      },
      catch: (cause) => new NineRouterIpcError({ cause }),
    }),
});
