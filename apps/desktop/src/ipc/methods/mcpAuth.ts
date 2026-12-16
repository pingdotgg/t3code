import { McpAuthCallbackResultSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { cancelMcpAuthCallback, receiveMcpAuthCallback } from "../../app/McpAuthCallback.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as IpcChannels from "../channels.ts";

const Request = Schema.String.check(Schema.isMaxLength(16_384));

export const receiveMcpAuthCallbackIpc = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RECEIVE_MCP_AUTH_CALLBACK_CHANNEL,
  payload: Request,
  result: McpAuthCallbackResultSchema,
  handler: Effect.fn("desktop.ipc.mcpAuth.receive")(function* (authorizationUrl) {
    const windows = yield* ElectronWindow.ElectronWindow;
    const result = yield* Effect.promise((signal) =>
      receiveMcpAuthCallback(authorizationUrl, signal),
    );
    if (result.status === "received") {
      const window = yield* windows.currentMainOrFirst;
      if (Option.isSome(window)) yield* windows.reveal(window.value);
    }
    return result;
  }),
});

export const cancelMcpAuthCallbackIpc = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CANCEL_MCP_AUTH_CALLBACK_CHANNEL,
  payload: Request,
  result: Schema.Void,
  handler: (authorizationUrl) =>
    Effect.sync(() => {
      cancelMcpAuthCallback(authorizationUrl);
    }),
});
