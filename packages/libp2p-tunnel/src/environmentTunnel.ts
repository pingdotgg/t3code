import { noise } from "@chainsafe/libp2p-noise";
import { yamux } from "@chainsafe/libp2p-yamux";
import {
  circuitRelayTransport,
  type CircuitRelayTransportComponents,
} from "@libp2p/circuit-relay-v2";
import { dcutr } from "@libp2p/dcutr";
import { identify, identifyPush } from "@libp2p/identify";
import type { Connection, Libp2p, Listener, PrivateKey } from "@libp2p/interface";
import { tcp } from "@libp2p/tcp";
import { isPrivate } from "@libp2p/utils";
import { webRTC, webRTCDirect } from "@libp2p/webrtc";
import { webSockets } from "@libp2p/websockets";
import { multiaddr, type Multiaddr } from "@multiformats/multiaddr";
import { createLibp2p } from "libp2p";
import multicastDns from "multicast-dns";

import { serveBrowserStream } from "./browserBridge.ts";
import { COVE_TUNNEL_PROTOCOL } from "./browserProtocol.ts";
import { environmentHttpIngress, type EnvironmentHttpTarget } from "./environmentHttp.ts";
import {
  COVE_TUNNEL_REGISTER_PROTOCOL,
  isAllowedLoopbackHost,
  loadOrCreateLibp2pPrivateKey,
  readBoundedJsonLine,
  writeJsonLine,
} from "./protocols.ts";

export type EnvironmentTunnelState = "connecting" | "connected" | "reconnecting" | "stopped";

export interface EnvironmentTunnelStatusEvent {
  readonly state: EnvironmentTunnelState;
  readonly readyConnections?: number;
  readonly peerId: string;
  readonly circuitMultiaddrs: readonly string[];
  readonly error?: string;
}

export interface EnvironmentRelayOptions {
  readonly relayMultiaddrs: readonly string[];
  readonly endpointId: string;
  readonly endpointKey: string;
  readonly connectorToken: string;
  readonly enableP2p?: boolean;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
  readonly onStatusChange?: (status: EnvironmentTunnelStatusEvent) => void;
}

export type EnvironmentLibp2pHostOptions = EnvironmentHttpTarget & {
  readonly keyPath?: string;
  readonly privateKey?: PrivateKey;
  readonly lan?: { readonly bindHost: string };
};

export type EnvironmentLibp2pTunnelOptions = EnvironmentLibp2pHostOptions & EnvironmentRelayOptions;

export interface EnvironmentLibp2pTunnel {
  readonly peerId: string;
  getCircuitMultiaddrs: () => string[];
  isConnected: () => boolean;
  waitForRelayReservation: (timeoutMs?: number) => Promise<string[]>;
  stop: () => Promise<void>;
}

export interface EnvironmentLibp2pHost {
  readonly getLanPeer: () => { readonly peerId: string; readonly direct: string[] } | undefined;
  readonly connectRelay: (options: EnvironmentRelayOptions) => Promise<EnvironmentLibp2pTunnel>;
  readonly stop: () => Promise<void>;
}

interface RegisterResponsePayload {
  readonly confirmReservation?: boolean;
  readonly ok?: unknown;
  readonly error?: unknown;
}

export class TunnelRegistrationUnauthorizedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TunnelRegistrationUnauthorizedError";
  }
}

interface RelayReservationService {
  listen: (peer: string, address: Multiaddr) => Promise<void>;
  closeAll: () => Promise<void>;
}

type HostLibp2p = Libp2p<{
  identify: unknown;
  identifyPush: unknown;
  relayReservation: RelayReservationService;
  dcutr?: unknown;
}>;

async function handleEnvironmentStreams(node: Libp2p, target: EnvironmentHttpTarget) {
  const ingress = environmentHttpIngress(target);
  const limits = { runOnLimitedConnection: true, maxInboundStreams: 256, maxOutboundStreams: 256 };
  await node.handle(
    COVE_TUNNEL_PROTOCOL,
    (stream, connection) =>
      serveBrowserStream(
        stream,
        () => ingress.connect(connection),
        () => (connection.direct ? "direct" : "relay"),
      ),
    limits,
  );
}

function isDirectAdvertisedMultiaddr(address: string): boolean {
  return (
    !address.includes("/p2p-circuit") &&
    !address.endsWith("/webrtc") &&
    !address.includes("/webrtc/p2p/")
  );
}

