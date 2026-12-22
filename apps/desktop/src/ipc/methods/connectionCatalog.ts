import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Electron from "electron";

import * as DesktopConnectionCatalogStore from "../../app/DesktopConnectionCatalogStore.ts";
import { remoteEnvironmentsDenial } from "../../app/DesktopManagedPolicy.ts";
import * as IpcChannels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import * as SshOnboardingClaims from "../SshOnboardingClaims.ts";

export const getRemoteEnvironmentsDenial = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_REMOTE_ENVIRONMENTS_DENIAL_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.connectionCatalog.getRemoteEnvironmentsDenial")(function* () {
    return (yield* remoteEnvironmentsDenial)?.message ?? null;
  }),
});

export const getConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.GET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(Schema.String),
  handler: Effect.fn("desktop.ipc.connectionCatalog.get")(function* () {
    if ((yield* remoteEnvironmentsDenial) !== undefined) return null;
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    return Option.getOrNull(yield* store.get);
  }),
});

export const setConnectionCatalog = DesktopIpc.makeIpcMethod({
  channel: IpcChannels.SET_CONNECTION_CATALOG_CHANNEL,
  payload: Schema.Union([
    Schema.String,
    Schema.Struct({ catalog: Schema.String, sshTunnelClaim: Schema.String }),
  ]),
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.connectionCatalog.set")(function* (input, event) {
    const denial = yield* remoteEnvironmentsDenial;
    if (denial !== undefined) {
      const catalog =
        yield* DesktopConnectionCatalogStore.decodeRuntimeConnectionCatalogDocumentJson(
          typeof input === "string" ? input : input.catalog,
        );
      if (catalog.targets.length > 0) return yield* denial;
      // An empty catalog reflects the policy. Keep the user's saved machines intact.
      return true;
    }
    const store = yield* DesktopConnectionCatalogStore.DesktopConnectionCatalogStore;
    if (typeof input === "string") return yield* store.set(input);
    const renderer = event === undefined ? undefined : Electron.webContents.fromId(event.sender.id);
    return renderer === undefined
      ? false
      : yield* SshOnboardingClaims.save(renderer, input.sshTunnelClaim, store.set(input.catalog));
  }),
});
