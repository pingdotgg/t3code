import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Socket from "effect/socket/Socket";

// Reverse proxies close a socket after 60 seconds without upstream bytes
// (nginx proxy_read_timeout, AWS ALB), and a suspended client stops pinging.
export const SOCKET_HEARTBEAT_INTERVAL = Duration.seconds(20);
// Unproxied loopback sockets (including raw ssh -L / kubectl / container forwards) keep a calmer
// server keepalive, still under a forwarding proxy's 60s read timeout.
const LOOPBACK_SOCKET_HEARTBEAT_INTERVAL = Duration.seconds(50);

// RPC clients count any decoded frame as liveness and ignore unsolicited pongs.
export const SOCKET_HEARTBEAT_FRAME = '{"_tag":"Pong"}';

const SOCKET_HEARTBEAT_INTERVAL_NANOS = Duration.toNanosUnsafe(SOCKET_HEARTBEAT_INTERVAL);
const LOOPBACK_SOCKET_HEARTBEAT_INTERVAL_NANOS = Duration.toNanosUnsafe(
  LOOPBACK_SOCKET_HEARTBEAT_INTERVAL,
);

function isLoopbackIp(address: string): boolean {
  const normalized = address
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, "");
  return normalized === "::1" || /^127(?:\.\d{1,3}){3}$/.test(normalized);
}

function isLoopbackHostHeader(host: string | undefined): boolean {
  if (host === undefined) return false;
  const trimmed = host.trim().toLowerCase();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("[")) {
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed);
    return bracketed?.[1] !== undefined && isLoopbackIp(bracketed[1]);
  }
  const colonIndex = trimmed.indexOf(":");
  if (colonIndex !== -1 && trimmed.indexOf(":", colonIndex + 1) !== -1) {
    return isLoopbackIp(trimmed);
  }
  const hostname = colonIndex === -1 ? trimmed : trimmed.slice(0, colonIndex);
  return hostname === "localhost" || isLoopbackIp(hostname);
}

function readRemoteAddress(source: unknown): string | undefined {
  if (!source || typeof source !== "object") return undefined;
  const candidate = source as {
    readonly remoteAddress?: string | null;
    readonly socket?: { readonly remoteAddress?: string | null };
  };
  return candidate.socket?.remoteAddress ?? candidate.remoteAddress ?? undefined;
}

/** Direct loopback sockets (no reverse proxy forwarding headers and loopback Host) use a calmer keepalive. */
function isDirectLoopbackRequest(request: HttpServerRequest.HttpServerRequest): boolean {
  const remoteAddress = readRemoteAddress(request.source);
  if (remoteAddress === undefined || !isLoopbackIp(remoteAddress)) return false;
  if (
    request.headers["x-forwarded-for"] !== undefined ||
    request.headers["x-forwarded-host"] !== undefined ||
    request.headers["x-forwarded-proto"] !== undefined ||
    request.headers["forwarded"] !== undefined ||
    request.headers["via"] !== undefined ||
    request.headers["cf-connecting-ip"] !== undefined ||
    request.headers["x-real-ip"] !== undefined
  ) {
    return false;
  }
  return isLoopbackHostHeader(request.headers["host"]);
}

/** Server side: writes a heartbeat frame after an idle interval for as long as the writer is open. */
export function withSocketHeartbeat(
  socket: Socket.Socket,
  request?: HttpServerRequest.HttpServerRequest,
): Socket.Socket {
  return Socket.make({
    reader: socket.reader,
    writer: Effect.gen(function* () {
      const ambientRequest =
        request !== undefined
          ? Option.some(request)
          : yield* Effect.serviceOption(HttpServerRequest.HttpServerRequest);
      const intervalNanos =
        Option.isSome(ambientRequest) && isDirectLoopbackRequest(ambientRequest.value)
          ? LOOPBACK_SOCKET_HEARTBEAT_INTERVAL_NANOS
          : SOCKET_HEARTBEAT_INTERVAL_NANOS;

      const clock = yield* Clock.Clock;
      const writer = yield* socket.writer;
      let lastWriteNanos = clock.monotonicTimeNanosUnsafe();

      const markWrite = () => {
        lastWriteNanos = clock.monotonicTimeNanosUnsafe();
      };

      const heartbeatLoop = Effect.gen(function* () {
        for (;;) {
          const remainingNanos =
            intervalNanos - (clock.monotonicTimeNanosUnsafe() - lastWriteNanos);
          if (remainingNanos > 0n) {
            yield* Effect.sleep(Duration.nanos(remainingNanos));
            continue;
          }
          // Stamp before writing so an ignored write failure still sleeps a full interval.
          markWrite();
          yield* writer.write(SOCKET_HEARTBEAT_FRAME).pipe(Effect.ignore);
        }
      });

      yield* Effect.forkScoped(heartbeatLoop);

      return {
        write: (chunk) =>
          Effect.suspend(() => {
            markWrite();
            return writer.write(chunk).pipe(Effect.tap(() => Effect.sync(markWrite)));
          }),
        writeAll: (chunks) =>
          Effect.suspend(() => {
            if (chunks.length > 0) markWrite();
            return writer
              .writeAll(chunks)
              .pipe(Effect.tap(() => (chunks.length > 0 ? Effect.sync(markWrite) : Effect.void)));
          }),
      };
    }),
  });
}
