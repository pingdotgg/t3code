// oxlint-disable effecttsgo/node-builtin-import -- the SDK's synchronous spawn callback must record ownership before releasing the child.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PosixProcessTree from "@t3tools/provider-acp/server/posixProcessTree";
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
  processes: Schema.Array(Schema.Struct({ ...ProcessIdentity.fields, pgid: Schema.Int })),
});
const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(OwnershipRecord));

// A concurrent exit can remove the record. Incomplete/unknown records never authorize a signal.
const readRecord = (recordPath: string) => {
  try {
    return decodeRecord(NodeFS.readFileSync(recordPath, "utf8"));
  } catch {
    return undefined;
  }
};

/** The macOS process calls, replaceable so tests run on any host and signal nothing real. */
export const DarwinSystem = Context.Reference<{
  readonly execFileSync: (
    file: string,
    args: ReadonlyArray<string>,
    options: NodeChildProcess.ExecFileSyncOptionsWithStringEncoding,
  ) => string;
  readonly kill: (pid: number, signal: NodeJS.Signals | 0) => void;
}>("t3/process/ProviderProcesses/DarwinSystem", {
  defaultValue: () => ({
    execFileSync: NodeChildProcess.execFileSync,
    kill: (pid, signal) => process.kill(pid, signal),
  }),
});

// macOS has no /proc, and the ACP tree controller is Linux only, so ask ps. `lstart` has whole
// seconds, so a pid reused within the same second is not detected. Returns undefined for a pid
// that is gone or a zombie, and throws when ps cannot tell.
const darwinIdentity = (system: typeof DarwinSystem.Service, pid: number) => {
  let output: string;
  try {
    output = system.execFileSync(
      "/bin/ps",
      ["-o", "pid=,ppid=,pgid=,stat=,lstart=", "-p", String(pid)],
      {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C", TZ: "UTC0" },
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      },
    );
  } catch (cause) {
    // ps exits 1 both for an unknown pid and for its own errors. Only the kernel saying the
    // pid does not exist may mark an owner dead, or a live server's provider would be killed.
    if ((cause as { readonly status?: unknown }).status !== 1) throw cause;
    try {
      system.kill(pid, 0);
    } catch (probe) {
      if ((probe as NodeJS.ErrnoException).code === "ESRCH") return undefined;
    }
    throw cause;
  }
  const [, ppid, pgid, state, ...started] = output.trim().split(/\s+/);
  if (state?.startsWith("Z")) return undefined;
  const startedAt = Date.parse(`${started.join(" ")} UTC`);
  if (!Number.isFinite(startedAt)) throw new Error(`Cannot read the start time of pid ${pid}`);
  return { pid, ppid: Number(ppid), pgid: Number(pgid), startTime: `darwin:${startedAt / 1_000}` };
};

const linuxProcesses = () => {
  const boot = NodeFS.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const controller = PosixProcessTree.makePosixProcessTreeController("linux");
  return {
    identity: (pid: number) => {
      const observed = controller.identity(pid);
      if (observed === undefined || PosixProcessTree.posixProcessIsZombie(observed)) {
        return undefined;
      }
      return { ...observed, startTime: `${boot}:${observed.startTime}` };
    },
    signalKill: (pid: number) => controller.signalProcess(pid, "SIGKILL"),
  };
};

const darwinProcesses = (system: typeof DarwinSystem.Service) => ({
  identity: (pid: number) => darwinIdentity(system, pid),
  signalKill: (pid: number) => system.kill(pid, "SIGKILL"),
});

export const ProviderProcesses = Context.Reference<{
  readonly register?: (pid: number) => () => void;
  readonly hasOtherLiveOwner: boolean;
}>("t3/process/ProviderProcesses", { defaultValue: () => ({ hasOtherLiveOwner: false }) });

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux" && platform !== "darwin") return { hasOtherLiveOwner: false };
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const processLauncher = yield* ProcessLauncher.ProcessLauncher;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const directory = NodePath.join(stateDir, "provider-processes");
  const hostname = NodeOS.hostname();
  const darwinSystem = yield* DarwinSystem;
  const { identity, signalKill } =
    platform === "linux" ? linuxProcesses() : darwinProcesses(darwinSystem);
  const matches = (expected: typeof ProcessIdentity.Type) =>
    identity(expected.pid)?.startTime === expected.startTime;
  const kill = (survivor: typeof ProcessIdentity.Type) => {
    try {
      signalKill(survivor.pid);
    } catch {}
  };
  // Only darwin's ps can fail to answer. Tracking is then skipped so the server still starts.
  const owner = yield* Effect.sync(() => identity(process.pid)).pipe(
    Effect.catchDefect((cause) =>
      platform === "darwin"
        ? Effect.logWarning("Could not identify this server; provider processes are not tracked", {
            cause,
          }).pipe(Effect.as(null))
        : Effect.die(cause),
    ),
  );
  if (owner === null) return { hasOtherLiveOwner: false };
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
    const reap = Effect.gen(function* () {
      if (matches(record.owner)) {
        if (record.owner.pid !== process.pid) hasOtherLiveOwner = true;
        return;
      }
      let survived = false;
      for (const survivor of record.processes) {
        if (survivor.pid === process.pid || !matches(survivor)) continue;
        // Never infer ownership from argv, executable names, or group membership.
        // As in the ACP controller, starttime blocks reuse between observations.
        // Node has no pidfd_send_signal, so the final read-to-signal race remains.
        kill(survivor);
        for (let attempt = 0; matches(survivor) && !survived; attempt++) {
          survived = attempt === 100;
          if (!survived) yield* Effect.sleep("10 millis");
        }
      }
      // Like a failed slice stop, an unkillable CLI must not keep the server down;
      // its record stays so the next start retries.
      if (survived) {
        yield* Effect.logWarning("Could not stop a provider left by a previous server", { file });
        return;
      }
      NodeFS.rmSync(recordPath, { force: true });
    });
    // Only darwin's ps can fail to answer; the record then stays for the next start.
    yield* reap.pipe(
      Effect.catchDefect((cause) =>
        Effect.logWarning("Could not check a provider left by a previous server", { file, cause }),
      ),
    );
  }

  // The launcher's own parent is checked so a reused PID of a dead launcher is not trusted.
  const isOwnedParent = (ppid: number) =>
    ppid === process.pid ||
    (ppid === runSync(processLauncher.currentPid) && identity(ppid)?.ppid === process.pid);

  return {
    hasOtherLiveOwner,
    register: (pid: number) => {
      let provider: ReturnType<typeof identity>;
      try {
        provider = identity(pid);
      } catch (cause) {
        // When darwin's ps cannot answer, this launch goes untracked rather than failing.
        if (platform !== "darwin") throw cause;
        runSync(Effect.logWarning("Could not identify a provider; it is not tracked", { cause }));
        return () => {};
      }
      if (provider === undefined || !isOwnedParent(provider.ppid)) {
        throw new Error("Cannot identify spawned provider");
      }
      // A rename keeps startup from seeing a partial write. The child is gated
      // until this returns, so an abrupt death cannot leave an unrecorded CLI.
      return writeRecord([{ pid, startTime: provider.startTime, pgid: provider.pgid }]);
    },
  };
});

export const layer = Layer.effect(ProviderProcesses, make);
