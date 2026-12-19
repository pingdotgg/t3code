import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopSystemFonts from "../../app/DesktopSystemFonts.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const listSystemFontFamilies = makeIpcMethod({
  channel: IpcChannels.LIST_SYSTEM_FONT_FAMILIES_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.systemFonts.listFamilies")(function* () {
    return yield* DesktopSystemFonts.listSystemFontFamilies();
  }),
});
