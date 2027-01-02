// oxlint-disable effecttsgo/node-builtin-import -- raw TCP sockets are piped to QUIC streams, with half-close.
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";

import type { BiStream, Connection, Endpoint, EndpointAddr, RecvStream } from "@number0/iroh";

/** Names the protocol on the wire. Bump the number when the byte stream stops being plain HTTP/1.1. */
export const T3_IROH_ALPN = new TextEncoder().encode("t3code/http/1");

const READ_CHUNK_BYTES = 64 * 1024;
const MAX_STREAMS_PER_CONNECTION = 64;
// Anyone who knows the address can connect before signing in, and each stream costs the host a
// socket. ponytail: shared by all peers, so a flood can block iroh but not the rest of the server.
const MAX_HOST_CONNECTIONS = 64;
const MAX_HOST_STREAMS = 256;
// A peer that never closes its side leaves a 64 KiB read pending after its socket is gone.
const MAX_HOST_PIPES = 2 * MAX_HOST_STREAMS;
const DIAL_TIMEOUT_MS = 20_000;
// A connection carrying nothing still holds a slot. Clients dial again on their next request.
const IDLE_CONNECTION_MS = 60_000;

export interface IrohEndpointOptions {
  /** 32 bytes. A host passes its saved key so its address survives restarts. */
  readonly secretKey?: Uint8Array;
  /** Replaces iroh's public relays, which are rate limited and meant for testing. */
  readonly relayUrls?: ReadonlyArray<string>;
  /** Uses no relay and no address lookup. For tests. */
  readonly offline?: boolean;
}

export interface IrohAddress {
  /** 64 lowercase hex characters: the host's public key. */
  readonly endpointId: string;
  readonly relayUrl?: string;
  readonly directAddresses?: ReadonlyArray<string>;
}

/** The address is well formed but is not a real public key, so retrying cannot help. */
// oxlint-disable-next-line effecttsgo/extends-native-error -- this package has no Effect runtime.
export class InvalidIrohAddressError extends Error {}

export interface IrohPath {
  readonly kind: "direct" | "relay";
  readonly rttMs: number;
}

export interface IrohHost {
  /** Throws once the host can no longer accept connections. */
  readonly address: () => IrohAddress;
  readonly close: () => Promise<void>;
}

export interface IrohForward {
  readonly port: number;
  /** `null` while not connected. */
  readonly path: () => IrohPath | null;
  /** `false` once the port or the endpoint is gone. An open forward need not be connected. */
  readonly isOpen: () => boolean;
  /** Where the next dial looks for the machine first. An open connection is left alone. */
  readonly setRelayUrl: (relayUrl: string) => void;
  /** Call when the device changes network or wakes, so iroh looks for a new path. */
  readonly networkChange: () => Promise<void>;
  readonly close: () => Promise<void>;
}

// Loaded on first use: the native addon is about 20 MB and has no build for some platforms.
// The packaged `t3` executable can only `require` modules from disk, not `import` them.
const requireIroh = NodeModule.createRequire(import.meta.url);
const loadIroh = () => requireIroh("@number0/iroh") as typeof import("@number0/iroh");

async function bindEndpoint(options: IrohEndpointOptions, accept: boolean): Promise<Endpoint> {
  const iroh = loadIroh();
  const builder = iroh.Endpoint.builder();
  if (options.offline) iroh.presetMinimal(builder);
  else iroh.presetN0(builder);
  if (options.relayUrls !== undefined && options.relayUrls.length > 0) {
    builder.relayMode(iroh.RelayMode.customFromUrls([...options.relayUrls]));
  }
  if (options.secretKey !== undefined) builder.secretKey(options.secretKey);
  if (accept) builder.alpns([T3_IROH_ALPN]);
  return builder.bind();
}

async function* chunksOf(recv: RecvStream) {
  for (;;) {
    const chunk = await recv.read(READ_CHUNK_BYTES);
    if (chunk.length === 0) return;
    yield chunk;
  }
}

async function pipe(
  socket: NodeNet.Socket,
  stream: BiStream,
  options: { readonly closeAfterUpload: boolean },
): Promise<void> {
  const { send, recv } = stream;
  let sent = false;
  const upload = async () => {
    // The default iterator destroys the socket at end of input, which would cut off the response.
    let wanted = true;
    for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
      if (!wanted) continue;
      try {
        await send.writeAll(chunk);
      } catch (cause) {
        if (options.closeAfterUpload) throw cause;
        // The host answered before the end of the upload. Read on, so the answer still gets through.
        wanted = false;
      }
    }
    if (wanted) await send.finish();
    sent = true;
    // An HTTP server that has closed its side reads nothing more, but the peer could hold this open.
    if (options.closeAfterUpload) {
      socket.destroy();
      await recv.stop(0n);
    }
  };
  const download = () =>
    NodeStreamPromises.pipeline(
      NodeStream.Readable.from(chunksOf(recv), { objectMode: false }),
      socket,
    );
  try {
    await Promise.all([upload(), download()]);
  } catch {
    socket.destroy();
    // Resetting a finished stream could drop the end of a response still on its way.
    await Promise.allSettled([sent ? undefined : send.reset(0n), recv.stop(0n)]);
  }
}

const ignoreSocketError = () => {};

