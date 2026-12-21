import { type PeerLinkName, type PeerLinkSummary, WS_METHODS } from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** The server's links to other machines. */
export interface ConnectionsOptions {
  /** The machines this server is peer-linked to, whose threads its agents can read; none unless set. */
  readonly peerLinks?: ReadonlyArray<PeerLinkName>;
  /** The links settings lists, with their access and state; none unless set. */
  readonly peerLinkSummaries?: ReadonlyArray<PeerLinkSummary>;
}

/**
 * The page's other live state, held open with nothing to report (server lifecycle, device state,
 * terminals, auth access, previews), and the server's peer links.
 */
export const install = (ctx: ServerContext, options: ConnectionsOptions = {}) => {
  subscription(ctx.host, WS_METHODS.subscribeServerLifecycle);
  subscription(ctx.host, WS_METHODS.subscribeDeviceState);
  subscription(ctx.host, WS_METHODS.subscribeTerminalMetadata);
  subscription(ctx.host, WS_METHODS.subscribeAuthAccess);
  subscription(ctx.host, WS_METHODS.subscribePreviewEvents);
  answer(ctx.host, WS_METHODS.previewList, () => ({
    sessions: [],
    serverEpoch: "epoch-1",
    revision: 0,
  }));
  const peerLinkNameReads = answer(ctx.host, WS_METHODS.peerLinksNames, () => ({
    links: options.peerLinks ?? [],
  }));
  const peerLinkReads = answer(ctx.host, WS_METHODS.peerLinksList, () => ({
    links: options.peerLinkSummaries ?? [],
  }));
  return { peerLinkNameReads, peerLinkReads };
};

export type FakeConnections = ReturnType<typeof install>;
