import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopCabriCodeAuth from "../../app/DesktopCabriCodeAuth.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const getSession = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_AUTH_GET_SESSION_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopCabriCodeAuth.DesktopCloudSession),
  handler: Effect.fn("desktop.ipc.cloudAuth.getSession")(function* () {
    return yield* (yield* DesktopCabriCodeAuth.DesktopCabriCodeAuth).getSession;
  }),
});

export const getJwt = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_AUTH_GET_JWT_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.cloudAuth.getJwt")(function* () {
    return yield* (yield* DesktopCabriCodeAuth.DesktopCabriCodeAuth).getJwt;
  }),
});

export const signIn = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_AUTH_SIGN_IN_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.cloudAuth.signIn")(function* () {
    yield* (yield* DesktopCabriCodeAuth.DesktopCabriCodeAuth).signIn;
  }),
});

export const signOut = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.CLOUD_AUTH_SIGN_OUT_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.cloudAuth.signOut")(function* () {
    yield* (yield* DesktopCabriCodeAuth.DesktopCabriCodeAuth).signOut;
  }),
});
