import { WS_METHODS, WsRpcGroup } from "@l3tools/contracts";

// Not served: L3 has no npm releases, and desktop-app updates are not driven over the control fd.
export const ServedWsRpcGroup = WsRpcGroup.omit(
  WS_METHODS.serverGetNpmRelease,
  WS_METHODS.serverCommitDesktopUpdate,
);
