import { SshLinkRoutesState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { makeIpcMethod, type DesktopIpc } from "../ipc/DesktopIpc.ts";
import {
  SSH_LINK_ROUTES_GET_STATE_CHANNEL,
  SSH_LINK_ROUTES_SET_ENABLED_CHANNEL,
  SSH_LINK_ROUTES_STATE_CHANNEL,
} from "./preloadBridge.ts";
import * as SshLinkRoutes from "./SshLinkRoutes.ts";

export {
  SSH_LINK_ROUTES_GET_STATE_CHANNEL,
  SSH_LINK_ROUTES_SET_ENABLED_CHANNEL,
  SSH_LINK_ROUTES_STATE_CHANNEL,
};

export const getSshLinkRoutesState = makeIpcMethod({
  channel: SSH_LINK_ROUTES_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: SshLinkRoutesState,
  handler: Effect.fn("desktop.ipc.sshLinkRoutes.getState")(function* () {
    const routes = yield* SshLinkRoutes.SshLinkRoutes;
    return yield* routes.state;
  }),
});

export const setSshLinkRoutesEnabled = makeIpcMethod({
  channel: SSH_LINK_ROUTES_SET_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: SshLinkRoutesState,
  handler: Effect.fn("desktop.ipc.sshLinkRoutes.setEnabled")(function* (enabled) {
    const routes = yield* SshLinkRoutes.SshLinkRoutes;
    return yield* routes.setEnabled(enabled);
  }),
});

export const installSshLinkRouteIpc = Effect.fn("desktop.ipc.sshLinkRoutes.install")(function* (
  ipc: DesktopIpc["Service"],
) {
  yield* ipc.handle(getSshLinkRoutesState);
  yield* ipc.handle(setSshLinkRoutesEnabled);
});
