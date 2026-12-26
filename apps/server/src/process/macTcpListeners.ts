import * as Effect from "effect/Effect";

import * as MacProcess from "./macProcess.ts";

// Darwin sys/proc_info.h, 64-bit proc_fdinfo and socket_fdinfo.
const PROC_PIDLISTFDS = 1;
const PROC_PIDFDSOCKETINFO = 3;
const PROX_FDTYPE_SOCKET = 2;
const SOCKINFO_TCP = 2;
const TSI_S_LISTEN = 1;
const FD_INFO_BYTES = 8;
const SOCKET_INFO_BYTES = 792;
const AF_INET = 2;
const AF_INET6 = 30;
const MAX_FDS = 8_192;
const MAX_SOCKET_QUERIES = 8_192;
const PROCESSES_PER_YIELD = 32;

/** A listener as `netstat` names it, with `*` for a wildcard address. */
export const listenerEndpoint = (host: string, port: number) => `${host}.${port}`;

const localHost = (socket: Buffer): string | null => {
  if (socket.subarray(312, 324).some((byte) => byte !== 0)) return null;
  const family = socket.readInt32LE(184);
  const address = socket.readUInt32BE(324);
  if (family === AF_INET && address === 0x7f000001) return "127.0.0.1";
  if (family === AF_INET6 && address === 1) return "::1";
  return address === 0 && (family === AF_INET || family === AF_INET6) ? "*" : null;
};

/**
 * Which of `pids` hold `endpoints`. Reading a socket while its process replaces that descriptor can
 * shut the socket down, so pass only processes that may own a listener. `complete` is false when a
 * holder among them may be missing.
 */
export const inheritedListenerOwners = Effect.fn("process.inheritedListenerOwners")(function* (
  endpoints: ReadonlySet<string>,
  pids: Iterable<number>,
) {
  const owners = new Map<string, Set<number>>();
  const binding = yield* MacProcess.NativeBinding;
  if (binding === null) return { owners, complete: false };
  const { DataType, load } = binding;
  const int = DataType.I32;
  const fds = Buffer.allocUnsafe(MAX_FDS * FD_INFO_BYTES);
  const socket = Buffer.allocUnsafe(SOCKET_INFO_BYTES);
  let queries = 0;

  const inspect = (pid: number): boolean => {
    const bytes = load({
      library: MacProcess.LIB_SYSTEM,
      funcName: "proc_pidinfo",
      retType: int,
      paramsType: [int, int, DataType.BigInt, DataType.U8Array, int],
      paramsValue: [pid, PROC_PIDLISTFDS, 0n, fds, fds.length],
    });
    if (bytes <= 0 || bytes > fds.length) return false;
    let complete = bytes < fds.length && bytes % FD_INFO_BYTES === 0;
    for (let offset = 0; offset + FD_INFO_BYTES <= bytes; offset += FD_INFO_BYTES) {
      const fd = fds.readInt32LE(offset);
      // Never read stdio: it can be an agent's inherited socket.
      if (fd < 3 || fds.readUInt32LE(offset + 4) !== PROX_FDTYPE_SOCKET) continue;
      if (++queries > MAX_SOCKET_QUERIES) return false;
      const size = load({
        library: MacProcess.LIB_SYSTEM,
        funcName: "proc_pidfdinfo",
        retType: int,
        paramsType: [int, int, int, DataType.U8Array, int],
        paramsValue: [pid, fd, PROC_PIDFDSOCKETINFO, socket, socket.length],
      });
      if (size !== SOCKET_INFO_BYTES) {
        complete = false;
        continue;
      }
      if (socket.readInt32LE(256) !== SOCKINFO_TCP || socket.readInt32LE(344) !== TSI_S_LISTEN) {
        continue;
      }
      const host = localHost(socket);
      if (host === null) continue;
      const endpoint = listenerEndpoint(host, socket.readUInt16BE(268));
      if (!endpoints.has(endpoint)) continue;
      const holders = owners.get(endpoint);
      if (holders) holders.add(pid);
      else owners.set(endpoint, new Set([pid]));
    }
    return complete;
  };

  const complete = yield* Effect.gen(function* () {
    let complete = true;
    let inspected = 0;
    for (const pid of new Set(pids)) {
      if (++inspected % PROCESSES_PER_YIELD === 0) yield* Effect.yieldNow;
      const whole = yield* Effect.try({
        try: () => inspect(pid),
        catch: () => "MacListenerProbeFailed" as const,
      });
      complete &&= whole;
      if (queries > MAX_SOCKET_QUERIES) break;
    }
    return complete;
  }).pipe(Effect.orElseSucceed(() => false));
  return { owners, complete };
});
