// oxlint-disable effecttsgo/node-builtin-import -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";

import {
  type AgentControlGroups,
  type AgentProcess,
  AgentScope,
  agentScopeCommand,
  type AgentScopeShape,
  type AgentSystemdScope,
  makeJobProbes,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import {
  detachedPids,
  isCrashHandler,
  makeDetachedJobQuery,
  parseProcessStat,
  unreadAncestors,
} from "./detachedJobs.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { type WindowsKillJob, windowsKillJob } from "./windowsJob.ts";
import * as WindowsProcessEnvironment from "./windowsProcessEnvironment.ts";

const AGENT_SLICE = "app-t3code-agents.slice";
// Owns every agent slice and competes with the server's unit or scope under app.slice.
const AGENTS_PARENT_SLICE = "app-t3code.slice";
// Low weights yield CPU and disk to the server under contention, where the user manager
// has those controllers: current systemd delegates cpu, rarely io. TasksMax keeps agents
// below logind's 33% per-user task limit, leaving forks for the server.
const AGENTS_PARENT_PROPERTIES = ["CPUWeight=10", "IOWeight=10", "TasksMax=25%"];

export function ownedAgentSlice(stateDir: string): string {
  const hash = NodeCrypto.createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return `app-t3code-agents-${hash}.slice`;
}

const GiB = 1024 ** 3;

/**
 * Agents leave about 6 GB free before throttling and 4 GB before an OOM kill (at
 * least half and three quarters of RAM go to agents) so the server and sshd keep
 * working. Without swap, MemoryHigh stalls every agent and never reaches the kill.
 */
function agentSliceMemoryLimits(totalBytes: number, hasSwap: boolean) {
  return {
    high: hasSwap ? Math.max(totalBytes - 6 * GiB, Math.floor(totalBytes / 2)) : "infinity",
    max: Math.max(totalBytes - 4 * GiB, Math.floor(totalBytes * 0.75)),
  };
}

export interface ScopeState {
  readonly loadState: string;
  readonly activeState: string;
  readonly result: string;
  readonly oomPolicy: string;
  readonly oomKills: number | undefined;
  readonly populated: boolean | undefined;
  readonly controlGroup: string;
}

/** Pipes can close before systemd records oom-kill; stopping, empty or OOM-counted scopes remain pending. */
function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill") return "oom-killed";
  if (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed"
  ) {
    return "gone";
  }
  // A continuing scope records no OOM result, so there is none to wait for.
  if (state.oomPolicy === "continue") {
    return state.activeState === "deactivating" || state.populated === false ? "gone" : "running";
  }
  if (
    state.activeState === "deactivating" ||
    (state.oomKills ?? 0) > 0 ||
    state.populated === false
  ) {
    return "stopping";
  }
  return "running";
}

function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of text.split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) values.set(line.slice(0, index), line.slice(index + 1).trim());
  }
  return values;
}

function parseCgroupCounter(text: string, key: string): number | undefined {
  const match = new RegExp(`^${key} (\\d+)$`, "m").exec(text);
  return match === null ? undefined : Number(match[1]);
}

// systemd's default 90 s stop timeout would outlast our leftover-agent wait.
// Delegation lets rootless containers (Podman, kind) manage their own cgroups.
const SCOPE_OPTIONS = ["--property=TimeoutStopSec=10s", "--property=Delegate=yes"];
// An emptied OOMPolicy=continue scope unloads as a success and takes memory.events with it.
// This sleeper keeps it loaded until stop() has read the count. System directories come
// first so a hung mount in the inherited PATH cannot stall the launch.
const HOLD_SCRIPT = [
  "PATH=/usr/bin:/bin${PATH:+:$PATH} setsid sleep 2147483647 </dev/null >/dev/null 2>&1 &",
  'exec "$@"',
].join("\n");
// SD_MESSAGE_UNIT_OOMD_KILL, which the user manager logs for a unit systemd-oomd killed.
const OOMD_KILL_MESSAGE_ID = "d989611b15e44c9dbf31e3c81256e4ed";
const STOP_RETRY_INTERVAL = "5 seconds";
const STOP_RETRY_ATTEMPTS = 5;
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
const CLEAR_FAILED_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;
// A shell's command line nests a few processes deep; a longer chain outside the scope is not followed.
const ANCESTOR_READ_ROUNDS = 8;
const PROC_READ_CONCURRENCY = 16;
// PortScanner.AGENT_THREAD_ENV, which a shared agent's shells carry for their thread.
const WINDOWS_THREAD_ENV = "T3CODE_THREAD_ID";
const THREAD_ENV_PREFIX = `${WINDOWS_THREAD_ENV}=`;

