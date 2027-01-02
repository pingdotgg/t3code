import {
  DesktopE2eeTunnelOpenInputSchema,
  DesktopE2eeTunnelOpenResultSchema,
} from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";

import * as DesktopE2eeTunnel from "../../e2ee/DesktopE2eeTunnel.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const openE2eeTunnel = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPEN_E2EE_TUNNEL_CHANNEL,
  payload: DesktopE2eeTunnelOpenInputSchema,
  result: DesktopE2eeTunnelOpenResultSchema,
  handler: Effect.fn("desktop.ipc.e2eeTunnel.open")(function* (input) {
    const tunnel = yield* DesktopE2eeTunnel.DesktopE2eeTunnel;
    return yield* tunnel.open(input);
  }),
});