export async function createEnvironmentLibp2pHost(
  options: EnvironmentLibp2pHostOptions,
): Promise<EnvironmentLibp2pHost> {
  if ("localHost" in options && !isAllowedLoopbackHost(options.localHost)) {
    throw new Error(
      `Refusing to forward libp2p tunnel to non-loopback host "${options.localHost}"`,
    );
  }

  let privateKey = options.privateKey;
  let activeNode: HostLibp2p | undefined;
  let cloudActive = false;
  let hostStopped = false;
  let activeSession: { readonly stop: (emitStopped?: boolean) => Promise<void> } | undefined;

  const startNode = async (enableP2p: boolean): Promise<HostLibp2p> => {
    privateKey ??= await loadOrCreateLibp2pPrivateKey(options.keyPath);
    const listenHost = options.lan
      ? options.lan.bindHost === "::"
        ? "0.0.0.0"
        : options.lan.bindHost
      : undefined;
    const listen = listenHost
      ? [`/ip4/${listenHost}/tcp/0`, `/ip4/${listenHost}/udp/0/webrtc-direct`, "/webrtc"]
      : enableP2p
        ? ["/ip4/0.0.0.0/tcp/0", "/webrtc"]
        : [];
    const withP2p = Boolean(listenHost) || enableP2p;

    const node: HostLibp2p = await createLibp2p({
      privateKey,
      addresses: { listen },
      connectionGater: {
        denyInboundConnection: (conn) =>
          !cloudActive &&
          (!isPrivate(conn.remoteAddr) || conn.remoteAddr.toString().includes("/p2p-circuit")),
        denyDialPeer: () => !cloudActive,
      },
      transports: [
        webSockets(),
        ...(withP2p ? [webRTC()] : []),
        ...(listenHost ? [webRTCDirect()] : []),
        tcp(),
        circuitRelayTransport({ reservationCompletionTimeout: 10_000 }),
      ],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      services: {
        identify: identify(),
        identifyPush: identifyPush(),
        relayReservation: ({
          transportManager,
        }: Pick<CircuitRelayTransportComponents, "transportManager">): RelayReservationService => {
          const listeners = new Map<string, Listener>();
          let pending = Promise.resolve();
          async function open(peer: string, address: Multiaddr) {
            const listener = listeners.get(peer);
            if (listener) return listener.listen(address);
            const existing = new Set(transportManager.getListeners());
            const opening = transportManager.listen([address]);
            // libp2p installs the listener synchronously before awaiting its reservation.
            const added = transportManager.getListeners().find((entry) => !existing.has(entry));
            if (added) listeners.set(peer, added);
            await opening;
          }
          return {
            listen(peer: string, address: Multiaddr) {
              // The reservation store clears queued requests after each configured reservation.
              const opening = pending.then(() => open(peer, address));
              pending = opening.catch(() => {});
              return opening;
            },
            async closeAll() {
              const current = Array.from(listeners.values());
              listeners.clear();
              await Promise.allSettled(current.map((listener) => listener.close()));
            },
          };
        },
        ...(withP2p ? { dcutr: dcutr() } : {}),
      },
    });
    try {
      await handleEnvironmentStreams(node, options);
    } catch (error) {
      await node.stop();
      throw error;
    }
    return node;
  };

  let dns: ReturnType<typeof multicastDns> | undefined;
  const isLanAddress = (addr: Multiaddr): boolean => {
    if (!options.lan) return false;
    const text = addr.toString();
    return (
      isDirectAdvertisedMultiaddr(text) &&
      isPrivate(addr) &&
      (options.lan.bindHost.startsWith("127.") || !text.startsWith("/ip4/127."))
    );
  };

  const getLanPeer = () =>
    options.lan && activeNode
      ? {
          peerId: activeNode.peerId.toString(),
          direct: activeNode.getMultiaddrs().filter(isLanAddress).map(String),
        }
      : undefined;

  if (options.lan) {
    activeNode = await startNode(true);
    const listenHost = options.lan.bindHost === "::" ? "0.0.0.0" : options.lan.bindHost;
    const peerId = activeNode.peerId.toString();
    const service = "_p2p._udp.local";
    const instance = `${peerId}.${service}`;
    dns = multicastDns(listenHost === "0.0.0.0" ? {} : { interface: listenHost, bind: "0.0.0.0" });
    dns.on("error", (error) =>
      activeNode?.logger.forComponent("cove:lan").error("LAN discovery error: %e", error),
    );
    dns.on("query", ({ questions = [] }) => {
      const browse = questions.some((q) => q.type === "PTR" && q.name.toLowerCase() === service);
      const lookup = questions.some(
        (q) => q.type === "TXT" && q.name.toLowerCase() === instance.toLowerCase(),
      );
      if (!browse && !lookup) return;
      const peer = getLanPeer();
      const data = peer ? peer.direct.slice(0, 16).map((address) => `dnsaddr=${address}`) : [];
      if (!data.length) return;
      const txt = { type: "TXT" as const, name: instance, ttl: 10, data };
      // libp2p browsers read the additional TXT record. Apple Bonjour can query it by name.
      dns?.respond(
        lookup
          ? { answers: [txt] }
          : {
              answers: [{ type: "PTR", name: service, ttl: 10, data: instance }],
              additionals: [txt],
            },
      );
    });
  }

  const connectRelay = async (
    relayOptions: EnvironmentRelayOptions,
  ): Promise<EnvironmentLibp2pTunnel> => {
    if (hostStopped) {
      throw new Error("Environment host stopped");
    }
    if (relayOptions.relayMultiaddrs.length === 0) {
      throw new Error("At least one relay multiaddr is required to start the libp2p tunnel");
    }

    await activeSession?.stop();

    const groups = new Map<string, string[]>();
    for (const raw of relayOptions.relayMultiaddrs) {
      // Legacy addresses without a peer ID are alternative transports for one relay.
      const key = /\/p2p\/([^/]+)\/?$/u.exec(raw)?.[1] ?? "";
      const group = groups.get(key) ?? [];
      group.push(raw);
      groups.set(key, group);
    }

    const enableP2p = relayOptions.enableP2p !== false;
    cloudActive = true;
    let node: HostLibp2p;
    try {
      node = activeNode ?? (activeNode = await startNode(enableP2p));
    } catch (error) {
      cloudActive = false;
      throw error;
    }

    let stopped = false;
    const activePeers = new Set<string>();
    const relayConnectionIds = new Set<string>();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const closeHandlers = new Set<() => void>();

    const getCircuitMultiaddrs = (): string[] =>
      node
        .getMultiaddrs()
        .map((ma) => ma.toString())
        .filter((addr) => addr.includes("/p2p-circuit"));

    const emitStatus = (state: EnvironmentTunnelState, error?: string) => {
      relayOptions.onStatusChange?.({
        state,
        readyConnections: activePeers.size,
        peerId: node.peerId.toString(),
        circuitMultiaddrs: getCircuitMultiaddrs(),
        ...(error !== undefined ? { error } : {}),
      });
    };

    const dialAndRegister = async (addresses: readonly string[]): Promise<Connection> => {
      let lastError: unknown;
      let selectedConnection: Connection | null = null;
      let selectedAddress: Multiaddr | undefined;

      for (const rawAddr of addresses) {
        if (stopped) throw new Error("Tunnel stopped");
        try {
          const address = multiaddr(rawAddr);
          selectedConnection = await node.dial(address);
          selectedAddress = address;
          relayConnectionIds.add(selectedConnection.id);
          break;
        } catch (error) {
          lastError = error;
        }
      }

      if (!selectedConnection || !selectedAddress) {
        throw lastError instanceof Error
          ? lastError
          : new Error(`Failed to dial any relay multiaddr (${addresses.join(", ")})`);
      }

      const regStream = await selectedConnection.newStream(COVE_TUNNEL_REGISTER_PROTOCOL, {
        runOnLimitedConnection: true,
      });
      await writeJsonLine(regStream, {
        endpointId: relayOptions.endpointId,
        endpointKey: relayOptions.endpointKey,
        connectorToken: relayOptions.connectorToken,
        directMultiaddrs: enableP2p
          ? node.getMultiaddrs().map(String).filter(isDirectAdvertisedMultiaddr).slice(0, 16)
          : [],
      });
      const ack = await readBoundedJsonLine<RegisterResponsePayload>(regStream);
      if (ack.ok !== true) {
        const reason = typeof ack.error === "string" ? ack.error : "registration_rejected";
        await selectedConnection.close().catch(() => {});
        throw new TunnelRegistrationUnauthorizedError(
          `Relay rejected tunnel registration: ${reason}`,
        );
      }

      const relayAddress = selectedAddress
        .toString()
        .endsWith(`/p2p/${selectedConnection.remotePeer}`)
        ? selectedAddress
        : selectedAddress.encapsulate(`/p2p/${selectedConnection.remotePeer}`);
      const peer = selectedConnection.remotePeer.toString();
      await node.services.relayReservation.listen(peer, relayAddress.encapsulate("/p2p-circuit"));
      if (ack.confirmReservation) {
        const ready = await selectedConnection.newStream(COVE_TUNNEL_REGISTER_PROTOCOL);
        await writeJsonLine(ready, { ready: true, endpointKey: relayOptions.endpointKey });
        const result = await readBoundedJsonLine<RegisterResponsePayload>(ready);
        if (!result.ok) throw new Error("Relay reservation no longer active");
      }
      if (stopped) throw new Error("Tunnel stopped");
      if (selectedConnection.status !== "open")
        throw new Error("Relay disconnected during registration");
      return selectedConnection;
    };

    let started = false;
    const initialFailures: Array<() => void> = [];
    const rejected = new Set<readonly string[]>();
    function maintainRelay(addresses: readonly string[]) {
      let connection: Connection | undefined;
      let failures = 0;
      let pending = false;
      function schedule(error?: string) {
        if (stopped || pending) return;
        pending = true;
        if (activePeers.size === 0) emitStatus("reconnecting", error);
        const delay = Math.min(
          relayOptions.reconnectMaxDelayMs ?? 30_000,
          (relayOptions.reconnectBaseDelayMs ?? 500) * 2 ** failures++,
        );
        const timer = setTimeout(() => {
          timers.delete(timer);
          pending = false;
          void connect().catch(() => {});
        }, delay);
        timers.add(timer);
      }
      async function connect() {
        try {
          connection = await dialAndRegister(addresses);
          activePeers.add(connection.id);
          emitStatus("connected");
          failures = 0;
        } catch (error) {
          if (!(error instanceof TunnelRegistrationUnauthorizedError)) {
            const reason = error instanceof Error ? error.message : String(error);
            if (started) schedule(reason);
            else initialFailures.push(() => schedule(reason));
          } else {
            rejected.add(addresses);
            if (!stopped && rejected.size === groups.size) emitStatus("stopped", error.message);
          }
          throw error;
        }
      }
      const onClose = ({ detail }: CustomEvent<Connection>) => {
        relayConnectionIds.delete(detail.id);
        if (detail.id !== connection?.id) return;
        activePeers.delete(detail.id);
        connection = undefined;
        if (!stopped && activePeers.size > 0) emitStatus("connected");
        schedule();
      };
      node.addEventListener("connection:close", onClose);
      closeHandlers.add(() => node.removeEventListener("connection:close", onClose));
      return connect();
    }

    const cleanupSession = async (emitStopped = false) => {
      if (stopped) return;
      stopped = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const detach of closeHandlers) detach();
      closeHandlers.clear();
      activePeers.clear();
      cloudActive = false;
      if (activeSession === session) {
        activeSession = undefined;
      }
      await Promise.all(
        node
          .getConnections()
          .filter(
            (conn) =>
              relayConnectionIds.has(conn.id) || !conn.direct || !isPrivate(conn.remoteAddr),
          )
          .map((conn) => conn.close().catch(() => {})),
      );
      relayConnectionIds.clear();
      await node.services.relayReservation.closeAll();
      if (!options.lan) {
        if (activeNode === node) activeNode = undefined;
        await node.stop();
      }
      if (emitStopped) emitStatus("stopped");
    };

    const session = { stop: cleanupSession };
    activeSession = session;

    emitStatus("connecting");
    try {
      await Promise.any(Array.from(groups.values(), maintainRelay));
      started = true;
      for (const retry of initialFailures.splice(0)) retry();
    } catch (error) {
      await cleanupSession(false);
      if (error instanceof AggregateError) {
        throw (
          error.errors.find((cause) => !(cause instanceof TunnelRegistrationUnauthorizedError)) ??
          error.errors[0]
        );
      }
      throw error;
    }

    const waitForRelayReservation = async (timeoutMs = 10_000): Promise<string[]> => {
      const existing = getCircuitMultiaddrs();
      if (existing.length > 0) {
        return existing;
      }

      return new Promise<string[]>((resolve, reject) => {
        const timer = setTimeout(() => {
          node.removeEventListener("self:peer:update", onUpdate);
          reject(new Error(`Timed out waiting ${timeoutMs}ms for circuit relay reservation`));
        }, timeoutMs);

        const onUpdate = () => {
          const current = getCircuitMultiaddrs();
          if (current.length > 0) {
            clearTimeout(timer);
            node.removeEventListener("self:peer:update", onUpdate);
            resolve(current);
          }
        };

        node.addEventListener("self:peer:update", onUpdate);
        onUpdate();
      });
    };

    return {
      peerId: node.peerId.toString(),
      getCircuitMultiaddrs,
      isConnected: () => activePeers.size > 0,
      waitForRelayReservation,
      stop: () => cleanupSession(true),
    };
  };

  return {
    getLanPeer,
    connectRelay,
    async stop() {
      hostStopped = true;
      await activeSession?.stop(false);
      if (dns) {
        await new Promise<void>((resolve) => dns.destroy(resolve));
      }
      const node = activeNode;
      activeNode = undefined;
      if (node) {
        await node.stop();
      }
    },
  };
}

export async function createEnvironmentLibp2pTunnel(
  options: EnvironmentLibp2pTunnelOptions,
): Promise<EnvironmentLibp2pTunnel> {
  const host = await createEnvironmentLibp2pHost(options);
  try {
    const tunnel = await host.connectRelay(options);
    return {
      ...tunnel,
      stop: async () => {
        await tunnel.stop();
        await host.stop();
      },
    };
  } catch (error) {
    await host.stop();
    throw error;
  }
}