const unitName = (name: string, suffix: string) =>
  `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.${suffix}`;

// A job is created only once the agent runs, so a unit that is never held costs nothing.
function makeWindows(): AgentScopeShape {
  /** `roots` are the agent, held first, and the MCP commands T3 started beside it. */
  const jobs = new Map<string, { readonly job: WindowsKillJob; readonly roots: Set<number> }>();
  const unitByThread = new Map<string, string>();
  const readProcesses = Effect.fnUntraced(function* (pids: ReadonlyArray<number>) {
    const binding = yield* WindowsProcessEnvironment.NativeBinding;
    return binding === null || pids.length === 0
      ? null
      : WindowsProcessEnvironment.readNativeWindowsProcessEnvironments(
          binding,
          pids,
          WINDOWS_THREAD_ENV,
        );
  });
  const jobProbes = makeJobProbes();
  const jobQuery = makeDetachedJobQuery({
    ownAgent: (threadId) => {
      const unit = unitByThread.get(threadId);
      const pid = unit === undefined ? undefined : jobs.get(unit)?.roots.values().next().value;
      return unit === undefined || pid === undefined ? undefined : { unit, pid };
    },
    detachedJobs: Effect.fnUntraced(function* ({ unit }) {
      const held = jobs.get(unit);
      if (held === undefined) return undefined;
      const pids = held.job.pids();
      if (pids.every((pid) => held.roots.has(pid))) return [];
      // Windows keeps the pid of a parent that has exited, so a job's chain ends at a process
      // the job no longer lists. An unreadable process counts as no job.
      const processes = (yield* readProcesses(pids)) ?? new Map();
      return detachedPids(
        pids,
        new Map(
          [...processes].map(([pid, { parentPid }]) => [pid, { parent: parentPid, running: true }]),
        ),
        held.roots,
      );
    }),
    readThread: (pid) =>
      Effect.map(readProcesses([pid]), (processes) => processes?.get(pid)?.value ?? undefined),
  });
  return {
    ...AgentScope.defaultValue(),
    wrap: ({ command, args, name, threadId, shared }) =>
      Effect.sync(() => {
        const unit = unitName(name, "job");
        if (threadId !== undefined && shared !== true) unitByThread.set(threadId, unit);
        return { command, args, unit };
      }),
    clear: (threadId) => Effect.sync(() => void unitByThread.delete(threadId)),
    hasDetachedJob: jobProbes.withProbes(jobQuery.hasDetachedJob),
    watchJobs: jobProbes.watchJobs,
    share: jobQuery.share,
    hold: (unit, pid) =>
      Effect.sync(() => {
        const existing = jobs.get(unit);
        if (existing) {
          if (existing.job.add(pid)) existing.roots.add(pid);
          return;
        }
        const job = windowsKillJob(pid);
        if (job === undefined) return;
        jobs.set(unit, { job, roots: new Set([pid]) });
        if (![...unitByThread.values()].includes(unit)) jobQuery.holdShared({ unit, pid });
      }),
    windowsJobPids: (unit) => jobs.get(unit)?.job.pids() ?? [],
    stop: (unit, options) => {
      const stopJob = Effect.sync(() => {
        const held = jobs.get(unit);
        jobs.delete(unit);
        jobQuery.forget(unit);
        for (const [threadId, own] of unitByThread) {
          if (own === unit) unitByThread.delete(threadId);
        }
        held?.job.stop();
      });
      return options?.stopDelay === undefined ? stopJob : Effect.delay(stopJob, options.stopDelay);
    },
  };
}

