import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as GatewayProfiles from "../../environmentSignIn/GatewayProfiles.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";

export const beginGatewayProfile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GATEWAY_PROFILE_BEGIN_CHANNEL,
  payload: Schema.String,
  result: Schema.String,
  handler: Effect.fn("desktop.ipc.gatewayProfiles.begin")(function* (origin) {
    return yield* (yield* GatewayProfiles.GatewayProfiles).begin(origin);
  }),
});

export const presentGatewayProfile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GATEWAY_PROFILE_PRESENT_CHANNEL,
  payload: Schema.Struct({ profileId: Schema.String, returnUrl: Schema.String }),
  result: Schema.Literals(["returned", "cancelled"]),
  handler: Effect.fn("desktop.ipc.gatewayProfiles.present")(function* ({ profileId, returnUrl }) {
    return yield* (yield* GatewayProfiles.GatewayProfiles).present(profileId, returnUrl);
  }),
});

export const discardGatewayProfile = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GATEWAY_PROFILE_DISCARD_CHANNEL,
  payload: Schema.String,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.gatewayProfiles.discard")(function* (profileId) {
    yield* (yield* GatewayProfiles.GatewayProfiles).discard(profileId);
  }),
});

export const listGatewayProfiles = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GATEWAY_PROFILE_LIST_CHANNEL,
  payload: Schema.Void,
  result: Schema.Array(Schema.String),
  handler: Effect.fn("desktop.ipc.gatewayProfiles.list")(function* () {
    return yield* (yield* GatewayProfiles.GatewayProfiles).list;
  }),
});
