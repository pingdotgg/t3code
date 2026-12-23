import { DpopPublicJwk } from "@t3tools/shared/dpopCommon";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopDpopKeyStore from "../../app/DesktopDpopKeyStore.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getDpopPublicKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_DPOP_PUBLIC_KEY_CHANNEL,
  payload: Schema.Struct({ create: Schema.Boolean }),
  result: Schema.NullOr(DpopPublicJwk),
  handler: Effect.fn("desktop.ipc.dpopKey.getPublicKey")(function* ({ create }) {
    const store = yield* DesktopDpopKeyStore.DesktopDpopKeyStore;
    return Option.getOrNull(yield* store.publicJwk(create));
  }),
});

export const signWithDpopKey = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SIGN_WITH_DPOP_KEY_CHANNEL,
  payload: Schema.Uint8Array,
  result: Schema.Uint8Array,
  handler: Effect.fn("desktop.ipc.dpopKey.sign")(function* (input) {
    const store = yield* DesktopDpopKeyStore.DesktopDpopKeyStore;
    return yield* store.sign(input);
  }),
});
