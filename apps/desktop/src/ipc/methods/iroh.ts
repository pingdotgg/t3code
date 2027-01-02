import { DesktopIrohResolveResultSchema } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopIrohForwards from "../../iroh/DesktopIrohForwards.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const resolveIroh = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.RESOLVE_IROH_CHANNEL,
  payload: Schema.String,
  result: DesktopIrohResolveResultSchema,
  // The renderer cannot read an `Error` from main except as text, so a failure travels as data.
  handler: Effect.fn("desktop.ipc.iroh.resolve")(function* (irohUrl) {
    const forwards = yield* DesktopIrohForwards.DesktopIrohForwards;
    return yield* forwards.resolve(irohUrl).pipe(
      Effect.catchTags({
        DesktopIrohResolveError: (error) =>
          Effect.succeed({ reason: error.reason, detail: error.message }),
      }),
    );
  }),
});
