/**
 * Node side of the E2EE tunnel (see `e2eeTunnel.ts`): the host terminates TLS over a tunnel
 * WebSocket, and a client forwarder listens on loopback so everything on the device can
 * reach the host by plain HTTP to `127.0.0.1` while only ciphertext crosses the relay.
 */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous ML-DSA over DER keys.
import * as NodeCrypto from "node:crypto";
import * as NodeNet from "node:net";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- `tls.TLSSocket` wraps a Node duplex.
import * as NodeStream from "node:stream";
import * as NodeTls from "node:tls";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberSet from "effect/FiberSet";
import * as Schema from "effect/Schema";
import * as ScopedCache from "effect/ScopedCache";
import * as Socket from "effect/socket/Socket";
import * as WS from "ws";

import { e2eeTunnelUrl, spkiPin } from "./e2eeTunnel.ts";

export class E2eeTunnelError extends Schema.TaggedError<E2eeTunnelError>()("E2eeTunnelError", {
  reason: Schema.Literals(["handshake", "pin-mismatch", "listen"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "pin-mismatch":
        return "The host's encryption key does not match the pinned key.";
      case "handshake":
        return "The encrypted tunnel to the host could not be opened.";
      case "listen":
        return "The local encrypted tunnel could not start.";
    }
  }
}

/**
 * Both ends of the tunnel's TLS. One choice each, all post-quantum: recorded traffic must stay
 * unreadable, and the pinned key unforgeable, if elliptic curves fall. Nothing weaker is offered,
 * so a hop can't negotiate down to it.
 */
export const E2EE_TLS_OPTIONS = {
  minVersion: "TLSv1.3",
  ecdhCurve: "X25519MLKEM768",
  sigalgs: "mldsa65",
} as const satisfies NodeTls.SecureContextOptions;

/** What a device proves itself with in the tunnel's handshake. The host reads only the key. */
export interface TunnelDeviceIdentity {
  readonly keyPem: string;
  readonly certPem: string;
}

// The iOS and Android modules build the same certificate, byte for byte up to its signature.
const ML_DSA_65_SEED_PKCS8 = "3034020100300b060960864801650304031204228020";
const DEVICE_CERT_HEAD = "30821526";
const DEVICE_CERT_TBS_PREFIX =
  "30820823a003020102020101300b060960864801650304031230193117301506035504030c0e543320436f6465206465766963653020170d3235303130313030303030305a180f39393939313233313233353935395a30193117301506035504030c0e543320436f646520646576696365";
const DEVICE_CERT_SIGNATURE_PREFIX = "300b060960864801650304031203820cee00";

/** The ML-DSA-65 key made from `seed`, in a self-signed certificate that never expires. */
export function tunnelDeviceIdentity(seed: Uint8Array): TunnelDeviceIdentity {
  const pkcs8 = Buffer.concat([Buffer.from(ML_DSA_65_SEED_PKCS8, "hex"), seed]);
  const key = NodeCrypto.createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const tbs = Buffer.concat([
    Buffer.from(DEVICE_CERT_TBS_PREFIX, "hex"),
    NodeCrypto.createPublicKey(key).export({ type: "spki", format: "der" }),
  ]);
  const der = Buffer.concat([
    Buffer.from(DEVICE_CERT_HEAD, "hex"),
    tbs,
    Buffer.from(DEVICE_CERT_SIGNATURE_PREFIX, "hex"),
    NodeCrypto.sign(null, tbs, key),
  ]);
  return {
    keyPem: key.export({ type: "pkcs8", format: "pem" }).toString(),
    certPem: new NodeCrypto.X509Certificate(der).toString(),
  };
}

/** The network socket under a WebSocket, for writes to wait on. */
interface DrainTarget {
  readonly writableNeedDrain: boolean;
  readonly once: (event: "drain", listener: () => void) => unknown;
  readonly on: (event: "data", listener: (chunk: Uint8Array) => void) => unknown;
  readonly destroy: () => unknown;
}

// A large write arrives here whole. iOS refuses messages over 16 MiB, and `ws` over 100 MiB.
const MAX_SENT_MESSAGE_BYTES = 256 * 1024;

/**
 * A Node duplex over an Effect socket for `tls.TLSSocket`. Effect's writes return before the bytes
 * leave and `ws` buffers unfinished messages, so with `transport` (the network socket below) writes
 * wait until it drains, and `maxMessageBytes` without a complete message closes it.
 */
export const socketDuplex = Effect.fnUntraced(function* (
  socket: Socket.Socket,
  transport?: DrainTarget,
  maxMessageBytes = Number.POSITIVE_INFINITY,
) {
  let undelivered = 0;
  transport?.on("data", (chunk) => {
    undelivered += chunk.byteLength;
    if (undelivered > maxMessageBytes) transport.destroy();
  });
  const reader = yield* socket.reader;
  const writer = yield* socket.writer;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const send = async (chunk: Uint8Array) => {
    for (let start = 0; start < chunk.byteLength; start += MAX_SENT_MESSAGE_BYTES) {
      await runPromise(writer.write(chunk.subarray(start, start + MAX_SENT_MESSAGE_BYTES)));
      if (transport?.writableNeedDrain === true) {
        await new Promise<void>((resolve) => transport.once("drain", resolve));
      }
    }
  };
  let resumeReading: (() => void) | undefined;
  let readRequested = false;
  const duplex = new NodeStream.Duplex({
    read() {
      readRequested = true;
      resumeReading?.();
    },
    write(chunk: Uint8Array, _encoding, callback) {
      send(chunk).then(() => callback(), callback);
    },
    final(callback) {
      runPromise(writer.write(new Socket.CloseEvent(1000))).then(() => callback(), callback);
    },
  });
  yield* reader.pull.pipe(
    Effect.flatMap((chunks) => {
      undelivered = 0;
      readRequested = false;
      let wantsMore = true;
      for (const chunk of chunks) wantsMore = duplex.push(chunk);
      if (wantsMore || readRequested) return Effect.void;
      return Effect.callback<void>((resume) => {
        resumeReading = () => {
          resumeReading = undefined;
          resume(Effect.void);
        };
      });
    }),
    Effect.forever,
    Effect.ensuring(Effect.sync(() => duplex.push(null))),
    Effect.ignore,
    Effect.forkScoped,
  );
  return duplex;
});

/**
 * `ws`'s own stream rather than the global WebSocket: it pauses reading while TLS is behind and
 * finishes a write only once the network socket took it, so a fast peer can't fill this
 * process's memory. Deflate is off: TLS records don't compress.
 */
const openTunnelStream = (tunnelUrl: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      WS.createWebSocketStream(new WS.WebSocket(tunnelUrl, { perMessageDeflate: false })),
    ),
    (stream) => Effect.sync(() => stream.destroy()),
  );