export const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  if (platform === "win32") return makeWindows();
  if (platform === "darwin") {
    const clock = yield* Clock.Clock;
    const roots = new Map<number, AgentProcess>();
    return {
      ...AgentScope.defaultValue(),
      processes: {
        roots,
        register(pid, agent, threadId) {
          const entry = { agent, threadId, registeredAt: clock.currentTimeMillisUnsafe() };
          roots.set(pid, entry);
          return () => {
            if (roots.get(pid) === entry) roots.delete(pid);
          };
        },
      },
    } satisfies AgentScopeShape;
  }
  if (platform !== "linux") return AgentScope.defaultValue();

  const runner = yield* ProcessRunner.ProcessRunner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hostEnvironment = yield* HostProcess.Environment;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const { hasOtherLiveOwner } = yield* ProviderProcesses.ProviderProcesses;
  const totalMemoryBytes = yield* HostProcess.TotalMemoryBytes;
  const ownedSlice = ownedAgentSlice(stateDir);
  const layerScope = yield* Effect.scope;

  const resolve = (command: string, env: NodeJS.ProcessEnv) =>
    resolveCommandPath(command, { env }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.provideService(HostProcess.Platform, platform),
    );

  // systemd-run does not search the caller's cwd, so anchor a relative path to it. Keep ".."
  // as spelled: collapsing it would skip a symlinked parent directory.
  const anchor = (resolved: string) =>
    path.isAbsolute(resolved) ? resolved : `${process.cwd()}${path.sep}${resolved}`;

  // Termux and similar hosts have no /bin/sh, only an `sh` on PATH. Launcher
  // scripts put it in a shebang, which needs an absolute path.
  const shell = (yield* fileSystem.exists("/bin/sh").pipe(Effect.orElseSucceed(() => false)))
    ? "/bin/sh"
    : anchor((yield* resolve("sh", hostEnvironment)) ?? "/bin/sh");

  const run = (command: string, args: ReadonlyArray<string>) =>
    runner.run({ command, args, timeout: "5 seconds" }).pipe(Effect.option);

  const readCgroupFile = (controlGroup: string, file: string) =>
    fileSystem
      .readFileString(path.join("/sys/fs/cgroup", controlGroup, file))
      .pipe(Effect.orElseSucceed(() => ""));

  // Old agents keep their scopes when the server is killed, and the restarted
  // server resumes their sessions. Stop them first, so two copies of one
  // session never work in the same worktree.
  const stopLeftoverAgents = Effect.fn("agentScope.stopLeftoverAgents")(function* (
    systemctl: string,
  ) {
    if (hasOtherLiveOwner) return;
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      ownedSlice,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None") return;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return;
    const controlGroup = values.get("ControlGroup") ?? "";
    const events = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    if (parseCgroupCounter(events, "populated") === 0) return;
    yield* Effect.logWarning("Stopping agents left by a previous server", { slice: ownedSlice });
    const stopped = yield* runner
      .run({ command: systemctl, args: ["--user", "stop", ownedSlice], timeout: "30 seconds" })
      .pipe(Effect.option);
    if (stopped._tag === "None" || stopped.value.code !== 0) {
      yield* Effect.logWarning("Could not stop agents left by a previous server", {
        slice: ownedSlice,
        stderr: stopped._tag === "Some" ? stopped.value.stderr.trim() : undefined,
      });
    }
  });

  const findSystemd = Effect.fn("agentScope.findSystemd")(function* () {
    const runtimeDir = hostEnvironment.XDG_RUNTIME_DIR;
    if (runtimeDir === undefined || runtimeDir.length === 0) {
      yield* Effect.logInfo("Agent scopes are off: XDG_RUNTIME_DIR is not set");
      return undefined;
    }
    const systemdRun = yield* resolve("systemd-run", hostEnvironment);
    const systemctl = yield* resolve("systemctl", hostEnvironment);
    if (systemdRun === null || systemctl === null) {
      yield* Effect.logInfo("Agent scopes are off: systemd-run or systemctl not found");
      return undefined;
    }
    return { systemdRun, systemctl, runtimeDir };
  });

  const setUpScopes = Effect.fn("agentScope.setUpScopes")(function* ({
    systemdRun,
    systemctl,
    runtimeDir,
  }: {
    readonly systemdRun: string;
    readonly systemctl: string;
    readonly runtimeDir: string;
  }) {
    const probe = (options: ReadonlyArray<string>) =>
      run(systemdRun, [
        "--user",
        "--scope",
        "--quiet",
        "--collect",
        `--slice=${AGENT_SLICE}`,
        ...options,
        "--",
        "true",
      ]).pipe(Effect.map((result) => result._tag === "Some" && result.value.code === 0));
    // Scopes take OOMPolicy from systemd 253; older managers still get scopes.
    const supportsOomPolicy = yield* probe([...SCOPE_OPTIONS, "--property=OOMPolicy=stop"]);
    if (!supportsOomPolicy && !(yield* probe(SCOPE_OPTIONS))) {
      yield* Effect.logInfo("Agent scopes are off: no systemd user manager");
      return undefined;
    }
    const setProperties = Effect.fn("agentScope.setProperties")(function* (
      slice: string,
      properties: ReadonlyArray<string>,
    ) {
      const result = yield* run(systemctl, [
        "--user",
        "set-property",
        "--runtime",
        slice,
        ...properties,
      ]);
      if (result._tag === "Some" && result.value.code === 0) return true;
      yield* Effect.logWarning("Could not set resource limits on an agents slice", {
        slice,
        properties,
        stderr: result._tag === "Some" ? result.value.stderr.trim() : undefined,
      });
      return false;
    });
    // VMs and containers can resize RAM live, so each launch re-checks the total
    // the limits came from. A failed update is retried by the next launch.
    // An unreadable meminfo keeps the throttle, as before swap was checked.
    const readHasSwap = fileSystem.readFileString("/proc/meminfo").pipe(
      Effect.map((text) => /^SwapTotal:\s*0 kB$/m.exec(text) === null),
      Effect.orElseSucceed(() => true),
    );
    let appliedTotal: number | undefined;
    let appliedHasSwap: boolean | undefined;
    const memoryLimitsLock = yield* Semaphore.make(1);
    const applyMemoryLimits = memoryLimitsLock.withPermits(1)(
      Effect.gen(function* () {
        const total = totalMemoryBytes();
        const hasSwap = yield* readHasSwap;
        if (total === appliedTotal && hasSwap === appliedHasSwap) return;
        const limits = agentSliceMemoryLimits(total, hasSwap);
        const applied = yield* setProperties(AGENT_SLICE, [
          `MemoryHigh=${limits.high}`,
          `MemoryMax=${limits.max}`,
        ]);
        if (!applied) return;
        if (appliedTotal !== undefined) {
          yield* Effect.logInfo("Agent memory limits follow a memory change", {
            slice: AGENT_SLICE,
            previousTotal: appliedTotal,
            total,
            ...limits,
          });
        }
        appliedTotal = total;
        appliedHasSwap = hasSwap;
      }),
    );
    yield* Effect.all(
      [applyMemoryLimits, setProperties(AGENTS_PARENT_SLICE, AGENTS_PARENT_PROPERTIES)],
      { concurrency: 2, discard: true },
    );
    yield* Effect.logInfo("Agent scopes are on", {
      slice: AGENT_SLICE,
      ...agentSliceMemoryLimits(totalMemoryBytes(), yield* readHasSwap),
      oomPolicy: supportsOomPolicy,
    });
    return {
      systemdRun,
      systemctl,
      runtimeDir,
      supportsOomPolicy,
      applyMemoryLimits,
    };
  });

  const found = yield* findSystemd();
  // Layer acquisition is the startup barrier: recovery must not terminalize or
  // continue old runs while a previous server's providers can still execute.
  if (found !== undefined) yield* stopLeftoverAgents(found.systemctl);
  // Only launches and readings need the rest, so they wait for it instead of startup.
  // The layer owns the fiber: an interrupted waiter leaves it running for the others.
  const systemd =
    found === undefined
      ? Effect.undefined
      : Fiber.join(yield* setUpScopes(found).pipe(Effect.forkIn(layerScope)));

  // `shared` scopes serve other threads too: tracked only for OOM diagnosis on old systemd.
  interface TrackedScope {
    readonly unit: string;
    readonly shared: boolean;
    oomKilled: boolean;
    /** The agent itself, as opposed to its tools and the holder. */
    pid?: number;
    /** Kills counted while the agent was still alive, so a tool's. */
    toolOomKills: number;
    forceKilled: boolean;
    /** stop() has decided whether the agent's exit was an OOM kill. */
    diagnosed: boolean;
  }
  const scopeByThread = new Map<string, TrackedScope>();
  const findByUnit = (unit: string) =>
    [...scopeByThread].find(([, tracked]) => tracked.unit === unit);

  const readScope = Effect.fn("agentScope.readScope")(function* (systemctl: string, unit: string) {
    const shown = yield* run(systemctl, [
      "--user",
      "show",
      unit,
      "--property=LoadState,ActiveState,Result,OOMPolicy,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return undefined;
    const values = parseKeyValues(shown.value.stdout);
    const controlGroup = values.get("ControlGroup") ?? "";
    const memoryEvents = controlGroup ? yield* readCgroupFile(controlGroup, "memory.events") : "";
    const cgroupEvents = controlGroup ? yield* readCgroupFile(controlGroup, "cgroup.events") : "";
    const populated = parseCgroupCounter(cgroupEvents, "populated");
    return {
      loadState: values.get("LoadState") ?? "",
      activeState: values.get("ActiveState") ?? "",
      result: values.get("Result") ?? "",
      oomPolicy: values.get("OOMPolicy") ?? "",
      oomKills: parseCgroupCounter(memoryEvents, "oom_kill"),
      populated: populated === undefined ? undefined : populated === 1,
      controlGroup,
    } satisfies ScopeState;
  });

  const clearFailed = Effect.fn("agentScope.clearFailed")(function* (
    systemctl: string,
    unit: string,
  ) {
    for (let attempt = 0; attempt < CLEAR_FAILED_ATTEMPTS; attempt++) {
      const state = yield* readScope(systemctl, unit);
      if (state === undefined) return;
      if (state.activeState === "failed") {
        yield* run(systemctl, ["--user", "reset-failed", unit]);
        return;
      }
      if (state.activeState !== "deactivating") return;
      yield* Effect.sleep(CLEAR_FAILED_INTERVAL);
    }
  });

  const forget = (systemctl: string, unit: string) =>
    clearFailed(systemctl, unit).pipe(Effect.forkIn(layerScope), Effect.asVoid);

  const evictOldest = Effect.fn("agentScope.evictOldest")(function* (systemctl: string) {
    const oldest = scopeByThread.entries().next();
    if (oldest.done === true) return;
    const [threadId, tracked] = oldest.value;
    const state = yield* readScope(systemctl, tracked.unit);
    if (scopeByThread.get(threadId) !== tracked) return;
    scopeByThread.delete(threadId);
    const status = state === undefined ? "running" : classifyScope(state);
    if (status === "running" || status === "stopping") {
      scopeByThread.set(threadId, tracked);
      return;
    }
    yield* forget(systemctl, tracked.unit);
  });

  const track = Effect.fn("agentScope.track")(function* (
    systemctl: string,
    threadId: string,
    unit: string | undefined,
    shared = false,
  ) {
    const previous = scopeByThread.get(threadId);
    scopeByThread.delete(threadId);
    if (unit !== undefined) {
      scopeByThread.set(threadId, {
        unit,
        shared,
        oomKilled: false,
        toolOomKills: 0,
        forceKilled: false,
        diagnosed: false,
      });
    }
    if (previous !== undefined) yield* forget(systemctl, previous.unit);
    if (scopeByThread.size > MAX_TRACKED_THREADS) yield* evictOldest(systemctl);
  });

  /**
   * systemd-oomd kills a whole scope, and a continuing one then unloads as after anyone's
   * SIGKILL. Only the journal tells them apart, once the last process has exited.
   */
  const oomdKilled = Effect.fn("agentScope.oomdKilled")(function* (unit: string) {
    for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
      const logged = yield* run("journalctl", [
        "--user",
        `--user-unit=${unit}`,
        "--quiet",
        "--output=cat",
        "--lines=1",
        `MESSAGE_ID=${OOMD_KILL_MESSAGE_ID}`,
      ]);
      if (logged._tag === "None" || logged.value.code !== 0) return false;
      if (logged.value.stdout.trim().length > 0) return true;
      yield* Effect.sleep(STOPPING_POLL_INTERVAL);
    }
    return false;
  });

  /** Whether a continuing scope's agent still runs; undefined when that cannot be told. */
  const agentAlive = Effect.fn("agentScope.agentAlive")(function* (
    tracked: TrackedScope,
    state: ScopeState,
  ) {
    if (state.oomPolicy !== "continue" || tracked.pid === undefined) return undefined;
    const procs = yield* readCgroupFile(state.controlGroup, "cgroup.procs");
    const alive = procs.split("\n").includes(String(tracked.pid));
    if (alive) tracked.toolOomKills = state.oomKills ?? tracked.toolOomKills;
    return alive;
  });

  const markOomKilled = (threadId: string, tracked: TrackedScope) => {
    tracked.oomKilled = true;
    return Effect.logWarning("Agent scope was killed: out of memory", {
      threadId,
      unit: tracked.unit,
    });
  };

  const oomKilled: AgentScopeShape["oomKilled"] = Effect.fn("agentScope.oomKilled")(
    function* (threadId) {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return false;
      if (tracked.oomKilled) return true;
      const scope = yield* systemd;
      if (scope === undefined) return false;
      for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
        const state = yield* readScope(scope.systemctl, tracked.unit);
        const status = state === undefined ? undefined : classifyScope(state);
        const alive =
          state !== undefined && status === "running"
            ? yield* agentAlive(tracked, state)
            : undefined;
        // stop() may have diagnosed the exit during the reads above.
        if (tracked.oomKilled) return true;
        if (status === undefined) return false;
        // The agent is gone but stop() has yet to see its exit.
        const undiagnosed =
          scope.supportsOomPolicy && !tracked.diagnosed && (alive === false || status === "gone");
        if (status === "running" && !undiagnosed) return false;
        if (undiagnosed || status === "stopping") {
          yield* Effect.sleep(STOPPING_POLL_INTERVAL);
          continue;
        }
        yield* forget(scope.systemctl, tracked.unit);
        if (status === "gone") return false;
        yield* markOomKilled(threadId, tracked);
        return true;
      }
      return false;
    },
  );

  /** Succeeds with false when systemctl failed, so the scope may still be loaded. */
  const stopExited = Effect.fn("agentScope.stopExited")(function* (
    scope: { readonly systemctl: string; readonly supportsOomPolicy: boolean },
    unit: string,
    options: Parameters<AgentScopeShape["stop"]>[1],
  ) {
    const state = yield* readScope(scope.systemctl, unit);
    if (state === undefined) return false;
    const owner = findByUnit(unit);
    if (owner !== undefined && scope.supportsOomPolicy && !owner[1].diagnosed) {
      const [threadId, tracked] = owner;
      if (options?.sigkill === true && !tracked.forceKilled) {
        // memory.events names no victim: a kill counted since the agent was last seen
        // alive is taken for the agent's own.
        const kernelKilled =
          (yield* agentAlive(tracked, state)) === false &&
          (state.oomKills ?? 0) > tracked.toolOomKills;
        if (kernelKilled || (yield* oomdKilled(unit))) yield* markOomKilled(threadId, tracked);
      }
      tracked.diagnosed = true;
    }
    if (
      state.loadState !== "loaded" ||
      state.activeState !== "active" ||
      state.result === "oom-kill" ||
      state.populated === false
    )
      return true;
    // The kernel counts OOM kills before signaling the victim. Let OOMPolicy
    // record the result before a manual stop can overwrite it; an unreadable
    // counter cannot rule out that race. Older managers need us to stop it, and
    // a continuing scope records no OOM result: a tool's past kill stays counted.
    if (
      scope.supportsOomPolicy &&
      state.oomPolicy !== "continue" &&
      (state.oomKills === undefined || state.oomKills > 0)
    )
      return true;
    if (options?.stopDelay !== undefined) yield* Effect.sleep(options.stopDelay);
    const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
    // systemctl exits 5 for a unit that has unloaded since the read above.
    return stopped._tag === "Some" && (stopped.value.code === 0 || stopped.value.code === 5);
  });

  const readProcFile = (pid: number, file: string) =>
    fileSystem.readFileString(`/proc/${pid}/${file}`).pipe(Effect.orElseSucceed(() => ""));

  const readStats = (pids: ReadonlyArray<number>) =>
    Effect.forEach(
      pids,
      (pid) =>
        readProcFile(pid, "stat").pipe(Effect.map((raw) => [pid, parseProcessStat(raw)] as const)),
      { concurrency: PROC_READ_CONCURRENCY },
    );

  const detachedJobs = Effect.fn("agentScope.detachedJobs")(function* (
    unit: string,
    agentPid: number,
  ) {
    // The agent's own cgroup, which also tells a reused pid from the agent.
    const controlGroup = /^0::(.+)$/m.exec(yield* readProcFile(agentPid, "cgroup"))?.[1];
    if (controlGroup === undefined || path.basename(controlGroup) !== unit) return undefined;
    const scopePids = (yield* readCgroupFile(controlGroup, "cgroup.procs"))
      .split("\n")
      .flatMap((line) => (line.length === 0 ? [] : [Number(line)]));
    // T3 starts gateway MCP commands itself and moves them into the agent's scope, so a chain
    // that reaches this server is no job. A job whose shell exited is re-parented to init.
    const roots = new Set(process.pid > 1 ? [agentPid, process.pid] : [agentPid]);
    const stats = new Map(yield* readStats(scopePids));
    for (let round = 0; round < ANCESTOR_READ_ROUNDS; round++) {
      const unread = unreadAncestors(stats, roots);
      if (unread.length === 0) break;
      for (const [pid, stat] of yield* readStats(unread)) stats.set(pid, stat);
    }
    return yield* Effect.filter(
      detachedPids(scopePids, stats, roots),
      (pid) =>
        readProcFile(pid, "cmdline").pipe(
          Effect.map((commandLine) => !isCrashHandler(commandLine)),
        ),
      { concurrency: PROC_READ_CONCURRENCY },
    );
  });

  const jobProbes = makeJobProbes();
  const jobQuery = makeDetachedJobQuery({
    ownAgent: (threadId) => {
      const tracked = scopeByThread.get(threadId);
      return tracked === undefined || tracked.shared || tracked.pid === undefined
        ? undefined
        : { unit: tracked.unit, pid: tracked.pid };
    },
    detachedJobs: ({ unit, pid }) => detachedJobs(unit, pid),
    readThread: (pid) =>
      readProcFile(pid, "environ").pipe(
        Effect.map((environ) =>
          environ
            .split("\0")
            .find((entry) => entry.startsWith(THREAD_ENV_PREFIX))
            ?.slice(THREAD_ENV_PREFIX.length),
        ),
      ),
  });

  const stop: AgentScopeShape["stop"] = Effect.fn("AgentScope.stop")(function* (unit, options) {
    jobQuery.forget(unit);
    if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    if (yield* stopExited(scope, unit, options)) return;
    yield* Effect.logWarning("Could not stop an exited agent's scope; retrying", { unit });
    // Nothing else ends the holder before the next server start.
    yield* Effect.gen(function* () {
      for (let attempt = 0; attempt < STOP_RETRY_ATTEMPTS; attempt++) {
        yield* Effect.sleep(STOP_RETRY_INTERVAL);
        if (yield* stopExited(scope, unit, options)) return;
      }
      yield* Effect.logWarning("Gave up stopping an exited agent's scope", { unit });
    }).pipe(Effect.forkIn(layerScope));
  });

  const kill: AgentScopeShape["kill"] = Effect.fn("AgentScope.kill")(function* (threadId) {
    const tracked = scopeByThread.get(threadId);
    if (tracked === undefined || tracked.shared) return false;
    const scope = yield* systemd;
    if (scope === undefined) return false;
    const shown = yield* run(scope.systemctl, [
      "--user",
      "show",
      tracked.unit,
      "--property=ActiveState,ControlGroup",
    ]);
    if (shown._tag === "None" || shown.value.code !== 0) return false;
    const values = parseKeyValues(shown.value.stdout);
    if (values.get("ActiveState") !== "active") return false;
    tracked.forceKilled = true;
    const controlGroup = values.get("ControlGroup") ?? "";
    // cgroup.kill (Linux 5.14+) kills the whole tree at once; systemd's kill is the fallback.
    const killedByCgroup =
      controlGroup.length > 0 &&
      (yield* fileSystem
        .writeFileString(path.join("/sys/fs/cgroup", controlGroup, "cgroup.kill"), "1")
        .pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
    if (killedByCgroup) return true;
    const killed = yield* run(scope.systemctl, [
      "--user",
      "kill",
      "--signal=SIGKILL",
      tracked.unit,
    ]);
    return killed._tag === "Some" && killed.value.code === 0;
  });

  let sliceControlGroup: string | undefined;
  const controlGroups: AgentScopeShape["controlGroups"] = Effect.gen(function* () {
    const scope = yield* systemd;
    if (scope === undefined) return undefined;
    if (sliceControlGroup === undefined) {
      const shown = yield* run(scope.systemctl, [
        "--user",
        "show",
        AGENT_SLICE,
        "--property=ControlGroup",
      ]);
      const controlGroup =
        shown._tag === "Some" ? parseKeyValues(shown.value.stdout).get("ControlGroup") : undefined;
      // Empty until the first agent starts the slice.
      if (controlGroup === undefined || controlGroup.length === 0) return undefined;
      sliceControlGroup = controlGroup;
    }
    const ownedControlGroup = path.join(sliceControlGroup, ownedSlice);
    const entries = yield* fileSystem
      .readDirectory(path.join("/sys/fs/cgroup", ownedControlGroup))
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const threadByUnit = new Map(
      [...scopeByThread].flatMap(([threadId, tracked]) =>
        tracked.shared ? [] : [[tracked.unit, threadId] as const],
      ),
    );
    return {
      slice: sliceControlGroup,
      scopes: entries.flatMap((unit) => {
        const agent = /^t3code-(.+)-[0-9a-f]{8}\.scope$/.exec(unit)?.[1];
        return agent === undefined
          ? []
          : [{ path: path.join(ownedControlGroup, unit), threadId: threadByUnit.get(unit), agent }];
      }),
    } satisfies AgentControlGroups;
  });

  const clear: AgentScopeShape["clear"] = Effect.fn("agentScope.clear")(function* (threadId) {
    if (!scopeByThread.has(threadId)) return;
    const scope = yield* systemd;
    if (scope !== undefined) yield* track(scope.systemctl, threadId, undefined);
  });

  return {
    wrap: Effect.fn("AgentScope.wrap")(function* ({
      command,
      args,
      name,
      threadId,
      env,
      survivesRestart,
      shared,
    }) {
      const resolved = yield* resolve(command, env ?? hostEnvironment);
      if (resolved === null) return { command, args };
      const scope = yield* systemd;
      if (scope === undefined) return agentScopeCommand({ command: resolved, args, shell });
      yield* scope.applyMemoryLimits;
      const unit = unitName(name, "scope");
      // An agent outlives a tool's OOM kill. Terminals and preview browsers have no agent to spare.
      const continuing = scope.supportsOomPolicy && (shared === true || threadId !== undefined);
      // A continuing shared scope cannot attribute a tool's OOM to one thread.
      // Clear the launch thread's previous scope instead.
      const owned = threadId !== undefined && !(continuing && shared === true);
      if (threadId !== undefined)
        yield* track(scope.systemctl, threadId, owned ? unit : undefined, shared === true);
      const systemdScope: AgentSystemdScope = {
        systemdRun: scope.systemdRun,
        runtimeDir: scope.runtimeDir,
        slice: survivesRestart === true ? AGENT_SLICE : ownedSlice,
        unit,
        // Without an owning thread nothing reads the result, so let systemd
        // unload the unit even when it fails.
        options: [
          ...SCOPE_OPTIONS,
          ...(scope.supportsOomPolicy
            ? [`--property=OOMPolicy=${continuing ? "continue" : "stop"}`]
            : []),
          ...(owned ? [] : ["--collect"]),
        ],
      };
      return {
        ...agentScopeCommand({
          ...(owned && continuing
            ? { command: shell, args: ["-c", HOLD_SCRIPT, "t3-agent", anchor(resolved), ...args] }
            : { command: anchor(resolved), args }),
          scope: systemdScope,
          shell,
        }),
        unit,
      };
    }),
    oomKilled,
    stop,
    hold: (unit, pid) =>
      Effect.sync(() => {
        const owner = findByUnit(unit);
        if (owner !== undefined) owner[1].pid = pid;
        if (owner === undefined || owner[1].shared) jobQuery.holdShared({ unit, pid });
      }),
    kill,
    hasDetachedJob: jobProbes.withProbes(jobQuery.hasDetachedJob),
    watchJobs: jobProbes.watchJobs,
    share: jobQuery.share,
    controlGroups,
    clear,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provideMerge(ProviderProcesses.layer),
);
