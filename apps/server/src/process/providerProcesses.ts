// oxlint-disable effecttsgo/node-builtin-import -- the SDK's synchronous spawn callback must record ownership before releasing the child.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
import { signalProcessGroup } from "@t3tools/provider-core/server/processGroup";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as ProcessLauncher from "./ProcessLauncher.ts";

const ProcessIdentity = Schema.Struct({
  pid: Schema.Int.check(Schema.isBetween({ minimum: 2, maximum: Number.MAX_SAFE_INTEGER })),
  startTime: Schema.String,
});
const OwnershipRecord = Schema.Struct({
  version: Schema.Literal(1),
  instanceId: Schema.String,
  hostname: Schema.String,
  stateDir: Schema.String,
  owner: ProcessIdentity,
  processes: Schema.Array(
    Schema.Struct({
      ...ProcessIdentity.fields,
      pgid: Schema.Int,
      providerSessionId: Schema.optional(Schema.String),
      threadId: Schema.optional(Schema.String),
    }),
  ),
});
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(OwnershipRecord));

type RecordRead =
  | { readonly _tag: "Record"; readonly record: typeof OwnershipRecord.Type }
  | { readonly _tag: "Gone" }
  | { readonly _tag: "Unreadable" };

/** A record removed as it was read is gone; one that cannot be read or decoded is unknown. */
export const readRecordFile = (recordPath: string): RecordRead => {
  let text: string;
  try {
    text = NodeFS.readFileSync(recordPath, "utf8");
  } catch (cause) {
    return (cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
      ? { _tag: "Gone" }
      : { _tag: "Unreadable" };
  }
  try {
    return { _tag: "Record", record: decodeRecord(text) };
  } catch {
    return { _tag: "Unreadable" };
  }
};

// A concurrent exit can remove the record. Incomplete/unknown records never authorize a signal.
const readRecord = (recordPath: string) => {
  const read = readRecordFile(recordPath);
  return read._tag === "Record" ? read.record : undefined;
};

/** The thread a provider process was started for, from its environment; legacy records lack it. */
const threadOfProcess = (pid: number): string | undefined => {
  try {
    for (const entry of NodeFS.readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
      // An empty id names no thread: unknown, so it holds every thread (fail closed).
      if (entry.startsWith("T3CODE_THREAD_ID="))
        return entry.slice("T3CODE_THREAD_ID=".length).trim() || undefined;
    }
  } catch {}
  return undefined;
};

/** The provider session a process serves, recorded with it so a restart still knows it. */
export interface ProviderProcessOwner {
  readonly providerSessionId: string;
  readonly threadId: string;
}

/** A recorded provider process that is still running (same pid and start time). */
export interface LiveProviderProcess {
  readonly providerSessionId?: string | undefined;
  /** A legacy record's thread is read from the process environment; undefined when unknown. */
  readonly threadId?: string | undefined;
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  /** Recorded by a server that is gone: startup could not kill it, and no session manages it. */
  readonly fromPreviousServer?: boolean;
}

export interface ProviderProcessSnapshot {
  readonly processes: ReadonlyArray<LiveProviderProcess>;
  /** Records that exist but cannot be read: what they hold, or whether it runs, is unknown. */
  readonly unreadable: ReadonlyArray<string>;
}

export const ProviderProcesses = Context.Reference<{
  readonly register?: (pid: number, owner?: ProviderProcessOwner) => () => void;
  /** Records outlive the server; a record is dropped only once its process has exited. */
  readonly liveProcesses?: () => ProviderProcessSnapshot;
  /** SIGKILLs a recorded process (its group when it leads one) if it is still the same process. */
  readonly kill?: (process: LiveProviderProcess) => void;
  readonly hasOtherLiveOwner: boolean;
}>("t3/process/ProviderProcesses", { defaultValue: () => ({ hasOtherLiveOwner: false }) });

const readProcStat = (pid: number) => NodeFS.readFileSync(`/proc/${pid}/stat`, "utf8");

/**
 * Whether a recorded process is still that process: "same", "gone" (exited, reaped, a zombie or its PID
 * reused), or "unknown" when /proc cannot be read for any other reason. Unknown is never taken as gone.
 */
type Probe = "same" | "gone" | "unknown";

/** The /proc reader and the startup signal, replaceable in tests so they never touch a host process. */
interface ProcessAccess {
  readonly readStat: (pid: number) => string;
  readonly signal?: (pid: number) => void;
}

const makeWith = Effect.fn("ProviderProcesses.make")(function* ({
  readStat,
  signal,
}: ProcessAccess) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return { hasOtherLiveOwner: false };
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const processLauncher = yield* ProcessLauncher.ProcessLauncher;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const directory = NodePath.join(stateDir, "provider-processes");
  const hostname = NodeOS.hostname();
  const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const controller = PosixProcessTree.makePosixProcessTreeController(platform);
  const identity = (pid: number) => {
    const observed = controller.identity(pid);
    if (observed === undefined || PosixProcessTree.posixProcessIsZombie(observed)) return undefined;
    return { ...observed, startTime: `${boot}:${observed.startTime}` };
  };
  const probe = (expected: typeof ProcessIdentity.Type): Probe => {
    let stat: string;
    try {
      stat = readStat(expected.pid);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return code === "ENOENT" || code === "ESRCH" ? "gone" : "unknown";
    }
    const commandEnd = stat.lastIndexOf(")");
    const fields =
      commandEnd < 0
        ? []
        : stat
            .slice(commandEnd + 2)
            .trim()
            .split(/\s+/);
    // A state letter and a decimal start time, or the stat is malformed: unknown, never another incarnation.
    if (!/^[RSDZTtWXxKPI]$/.test(fields[0] ?? "") || !/^\d+$/.test(fields[19] ?? ""))
      return "unknown";
    if (fields[0] === "Z" || fields[0] === "X" || fields[0] === "x") return "gone";
    return `${boot}:${fields[19]}` === expected.startTime ? "same" : "gone";
  };
  const matches = (expected: typeof ProcessIdentity.Type) => probe(expected) === "same";
  const kill = (survivor: typeof ProcessIdentity.Type) => {
    try {
      if (signal) signal(survivor.pid);
      else controller.signalProcess(survivor.pid, "SIGKILL");
    } catch {}
  };
  const owner = identity(process.pid);
  if (owner === undefined) return yield* Effect.die(new Error("Cannot identify provider owner"));
  NodeFS.mkdirSync(directory, { recursive: true });

  const writeRecord = (processes: (typeof OwnershipRecord.Type)["processes"]) => {
    const instanceId = NodeCrypto.randomUUID();
    const recordPath = NodePath.join(directory, `${instanceId}.json`);
    const pendingPath = `${recordPath}.pending`;
    NodeFS.writeFileSync(
      pendingPath,
      JSON.stringify({
        version: 1,
        instanceId,
        hostname,
        stateDir,
        owner: { pid: owner.pid, startTime: owner.startTime },
        processes,
      } satisfies typeof OwnershipRecord.Type),
    );
    NodeFS.renameSync(pendingPath, recordPath);
    return () => NodeFS.rmSync(recordPath, { force: true });
  };
  // Publish the server identity even before its first provider. Another server
  // using this home must not stop the shared systemd slice while we are alive.
  const forgetOwner = writeRecord([]);
  yield* Effect.addFinalizer(() => Effect.sync(forgetOwner));
  let hasOtherLiveOwner = false;

  // Only immutable per-launch records are shared between server instances. A
  // live owner's records belong to that server, even when it uses this home.
  for (const file of NodeFS.readdirSync(directory)) {
    if (!file.endsWith(".json")) continue;
    const recordPath = NodePath.join(directory, file);
    const record = readRecord(recordPath);
    if (record === undefined) continue;
    if (record.hostname !== hostname || record.stateDir !== stateDir) continue;
    const ownerState = probe(record.owner);
    if (ownerState !== "gone") {
      // A live owner, or one whose identity cannot be read: its record is not ours to clear.
      if (record.owner.pid !== process.pid) hasOtherLiveOwner = true;
      continue;
    }
    let survived = false;
    for (const survivor of record.processes) {
      if (survivor.pid === process.pid) continue;
      const state = probe(survivor);
      if (state === "unknown") {
        survived = true; // identity unreadable: keep the record, so the barriers hold its thread
        continue;
      }
      if (state === "gone") continue;
      // Never infer ownership from argv, executable names, or group membership.
      // As in the ACP controller, starttime blocks reuse between observations.
      // Node has no pidfd_send_signal, so the final read-to-signal race remains.
      kill(survivor);
      // Every check after the signal is the full probe: only "gone" lets the record go; a process
      // still there after ~1 s, or one whose identity turns unreadable, keeps it.
      for (let attempt = 0; ; attempt++) {
        const after = probe(survivor);
        if (after === "gone") break;
        if (after === "unknown" || attempt === 100) {
          survived = true;
          break;
        }
        yield* Effect.sleep("10 millis");
      }
    }
    // Like a failed slice stop, an unkillable CLI must not keep the server down;
    // its record stays so the next start retries.
    if (survived) {
      yield* Effect.logWarning("Could not stop a provider left by a previous server", { file });
      continue;
    }
    NodeFS.rmSync(recordPath, { force: true });
  }

  // The launcher's own parent is checked so a reused PID of a dead launcher is not trusted.
  const isOwnedParent = (ppid: number) =>
    ppid === process.pid ||
    (ppid === runSync(processLauncher.currentPid) && identity(ppid)?.ppid === process.pid);

  return {
    hasOtherLiveOwner,
    liveProcesses: () => {
      const processes: Array<LiveProviderProcess> = [];
      const unreadable: Array<string> = [];
      for (const file of NodeFS.readdirSync(directory)) {
        if (!file.endsWith(".json")) continue;
        const recordPath = NodePath.join(directory, file);
        let read = readRecordFile(recordPath);
        // A record goes when its process exits; read once more so a glitch is not taken for that.
        if (read._tag === "Gone") read = readRecordFile(recordPath);
        if (read._tag === "Gone") continue;
        if (read._tag === "Unreadable") {
          unreadable.push(file);
          continue;
        }
        const record = read.record;
        if (record.hostname !== hostname || record.stateDir !== stateDir) continue;
        const ownerState = probe(record.owner);
        const ours = record.owner.pid === process.pid && ownerState === "same";
        // Another live server's processes are its own to manage.
        if (!ours && ownerState === "same") continue;
        // An owner or a process whose identity cannot be read holds every thread, like an unreadable record.
        if (ownerState === "unknown") {
          unreadable.push(file);
          continue;
        }
        for (const recorded of record.processes) {
          if (recorded.pid === process.pid) continue;
          const state = probe(recorded);
          if (state === "unknown") unreadable.push(`${file}#${recorded.pid}`);
          if (state !== "same") continue;
          processes.push({
            ...recorded,
            ...(recorded.threadId === undefined ? { threadId: threadOfProcess(recorded.pid) } : {}),
            ...(ours ? {} : { fromPreviousServer: true }),
          });
        }
      }
      return { processes, unreadable };
    },
    kill: (recorded: LiveProviderProcess) => {
      if (!matches(recorded)) return;
      try {
        if (recorded.pgid === recorded.pid) signalProcessGroup(recorded.pid, "SIGKILL");
        else controller.signalProcess(recorded.pid, "SIGKILL");
      } catch {}
    },
    register: (pid: number, owner?: ProviderProcessOwner) => {
      const provider = identity(pid);
      if (provider === undefined || !isOwnedParent(provider.ppid)) {
        throw new Error("Cannot identify spawned provider");
      }
      // A rename keeps startup from seeing a partial write. The child is gated
      // until this returns, so an abrupt death cannot leave an unrecorded CLI.
      return writeRecord([
        {
          pid,
          startTime: provider.startTime,
          pgid: provider.pgid,
          ...(owner === undefined ? {} : owner),
        },
      ]);
    },
  };
});

export const layer = Layer.effect(ProviderProcesses, makeWith({ readStat: readProcStat }));
/** For tests: the registry with its own /proc/<pid>/stat reader, to simulate an unreadable identity. */
export const layerWithStatReader = (
  readStat: (pid: number) => string,
  signal?: (pid: number) => void,
) => Layer.effect(ProviderProcesses, makeWith({ readStat, ...(signal ? { signal } : {}) }));
