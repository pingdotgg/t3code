import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Semaphore from "effect/Semaphore";

import type * as ProcessRunner from "../processRunner.ts";

const NETSTAT_TIMEOUT = Duration.seconds(5);
/** `netstat -an` lists every connection, not just listeners; ~250 bytes per row. */
const NETSTAT_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const LOCAL_HOSTS: ReadonlySet<string> = new Set(["*", "127.0.0.1", "::1"]);
/** Queue sizes, local address, rxbytes, txbytes, rhiwat and shiwat come before the owner. */
const LISTEN_QUEUE_LEADING_FIELDS = 6;
/** state, options, gencnt, flags, flags1, usecnt, rtncnt and fltrs come after it. */
const LISTEN_QUEUE_TRAILING_FIELDS = 8;

export interface MacTcpListener {
  readonly port: number;
  /** The process that last made a socket call on the listener, which may have exited since. */
  readonly pid: number | null;
  /** Cut to 16 bytes by netstat, and absent from the pid-only column of older releases. */
  readonly processName: string | null;
}

/** The port of a loopback or wildcard address as netstat prints it, `127.0.0.1.3000`. */
const localPort = (local: string): number | null => {
  const lastDot = local.lastIndexOf(".");
  if (lastDot <= 0 || !LOCAL_HOSTS.has(local.slice(0, lastDot))) return null;
  const port = Number(local.slice(lastDot + 1));
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
};

/**
 * Loopback and wildcard listeners in `netstat -Lanv -p tcp` output, which has a row per listener
 * and no column header. Null when a row does not name its owner as `process:pid`.
 */
const parseMacListenQueues = (raw: string): ReadonlyArray<MacTcpListener> | null => {
  if (!raw.startsWith("Current listen queue sizes")) return null;
  const listeners: Array<MacTcpListener> = [];
  for (const line of raw.split("\n")) {
    const fields = line.trim().split(/\s+/);
    if (!/^\d+\/\d+\/\d+$/.test(fields[0]!)) continue;
    const owner = /^(.*):(\d+)$/.exec(
      fields.slice(LISTEN_QUEUE_LEADING_FIELDS, -LISTEN_QUEUE_TRAILING_FIELDS).join(" "),
    );
    if (owner === null) return null;
    const port = localPort(fields[1] ?? "");
    if (port === null) continue;
    const pid = Number(owner[2]);
    listeners.push({ port, pid: pid > 0 ? pid : null, processName: owner[1]!.trim() || null });
  }
  return listeners;
};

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
    const port = localPort(fields[rowStateAt - 2] ?? "");
    if (port === null) continue;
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
  /** Set once the listen queues turn out not to name their owners, as on older releases. */
  listenQueuesUnowned: Ref.Ref<boolean>,
) {
  const netstat = (flags: "-Lanv" | "-anv") =>
    processRunner
      .run({
        command: "/usr/sbin/netstat",
        args: [flags, "-p", "tcp"],
        pollSemaphore,
        timeout: NETSTAT_TIMEOUT,
        // Partial output could hide another app's listener on an owned port.
        maxOutputBytes: NETSTAT_MAX_OUTPUT_BYTES,
      })
      .pipe(
        Effect.map((result) => (result.code !== null && result.code !== 0 ? null : result.stdout)),
      );
  if (!(yield* Ref.get(listenQueuesUnowned))) {
    const queues = yield* netstat("-Lanv");
    if (queues === null) return null;
    const listeners = parseMacListenQueues(queues);
    if (listeners !== null) return listeners;
    yield* Ref.set(listenQueuesUnowned, true);
  }
  // Every connection on the machine has a row here, so this is only for releases that need it.
  const sockets = yield* netstat("-anv");
  return sockets === null ? null : parseMacTcpListeners(sockets);
});
