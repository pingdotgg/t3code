import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts";

export const ServedWsRpcGroup = WsRpcGroup.omit(
  WS_METHODS.serverGetNpmRelease,
  WS_METHODS.serverUpdateServer,
  WS_METHODS.serverUpdateServerWithProgress,
  WS_METHODS.serverCommitDesktopUpdate,
);
