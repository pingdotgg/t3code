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
const MAX_SOCKET_QUERIES = 8_192;

function localBinding(socket: Buffer) {
  if (!socket.subarray(312, 324).every((byte) => byte === 0)) return null;
  const family = socket.readInt32LE(184);
  const address = socket.readUInt32BE(324);
  if (family === AF_INET && address === 0x7f000001) return "127.0.0.1";
  if (family === AF_INET6 && address === 1) return "::1";
  return address === 0 && (family === AF_INET || family === AF_INET6) ? "*" : null;
}

export const inheritedListenerOwners = Effect.fn("process.inheritedListenerOwners")(
  function* (
    endpoints: ReadonlyMap<number, ReadonlySet<string>>,
    terminalPids: Iterable<number>,
    includeAgents: boolean,
  ) {
    const owners = new Map<number, Set<number>>();
    const binding = yield* MacProcess.NativeBinding;
    if (!binding) return owners;
    const { DataType, load } = binding;
    const fds = Buffer.allocUnsafe(8192 * FD_INFO_BYTES);
    const socket = Buffer.allocUnsafe(SOCKET_INFO_BYTES);
    const int = DataType.I32;
    let queries = 0;
    const inspect = (pid: number) =>
      Effect.try({
        try: () => {
          const bytes = load({
            library: MacProcess.LIB_SYSTEM,
            funcName: "proc_pidinfo",
            retType: int,
            paramsType: [int, int, DataType.BigInt, DataType.U8Array, int],
            paramsValue: [pid, PROC_PIDLISTFDS, 0n, fds, fds.length],
          });
          if (bytes >= fds.length) return false;
          for (let i = 0; i + FD_INFO_BYTES <= bytes; i += FD_INFO_BYTES) {
            const fd = fds.readInt32LE(i);
            // Never inspect inherited stdio, even when it is a socket being redirected.
            if (fd < 3 || fds.readUInt32LE(i + 4) !== PROX_FDTYPE_SOCKET) continue;
            if (++queries > MAX_SOCKET_QUERIES) return false;
            const size = load({
              library: MacProcess.LIB_SYSTEM,
              funcName: "proc_pidfdinfo",
              retType: int,
              paramsType: [int, int, int, DataType.U8Array, int],
              paramsValue: [pid, fd, PROC_PIDFDSOCKETINFO, socket, socket.length],
            });
            if (
              size !== SOCKET_INFO_BYTES ||
              socket.readInt32LE(256) !== SOCKINFO_TCP ||
              socket.readInt32LE(344) !== TSI_S_LISTEN
            )
              continue;
            const port = socket.readUInt16BE(268);
            const hosts = endpoints.get(port);
            if (!hosts) continue;
            const host = localBinding(socket);
            if (host === null || !hosts.has(host)) continue;
            const holders = owners.get(port);
            if (holders) holders.add(pid);
            else owners.set(port, new Set([pid]));
          }
          return true;
        },
        catch: () => "MacListenerProbeFailed" as const,
      });
    // A truncated walk cannot rule out another holder of the same socket.
    for (const pid of terminalPids) {
      if (!(yield* inspect(pid))) return new Map<number, Set<number>>();
    }
    if (includeAgents && owners.size < endpoints.size) {
      // An agent's worker can be reparented to launchd when the listener's creator exits.
      const adopted = Buffer.allocUnsafe(2048 * 4);
      const count = yield* Effect.try({
        try: () =>
          load({
            library: MacProcess.LIB_SYSTEM,
            funcName: "proc_listchildpids",
            retType: int,
            paramsType: [int, DataType.U8Array, int],
            paramsValue: [1, adopted, adopted.length],
          }),
        catch: () => "MacListenerProbeFailed" as const,
      });
      if (count * 4 >= adopted.length) return new Map<number, Set<number>>();
      for (let i = 0; i < count; i++) {
        if (i % 32 === 31) yield* Effect.yieldNow;
        if (!(yield* inspect(adopted.readInt32LE(i * 4)))) return new Map<number, Set<number>>();
      }
    }
    return owners;
  },
  Effect.orElseSucceed(() => new Map<number, Set<number>>()),
);
