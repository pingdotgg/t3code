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

/** Null switches back to the bundled frontend. Returns why a value was refused, or null. */
export const setCustomFrontend = makeIpcMethod({
  channel: IpcChannels.SET_CUSTOM_FRONTEND_CHANNEL,
  payload: Schema.NullOr(Schema.String),
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.customFrontend.set")(function* (value) {
    return yield* (yield* DesktopCustomFrontend.DesktopCustomFrontend).set(value).pipe(
      Effect.as(null),
      Effect.catchTags({
        DesktopCustomFrontendInvalidError: (error) => Effect.succeed(error.reason),
      }),
      Effect.orDie,
    );
  }),
});
