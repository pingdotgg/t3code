import { DpopPrivateJwk } from "@t3tools/shared/dpopCommon";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopDpopKeyStore from "../../app/DesktopDpopKeyStore.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const loadOrCreateDpopKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.LOAD_OR_CREATE_DPOP_KEY_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DpopPrivateJwk),
  handler: Effect.fn("desktop.ipc.dpopKey.loadOrCreate")(function* () {
    const store = yield* DesktopDpopKeyStore.DesktopDpopKeyStore;
    return Option.getOrNull(yield* store.loadOrCreate);
  }),
});
