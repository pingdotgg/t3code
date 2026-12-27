import { DesktopChildWindowRevealInputSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as DesktopWindow from "../../window/DesktopWindow.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const revealChildWindow = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.REVEAL_CHILD_WINDOW_CHANNEL,
  payload: DesktopChildWindowRevealInputSchema,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.window.revealChildWindow")(function* (input, event) {
    const electronWindow = yield* ElectronWindow.ElectronWindow;
    const main = yield* electronWindow.main;
    if (
      event === undefined ||
      Option.isNone(main) ||
      main.value.isDestroyed() ||
      main.value.webContents.id !== event.sender.id
    ) {
      return false;
    }
    const desktopWindow = yield* DesktopWindow.DesktopWindow;
    return yield* desktopWindow.revealChildWindow(input.frameName);
  }),
});
