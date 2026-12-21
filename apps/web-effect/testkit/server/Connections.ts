import {
  EnvironmentId,
  type PeerLinkName,
  type PeerLinkSummary,
  WS_METHODS,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { answer, subscription } from "@t3tools/client-runtime/testkit/Wire";

import type { ServerContext } from "./Context.ts";

const LINKED_AT = DateTime.makeUnsafe("2026-11-27T00:00:00.000Z");
const EXPIRES_AT = DateTime.makeUnsafe("2027-11-27T00:00:00.000Z");

/** The server's links to other machines. */
export interface ConnectionsOptions {
  /** The machines this server is peer-linked to, whose threads its agents can read; none unless set. */
  readonly peerLinks?: ReadonlyArray<PeerLinkName>;
}

/**
 * The page's other live state, held open with nothing to report (server lifecycle, device state,
 * terminals, scheduled tasks), terminal closes, and the server's peer links.
 */
export const install = (ctx: ServerContext, options: ConnectionsOptions = {}) => {
  subscription(ctx.host, WS_METHODS.subscribeServerLifecycle);
  subscription(ctx.host, WS_METHODS.subscribeDeviceState);
  subscription(ctx.host, WS_METHODS.subscribeTerminalMetadata);
  const terminalCloses = answer(ctx.host, WS_METHODS.terminalClose, () => undefined);
  subscription(ctx.host, WS_METHODS.scheduledTasksSubscribe, () => [{ tasks: [] }]);
  const peerLinkNameReads = answer(ctx.host, WS_METHODS.peerLinksNames, () => ({
    links: options.peerLinks ?? [],
  }));
  // Links this server makes to others, which answer at once: none until a story links one.
  let linked: ReadonlyArray<PeerLinkSummary> = [];
  answer(ctx.host, WS_METHODS.peerLinksList, () => ({ links: linked }));
  const links = answer(ctx.host, WS_METHODS.peerLinksLink, (input) => {
    const link = {
      environmentId: input.expectedEnvironmentId ?? EnvironmentId.make(new URL(input.url).host),
      label: input.expectedLabel ?? new URL(input.url).host,
      urls: [input.url, ...(input.alternateUrls ?? [])],
      access: input.access,
      linkedAt: LINKED_AT,
      expiresAt: EXPIRES_AT,
      lastReachedAt: LINKED_AT,
      lastError: null,
    };
    linked = [...linked, { ...link, status: "reachable" }];
    return link;
  });
  answer(ctx.host, WS_METHODS.peerLinksUnlink, ({ environmentId }) => {
    const removed = linked.some((link) => link.environmentId === environmentId);
    linked = linked.filter((link) => link.environmentId !== environmentId);
    return { removed };
  });
  return { peerLinkNameReads, terminalCloses, links };
};

export type FakeConnections = ReturnType<typeof install>;
