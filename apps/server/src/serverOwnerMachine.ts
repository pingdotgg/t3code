// oxlint-disable effecttsgo/node-builtin-import -- The machine lock is a native SQLite handle held for the server's lifetime.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

/**
 * A home shared between machines (an NFS home) has one owner lock for all of them, and the lock
 * does not say where its holder runs. The server therefore also locks a file here named
 * `<machine>@<hostname>.sqlite`. Like the owner lock it holds no data and the OS drops it with
 * its holder, so a held file proves a live server on that machine; a crashed one leaves no claim.
 */
const OWNER_MACHINES_DIR = "server-owner-machines";
const LOCK_SUFFIX = ".sqlite";

/**
 * Where a PID and a loopback port mean anything: this boot and PID namespace. A hostname is not
 * that, it changes under a running server. Linux only; elsewhere no machine is recorded.
 */
const localMachineId = (): string | undefined => {
  try {
    const bootId = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return `${bootId}-${NodeFS.readlinkSync("/proc/self/ns/pid")}`.replace(/[^a-z0-9-]/gi, "");
  } catch {
    return undefined;
  }
};

/** Call only while holding the owner lock: every other entry then belongs to a server that is gone. */
export const lockOwnerMachine = (
  stateDir: string,
  hostname: string,
  machineId = localMachineId(),
): { readonly close: () => void } | undefined => {
  if (machineId === undefined) return undefined;
  try {
    const dir = NodePath.join(stateDir, OWNER_MACHINES_DIR);
    const host = hostname.replace(/[^a-z0-9.-]/gi, "_").slice(0, 64) || "unknown";
    const name = `${machineId}@${host}${LOCK_SUFFIX}`;
    NodeFS.mkdirSync(dir, { recursive: true });
    for (const entry of NodeFS.readdirSync(dir)) {
      if (entry !== name) NodeFS.rmSync(NodePath.join(dir, entry), { force: true });
    }
    const db = new NodeSqlite.DatabaseSync(NodePath.join(dir, name));
    try {
      // A connecting SSH launcher probes this lock for a moment; wait out that probe.
      db.exec("PRAGMA busy_timeout = 250; BEGIN EXCLUSIVE;");
      return db;
    } catch (cause) {
      db.close();
      throw cause;
    }
  } catch {
    // Without the claim a launcher on another machine waits, as it did before the claim existed.
    return undefined;
  }
};

/** The hostname of the machine whose server holds `baseDir`, when that is not this machine. */
export const ownerElsewhere = (
  baseDir: string,
  machineId = localMachineId(),
): string | undefined => {
  if (machineId === undefined) return undefined;
  const dir = NodePath.join(baseDir, "userdata", OWNER_MACHINES_DIR);
  let entries: ReadonlyArray<string>;
  try {
    entries = NodeFS.readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    const at = entry.indexOf("@");
    if (at <= 0 || !entry.endsWith(LOCK_SUFFIX) || entry.slice(0, at) === machineId) continue;
    let db: NodeSqlite.DatabaseSync | undefined;
    try {
      // Read-only, so probing an entry its owner just removed does not create it again.
      db = new NodeSqlite.DatabaseSync(NodePath.join(dir, entry), { readOnly: true, timeout: 0 });
      db.prepare("SELECT 1 FROM sqlite_schema").get();
    } catch (cause) {
      if (cause instanceof Error && "errcode" in cause && cause.errcode === 5) {
        return entry.slice(at + 1, -LOCK_SUFFIX.length);
      }
    } finally {
      db?.close();
    }
  }
  return undefined;
};