/** Accepts iroh connections and forwards each stream to a local TCP port. */
export async function hostIroh(
  options: IrohEndpointOptions & {
    readonly target: { readonly host: string; readonly port: number };
  },
): Promise<IrohHost> {
  const endpoint = await bindEndpoint(options, true);
  let connections = 0;
  let streams = 0;
  let pipes = 0;
  let accepting = true;

  const serve = async (connection: Connection) => {
    connection.setMaxConcurrentBiStreams(BigInt(MAX_STREAMS_PER_CONNECTION));
    // QUIC may already have granted a new peer more than that, so it is counted here too.
    let own = 0;
    const closeWhenIdle = () =>
      // oxlint-disable-next-line effecttsgo/global-timers -- this package has no Effect runtime.
      setTimeout(() => connection.close(0n, new Uint8Array()), IDLE_CONNECTION_MS);
    let idle = closeWhenIdle();
    try {
      for (;;) {
        const stream = await connection.acceptBi();
        if (
          streams >= MAX_HOST_STREAMS ||
          pipes >= MAX_HOST_PIPES ||
          own >= MAX_STREAMS_PER_CONNECTION
        ) {
          void Promise.allSettled([stream.send.reset(0n), stream.recv.stop(0n)]);
          continue;
        }
        streams += 1;
        pipes += 1;
        own += 1;
        clearTimeout(idle);
        const socket = NodeNet.connect({ ...options.target, allowHalfOpen: true, noDelay: true });
        socket.on("error", ignoreSocketError);
        // Not when `pipe` settles: iroh cannot stop a stream mid-read, so the peer decides when that is.
        socket.once("close", () => {
          streams -= 1;
          own -= 1;
          if (own === 0 && connection.closeReason() === null) idle = closeWhenIdle();
        });
        void pipe(socket, stream, { closeAfterUpload: true }).finally(() => {
          pipes -= 1;
        });
      }
    } finally {
      clearTimeout(idle);
    }
  };

  void (async () => {
    for (;;) {
      const incoming = await endpoint.acceptNext();
      if (incoming === null) return;
      if (connections >= MAX_HOST_CONNECTIONS) {
        void incoming.refuse().catch(() => undefined);
        continue;
      }
      connections += 1;
      // One peer that fails or stalls its handshake must not hold up the others.
      void incoming
        .accept()
        .then((accepting) => accepting.connect())
        .then(serve)
        .catch(() => undefined)
        .finally(() => {
          connections -= 1;
        });
    }
  })()
    .catch(() => undefined)
    .finally(() => {
      accepting = false;
    });

  return {
    address: () => {
      if (!accepting) throw new Error("iroh stopped accepting connections.");
      const addr = endpoint.addr();
      const relayUrl = addr.relayUrl();
      return {
        endpointId: endpoint.id().toString(),
        ...(relayUrl === null ? {} : { relayUrl }),
        directAddresses: addr.directAddresses(),
      };
    },
    close: () => endpoint.close(),
  };
}

const withTimeout = async <A>(promise: Promise<A>, ms: number, message: string): Promise<A> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        // oxlint-disable-next-line effecttsgo/global-timers -- this package has no Effect runtime.
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** Listens on a loopback port and forwards each TCP connection to an iroh host. */
export async function forwardIroh(
  options: IrohEndpointOptions & {
    readonly remote: IrohAddress;
    /** 0 or omitted picks a free port. */
    readonly port?: number;
  },
): Promise<IrohForward> {
  const iroh = loadIroh();
  const { endpointId, relayUrl, directAddresses } = options.remote;
  const addressVia = (relay: string | undefined) =>
    new iroh.EndpointAddr(
      iroh.EndpointId.fromString(endpointId),
      relay,
      directAddresses === undefined ? undefined : [...directAddresses],
    );
  let remote: EndpointAddr;
  try {
    remote = addressVia(relayUrl);
  } catch (cause) {
    throw new InvalidIrohAddressError("Not a valid iroh address.", { cause });
  }
  const endpoint = await bindEndpoint(options, false);

  let current: Promise<Connection> | null = null;
  let live: Connection | null = null;
  const connection = (): Promise<Connection> => {
    if (current !== null) return current;
    const dialing = withTimeout(
      endpoint.connect(remote, T3_IROH_ALPN),
      DIAL_TIMEOUT_MS,
      "Timed out reaching the machine over iroh.",
    );
    current = dialing;
    const forget = () => {
      if (current !== dialing) return;
      current = null;
      live = null;
    };
    dialing.then((opened) => {
      if (current === dialing) live = opened;
      void opened.closed().then(forget, forget);
    }, forget);
    return dialing;
  };

  const sockets = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer({ allowHalfOpen: true, noDelay: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", ignoreSocketError);
    void connection()
      .then((opened) => opened.openBi())
      .then((stream) => pipe(socket, stream, { closeAfterUpload: false }))
      .catch(() => socket.destroy());
  });

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? 0, "127.0.0.1", resolve);
    });
  } catch (cause) {
    await endpoint.close();
    throw cause;
  }

  return {
    port: (server.address() as NodeNet.AddressInfo).port,
    path: () => {
      const selected = live?.paths().find((path) => path.isSelected);
      return selected === undefined
        ? null
        : { kind: selected.isRelay ? "relay" : "direct", rttMs: selected.rttMs };
    },
    isOpen: () => server.listening && !endpoint.isClosed(),
    setRelayUrl: (relay) => {
      remote = addressVia(relay);
    },
    networkChange: () => endpoint.networkChange(),
    close: async () => {
      const closed = new Promise<void>((resolve) => server.close(() => resolve()));
      for (const socket of sockets) socket.destroy();
      await endpoint.close();
      await closed;
    },
  };
}
