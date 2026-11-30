import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopAuth from "../../app/DesktopAuth.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const DesktopOpenConnectAuthStateSchema = Schema.Struct({
  relayUrl: Schema.NullOr(Schema.String),
  signedIn: Schema.Boolean,
  accountId: Schema.NullOr(Schema.String),
  email: Schema.NullOr(Schema.String),
  displayName: Schema.NullOr(Schema.String),
  accessToken: Schema.NullOr(Schema.String),
  accessTokenExpiresAt: Schema.NullOr(Schema.Number),
});

const SignInInputSchema = Schema.Struct({
  relayUrl: Schema.String.check(Schema.isMaxLength(2_048)),
  provider: Schema.optional(Schema.String.check(Schema.isMaxLength(64))),
});

export const getOpenConnectAuthState = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPENCONNECT_AUTH_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopOpenConnectAuthStateSchema,
  handler: Effect.fn("desktop.ipc.openConnectAuth.getState")(function* () {
    const auth = yield* DesktopAuth.DesktopAuth;
    return yield* auth.getState;
  }),
});

export const signInOpenConnectAuth = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPENCONNECT_AUTH_SIGN_IN_CHANNEL,
  payload: SignInInputSchema,
  result: DesktopOpenConnectAuthStateSchema,
  handler: Effect.fn("desktop.ipc.openConnectAuth.signIn")(function* (input) {
    const auth = yield* DesktopAuth.DesktopAuth;
    return yield* auth.signIn(input);
  }),
});

export const getOpenConnectAuthToken = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPENCONNECT_AUTH_GET_TOKEN_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.openConnectAuth.getToken")(function* () {
    const auth = yield* DesktopAuth.DesktopAuth;
    return yield* auth.getToken;
  }),
});

export const signOutOpenConnectAuth = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.OPENCONNECT_AUTH_SIGN_OUT_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.openConnectAuth.signOut")(function* () {
    const auth = yield* DesktopAuth.DesktopAuth;
    return yield* auth.signOut;
  }),
});
