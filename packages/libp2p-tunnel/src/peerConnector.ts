import { raceSignal } from "race-signal";
import type { Connection, Libp2p, PeerId } from "@libp2p/interface";

export type ActivePeerTransport = "direct" | "relay" | "disconnected";

export function createPeerConnector(options: {
  readonly node: Libp2p;
  readonly peer: PeerId;
  readonly preferDirect: boolean;
  readonly dial: (signal: AbortSignal) => Promise<Connection>;
  readonly canUpgrade?: () => boolean;
  readonly upgradeDirect?: (signal: AbortSignal) => Promise<Connection>;
  readonly upgradeIntervalMs?: number;
}) {
  const lifetime = new AbortController();
  const upgradeIntervalMs = options.upgradeIntervalMs ?? 30_000;
  let dialing: Promise<Connection> | undefined;
  let upgrading: Promise<unknown> | undefined;
  let lastUpgradeAttempt = 0;

  const selectPreferredConnection = (): Connection | undefined => {
    const open = options.node.getConnections(options.peer).filter((conn) => conn.status === "open");
    if (open.length === 0) return undefined;
    if (options.preferDirect) {
      const direct = open.find((conn) => conn.direct && conn.limits === undefined);
      if (direct) return direct;
    }
    return open[0];
  };

  const getActiveTransport = (): ActivePeerTransport => {
    const selected = selectPreferredConnection();
    if (!selected) return "disconnected";
    return selected.direct ? "direct" : "relay";
  };

  const ensureConnection = (): Promise<Connection> => {
    const existing = selectPreferredConnection();
    if (existing) {
      if (
        !existing.direct &&
        options.preferDirect &&
        options.upgradeDirect &&
        (options.canUpgrade?.() ?? true) &&
        !upgrading &&
        Date.now() - lastUpgradeAttempt > upgradeIntervalMs
      ) {
        lastUpgradeAttempt = Date.now();
        upgrading = options
          .upgradeDirect(lifetime.signal)
          .catch(() => {})
          .finally(() => {
            upgrading = undefined;
          });
      }
      return Promise.resolve(existing);
    }

    dialing ??= options.dial(lifetime.signal).finally(() => {
      dialing = undefined;
    });
    return dialing;
  };

  const openStream = async (protocol: string | string[], signal?: AbortSignal) => {
    signal?.throwIfAborted();
    const conn = await raceSignal(ensureConnection(), signal);
    if (!conn.remotePeer.equals(options.peer)) {
      throw new Error("Unexpected environment peer");
    }
    const stream = await conn.newStream(protocol, {
      runOnLimitedConnection: true,
      signal: signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal,
    });
    return {
      stream,
      transport: (conn.direct ? "direct" : "relay") as "direct" | "relay",
    };
  };

  const close = async () => {
    lifetime.abort();
    await options.node.stop();
  };

  return {
    signal: lifetime.signal,
    ensureConnection,
    getActiveTransport,
    openStream,
    close,
  };
}
