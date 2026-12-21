import { type DiscoveredLocalServer, type PeerLinkName, WS_METHODS } from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** The server's links to other machines. */
export interface ConnectionsOptions {
  /** The machines this server is peer-linked to, whose threads its agents can read; none unless set. */
  readonly peerLinks?: ReadonlyArray<PeerLinkName>;
  /** The dev servers the machine found listening; none unless set. */
  readonly localServers?: ReadonlyArray<DiscoveredLocalServer>;
}

/**
 * The page's other live state, held open with nothing to report (server lifecycle, device state,
 * terminals, auth access, previews, scheduled tasks), the local servers found, terminal closes,
 * and the server's peer links.
 */
export const install = (ctx: ServerContext, options: ConnectionsOptions = {}) => {
  subscription(ctx.host, WS_METHODS.subscribeServerLifecycle);
  subscription(ctx.host, WS_METHODS.subscribeDeviceState);
  subscription(ctx.host, WS_METHODS.subscribeTerminalMetadata);
  subscription(ctx.host, WS_METHODS.subscribeAuthAccess);
  subscription(ctx.host, WS_METHODS.subscribePreviewEvents);
  subscription(ctx.host, WS_METHODS.subscribeDiscoveredLocalServers, () => [
    { servers: options.localServers ?? [], scannedAt: "2026-01-01T00:00:00.000Z" },
  ]);
  const terminalCloses = answer(ctx.host, WS_METHODS.terminalClose, () => undefined);
  subscription(ctx.host, WS_METHODS.scheduledTasksSubscribe, () => [{ tasks: [] }]);
  answer(ctx.host, WS_METHODS.previewList, () => ({
    sessions: [],
    serverEpoch: "epoch-1",
    revision: 0,
  }));
  const peerLinkNameReads = answer(ctx.host, WS_METHODS.peerLinksNames, () => ({
    links: options.peerLinks ?? [],
  }));
  return { peerLinkNameReads, terminalCloses };
};

export type FakeConnections = ReturnType<typeof install>;