/**
 * One tunnel connection, returned only after the host proved it holds the pinned key.
 * Chains and names are ignored on purpose: the pin is the whole trust decision.
 */
const connectTunnel = Effect.fn("E2eeTunnel.connect")(function* (input: {
  readonly tunnelUrl: string;
  readonly pin: string;
  readonly device?: TunnelDeviceIdentity | undefined;
}) {
  const stream = yield* openTunnelStream(input.tunnelUrl);
  const secure = NodeTls.connect({
    ...E2EE_TLS_OPTIONS,
    socket: stream,
    rejectUnauthorized: false,
    ...(input.device === undefined ? {} : { key: input.device.keyPem, cert: input.device.certPem }),
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => secure.destroy()));
  yield* Effect.callback<void, E2eeTunnelError>((resume) => {
    const failed = (cause: unknown) =>
      resume(Effect.fail(new E2eeTunnelError({ reason: "handshake", cause })));
    secure.once("error", failed).once("secureConnect", () => {
      secure.off("error", failed);
      resume(Effect.void);
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: "10 seconds",
      orElse: () => Effect.fail(new E2eeTunnelError({ reason: "handshake" })),
    }),
  );
  const key = secure.getPeerX509Certificate()?.publicKey.export({ type: "spki", format: "der" });
  if (key === undefined || spkiPin(key) !== input.pin) {
    return yield* new E2eeTunnelError({ reason: "pin-mismatch" });
  }
  return secure;
});

/**
 * One handshake with nothing sent over it: proves the host at `httpBaseUrl` holds the pinned
 * key, so a mismatch can be reported instead of showing as a dropped connection.
 */
export const verifyTunnel = Effect.fn("E2eeTunnel.verify")(function* (input: {
  readonly httpBaseUrl: string;
  readonly pin: string;
}) {
  yield* connectTunnel({ tunnelUrl: e2eeTunnelUrl(input.httpBaseUrl), pin: input.pin }).pipe(
    Effect.scoped,
  );
});

/**
 * Listens on loopback and carries each accepted connection through its own tunnel. Returns
 * the base URL that replaces `httpBaseUrl`; the listener closes with the scope.
 */
export const makeForwarder = Effect.fn("E2eeTunnel.makeForwarder")(function* (input: {
  readonly httpBaseUrl: string;
  readonly pin: string;
  readonly device?: TunnelDeviceIdentity | undefined;
}) {
  const tunnelUrl = e2eeTunnelUrl(input.httpBaseUrl);
  const run = yield* FiberSet.makeRuntime<never>();
  const forward = Effect.fn("E2eeTunnel.forward")(
    function* (local: NodeNet.Socket) {
      const secure = yield* connectTunnel({ tunnelUrl, pin: input.pin, device: input.device });
      // Paused until here, so no byte from the device leaves before the pin is checked.
      yield* Effect.callback<void>((resume) => {
        NodeStream.pipeline(local, secure, local, () => resume(Effect.void));
      });
    },
    Effect.scoped,
    (effect) => Effect.ignore(Effect.tapError(effect, (error) => Effect.logWarning(error.message))),
  );
  const server = NodeNet.createServer({ pauseOnConnect: true }, (local) => {
    run(forward(local).pipe(Effect.ensuring(Effect.sync(() => local.destroy()))));
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => server.close()));
  const port = yield* Effect.callback<number, E2eeTunnelError>((resume) => {
    server.once("error", (cause) =>
      resume(Effect.fail(new E2eeTunnelError({ reason: "listen", cause }))),
    );
    server.listen(0, "127.0.0.1", () =>
      resume(Effect.succeed((server.address() as NodeNet.AddressInfo).port)),
    );
  });
  const local = new URL(input.httpBaseUrl);
  local.protocol = "http:";
  local.host = `127.0.0.1:${port}`;
  return { port, httpBaseUrl: local.toString() };
});

interface TunnelTarget {
  readonly httpBaseUrl: string;
  readonly pin: string;
}

/**
 * One forwarder per host origin and pin, open until the scope closes. Concurrent callers share
 * the one that opens, and a failure is not kept. `prepare` runs before each new one. All prove
 * `device`, if given.
 */
export const makeForwarders = Effect.fn("E2eeTunnel.makeForwarders")(function* <E = never>(
  prepare: (target: TunnelTarget) => Effect.Effect<void, E> = () => Effect.void,
  device?: TunnelDeviceIdentity,
) {
  const cache = yield* ScopedCache.makeWith({
    capacity: Number.POSITIVE_INFINITY,
    lookup: (target: TunnelTarget) =>
      Effect.andThen(prepare(target), makeForwarder({ ...target, device })),
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });
  // Keys compare by value.
  return ({ httpBaseUrl, pin }: TunnelTarget) =>
    ScopedCache.get(cache, { httpBaseUrl: new URL(httpBaseUrl).origin, pin });
});
