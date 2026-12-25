import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Semaphore from "effect/Semaphore";

import type * as ProcessRunner from "../processRunner.ts";

const NETSTAT_TIMEOUT = Duration.seconds(5);
/** `netstat -an` lists every connection, not just listeners; ~250 bytes per row. */
const NETSTAT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["*", "127.0.0.1", "::1"]);

export interface MacTcpListener {
  readonly port: number;
  /** The process that last made a socket call on the listener, which may have exited since. */
  readonly pid: number | null;
  /** Cut to 16 bytes by netstat, and absent from the pid-only column of older releases. */
  readonly processName: string | null;
}

/**
 * Loopback and wildcard listeners in `netstat -anv -p tcp` output, or null when it has no pid
 * column. The column is `process:pid` or, on older releases, `pid`; its place comes from the
 * header because the counters before it differ by release.
 */
const parseMacTcpListeners = (raw: string): ReadonlyArray<MacTcpListener> | null => {
  const lines = raw.split("\n");
  const header =
    lines
      .find((line) => line.startsWith("Proto"))
      ?.trim()
      .split(/\s+/) ?? [];
  const stateAt = header.indexOf("(state)");
  const pidAt = header.findIndex((column) => column === "pid" || column === "process:pid");
  if (stateAt < 0 || pidAt < stateAt) return null;
  const named = header[pidAt] === "process:pid";
  // The header spells each address as two words that are one field in a row.
  const rowStateAt = stateAt - 2;
  const listeners: Array<MacTcpListener> = [];
  for (const line of lines) {
    if (!line.includes(" LISTEN ")) continue;
    const fields = line.trim().split(/\s+/);
    if (!fields[0]?.startsWith("tcp") || fields[rowStateAt] !== "LISTEN") continue;
    const local = fields[rowStateAt - 2] ?? "";
    const lastDot = local.lastIndexOf(".");
    if (lastDot <= 0 || !LOCAL_HOSTS.has(local.slice(0, lastDot))) continue;
    const port = Number(local.slice(lastDot + 1));
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) continue;
    // A process name can hold spaces, so the field ends at the first word that carries the pid.
    const owner = fields.slice(rowStateAt + pidAt - stateAt);
    const pidWord = owner.findIndex((word) => (named ? /:\d+$/ : /^\d+$/).test(word));
    if (pidWord < 0) return null;
    const [, lastWord = "", pidText] = /^(?:(.*):)?(\d+)$/.exec(owner[pidWord]!) ?? [];
    const pid = Number(pidText);
    listeners.push({
      port,
      pid: pid > 0 ? pid : null,
      processName: [...owner.slice(0, pidWord), lastWord].join(" ").trim() || null,
    });
  }
  return listeners;
};

/**
 * Reads the kernel's socket table, never a process's descriptors. An `lsof` that holds a socket
 * descriptor while its process replaces it leaves the socket draining for every process sharing
 * it, which cut Codex app-server replies at 64 KiB. Null when the snapshot cannot be trusted.
 */
export const queryMacTcpListeners = Effect.fn("macTcpListeners.query")(function* (
  processRunner: ProcessRunner.ProcessRunner["Service"],
  pollSemaphore: Semaphore.Semaphore,
) {
  const result = yield* processRunner.run({
    command: "/usr/sbin/netstat",
    args: ["-anv", "-p", "tcp"],
    pollSemaphore,
    timeout: NETSTAT_TIMEOUT,
    // Partial output could hide another app's listener on an owned port.
    maxOutputBytes: NETSTAT_MAX_OUTPUT_BYTES,
  });
  return result.code !== null && result.code !== 0 ? null : parseMacTcpListeners(result.stdout);
});
