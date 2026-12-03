import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import { circuitRelayTransport } from "@libp2p/circuit-relay-v2";
import { identify } from "@libp2p/identify";
import { peerIdFromString } from "@libp2p/peer-id";
import { webRTC, webRTCDirect } from "@libp2p/webrtc";
import { webSockets } from "@libp2p/websockets";
import { CODE_P2P, multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import { COVE_TUNNEL_PROTOCOL, framedStream } from "./browserProtocol.ts";
import { createPeerConnector } from "./peerConnector.ts";
import { peerHttpClient } from "./peerHttpClient.ts";

export async function openBrowserTunnel(input: {
  peerId: string;
  direct: readonly string[];
  relays: readonly string[];
  refreshDirect?: (signal: AbortSignal) => Promise<readonly string[]>;
}) {
  const peer = peerIdFromString(input.peerId);
  const browserAddresses = (addresses: readonly string[]) =>
    addresses
      .filter((a) => a.endsWith(`/p2p/${peer}`) && /\/(?:wss|ws|webrtc-direct)(?:\/|$)/u.test(a))
      .slice(0, 16)
      .map((addr) => multiaddr(addr));
  function addresses(hints: { direct: readonly string[]; relays: readonly string[] }) {
    const circuit = hints.relays
      .filter((addr) => /\/(?:ws|wss)(?:\/|$)/u.test(addr))
      .map((addr) => addr.replace(/\/$/u, "") + "/p2p-circuit");
    const direct = [
      ...browserAddresses(hints.direct),
      ...circuit.map((addr) => multiaddr(`${addr}/webrtc/p2p/${peer}`)),
    ];
    const relayed = circuit.map((addr) => multiaddr(`${addr}/p2p/${peer}`));
    const relayNodes = circuit.map((addr) => multiaddr(addr.slice(0, -"/p2p-circuit".length)));
    return { direct, relayed, relayNodes };
  }
  let { direct, relayed, relayNodes } = addresses(input);
  if (direct.length === 0 && relayed.length === 0 && !input.refreshDirect) {
    throw new Error("No browser-accessible tunnel address");
  }
  const node = await createLibp2p({
    transports: [webSockets(), webRTC(), webRTCDirect(), circuitRelayTransport()],
    ...(input.relays.length === 0
      ? {
          connectionGater: {
            denyDialMultiaddr: (address) =>
              ![...direct, ...relayNodes, ...relayed].some(
                (hint) => hint.equals(address) || hint.decapsulateCode(CODE_P2P).equals(address),
              ),
          },
        }
      : {}),
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify() },
  });

  let lastDirectAttempt = 0;
  function tryDirect(signal: AbortSignal) {
    lastDirectAttempt = Date.now();
    return node.dial(direct, {
      force: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
    });
  }

  const connector = createPeerConnector({
    node,
    peer,
    preferDirect: true,
    canUpgrade: () => direct.length > 0 && Date.now() - lastDirectAttempt > 30_000,
    upgradeDirect: tryDirect,
    upgradeIntervalMs: 0,
    dial: async (signal) => {
      if (direct.length > 0) {
        try {
          return await tryDirect(signal);
        } catch (error) {
          if (relayed.length === 0 && !input.refreshDirect) throw error;
        }
      }
      if (relayed.length === 0 && input.refreshDirect) {
        const refreshSignal = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
        const previous = direct;
        const discovered = await input.refreshDirect(refreshSignal);
        if (direct === previous) direct = browserAddresses(discovered);
        if (!direct.length) throw new Error("No browser-accessible address for the paired peer");
        return tryDirect(signal);
      }
      return node.dial(relayed, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
    },
  });

  try {
    await connector.ensureConnection();
  } catch (error) {
    await connector.close();
    throw error;
  }

  return {
    updateAddresses(hints: { direct: readonly string[]; relays: readonly string[] }) {
      ({ direct, relayed, relayNodes } = addresses(hints));
    },
    getActiveTransport: connector.getActiveTransport,
    ...peerHttpClient(async (signal) => {
      const { stream, transport } = await connector.openStream(COVE_TUNNEL_PROTOCOL, signal);
      return {
        ...framedStream(stream),
        transport,
      };
    }),
    close: connector.close,
  };
}
