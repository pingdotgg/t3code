import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopCustomFrontend from "../../app/DesktopCustomFrontend.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod, makeSyncIpcMethod } from "../DesktopIpc.ts";

export const getCustomFrontend = makeSyncIpcMethod({
  channel: IpcChannels.GET_CUSTOM_FRONTEND_CHANNEL,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.customFrontend.get")(function* () {
    const source = (yield* DesktopCustomFrontend.DesktopCustomFrontend).current();
    if (source === null) return null;
    return source._tag === "Directory" ? source.path : source.origin.origin;
  }),
});

// The renderer may only switch back: choosing what it loads stays with the menu and launch flags.
export const useBundledFrontend = makeIpcMethod({
  channel: IpcChannels.USE_BUNDLED_FRONTEND_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.customFrontend.clear")(function* () {
    yield* (yield* DesktopCustomFrontend.DesktopCustomFrontend).set(null).pipe(Effect.orDie);
  }),
});
