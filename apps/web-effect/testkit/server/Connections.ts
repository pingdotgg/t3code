import { type PeerLinkName, WS_METHODS } from "@t3tools/contracts";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

/** The server's links to other machines. */
export interface ConnectionsOptions {
  /** The machines this server is peer-linked to, whose threads its agents can read; none unless set. */
  readonly peerLinks?: ReadonlyArray<PeerLinkName>;
}

/**
 * The page's other live state, held open with nothing to report (server lifecycle, device state,
 * terminals, auth access, scheduled tasks), terminal closes, and the server's peer links.
 */
export const install = (ctx: ServerContext, options: ConnectionsOptions = {}) => {
  subscription(ctx.host, WS_METHODS.subscribeServerLifecycle);
  subscription(ctx.host, WS_METHODS.subscribeDeviceState);
  subscription(ctx.host, WS_METHODS.subscribeTerminalMetadata);
  subscription(ctx.host, WS_METHODS.subscribeAuthAccess);
  const terminalCloses = answer(ctx.host, WS_METHODS.terminalClose, () => undefined);
  subscription(ctx.host, WS_METHODS.scheduledTasksSubscribe, () => [{ tasks: [] }]);
  const peerLinkNameReads = answer(ctx.host, WS_METHODS.peerLinksNames, () => ({
    links: options.peerLinks ?? [],
  }));
  return { peerLinkNameReads, terminalCloses };
};

export type FakeConnections = ReturnType<typeof install>;
