// oxlint-disable effecttsgo/node-builtin-import -- unit names and RAM size come from the host.
import * as NodeCrypto from "node:crypto";

import {
  type AgentControlGroups,
  type AgentProcess,
  AgentScope,
  agentScopeCommand,
  type AgentScopeShape,
  type AgentSystemdScope,
} from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { type WindowsKillJob, windowsKillJob } from "./windowsJob.ts";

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

/** Pipes can close before systemd records oom-kill; continuing scopes never record one. */
function classifyScope(state: ScopeState): "oom-killed" | "gone" | "running" | "stopping" {
  if (state.result === "oom-kill") return "oom-killed";
  if (
    state.loadState !== "loaded" ||
    state.activeState === "inactive" ||
    state.activeState === "failed"
  ) {
    return "gone";
  }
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
// Under OOMPolicy=continue an emptied scope unloads with Result=success, losing memory.events.
// A detached holder with closed stdio keeps it alive until stop() reads the count and reaps it.
// System directories come first so a hung mount in inherited PATH cannot stall setsid/sleep.
const HOLD_SCRIPT = [
  "PATH=/usr/bin:/bin${PATH:+:$PATH} setsid sleep 2147483647 </dev/null >/dev/null 2>&1 &",
  'exec "$@"',
].join("\n");
const STOPPING_POLL_INTERVAL = "100 millis";
const STOPPING_POLL_ATTEMPTS = 20;
const CLEAR_FAILED_INTERVAL = "1 second";
const CLEAR_FAILED_ATTEMPTS = 120;
const MAX_TRACKED_THREADS = 500;
const MAX_PENDING_STOPS = 500;
const PENDING_STOP_RETRY_DELAYS = ["5 seconds", "15 seconds", "30 seconds"] as const;
const MAX_PENDING_STOP_ATTEMPTS = 5;

const unitName = (name: string, suffix: string) =>
  `t3code-${name}-${NodeCrypto.randomUUID().slice(0, 8)}.${suffix}`;

// A job is created only once the agent runs, so a unit that is never held costs nothing.
export function makeWindows(
  createJob: (pid: number) => WindowsKillJob | undefined = windowsKillJob,
): AgentScopeShape {
  const jobs = new Map<string, WindowsKillJob>();
  const stopsInFlight = new Map<string, Deferred.Deferred<void>>();
  const stopJob = (unit: string) => {
    const job = jobs.get(unit);
    jobs.delete(unit);
    job?.stop();
  };
  return {
    ...AgentScope.defaultValue(),
    wrap: ({ command, args, name }) =>
      Effect.sync(() => ({ command, args, unit: unitName(name, "job") })),
    hold: (unit, pid) =>
      Effect.sync(() => {
        const existing = jobs.get(unit);
        if (existing) {
          existing.add(pid);
          return;
        }
        const job = createJob(pid);
        if (job !== undefined) jobs.set(unit, job);
      }),
    windowsJobPids: (unit) => jobs.get(unit)?.pids() ?? [],
    stop: Effect.fn("AgentScope.stop")(function* (unit, options) {
      while (true) {
        const inFlight = stopsInFlight.get(unit);
        if (inFlight !== undefined) {
          yield* Deferred.await(inFlight);
          continue;
        }
        if (!jobs.has(unit)) return;
        if (options?.stopDelay === undefined) {
          stopJob(unit);
          return;
        }
        const stopDone = Deferred.makeUnsafe<void>();
        stopsInFlight.set(unit, stopDone);
        return yield* Effect.sleep(options.stopDelay).pipe(
          Effect.andThen(Effect.sync(() => stopJob(unit))),
          Effect.ensuring(
            Effect.sync(() => {
              if (stopsInFlight.get(unit) === stopDone) {
                stopsInFlight.delete(unit);
                Deferred.doneUnsafe(stopDone, Exit.void);
              }
            }),
          ),
        );
      }
    }),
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

  const systemd = yield* Effect.cached(
    Effect.gen(function* () {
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
      yield* stopLeftoverAgents(systemctl);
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
      yield* applyMemoryLimits;
      yield* setProperties(AGENTS_PARENT_SLICE, AGENTS_PARENT_PROPERTIES);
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
    }),
  );

  // Layer acquisition is the startup barrier: recovery must not terminalize or
  // continue old runs while a previous server's providers can still execute.
  yield* systemd;

  // `shared` scopes serve other threads too: tracked only for OOM diagnosis on old systemd.
  // `pid` is the agent at the scope's root; `oomKillsSeen` counts kills seen while it ran.
  interface TrackedScope {
    readonly unit: string;
    readonly shared: boolean;
    oomKilled: boolean;
    pid?: number;
    oomKillsSeen?: number;
    forceKilled?: boolean;
    stopChecked?: boolean;
    diagnosisInFlight?: Deferred.Deferred<void> | undefined;
    stopInFlight?: Deferred.Deferred<void> | undefined;
  }
  interface UnitRecord {
    readonly threadId: string;
    readonly tracked: TrackedScope;
  }
  interface PendingStop {
    attempts: number;
  }
  const scopeByThread = new Map<string, TrackedScope>();
  // Keeps owned units addressable after clear/replace until their exit stop() completes.
  const unitRecords = new Map<string, UnitRecord>();
  // Maps unit -> retry state so background retries never block launch/clear.
  const pendingStops = new Map<string, PendingStop>();
  let retryFiberActive = false;

  const findByUnit = (unit: string) =>
    [...scopeByThread].find(([, tracked]) => tracked.unit === unit);

  // systemd exits 5 when the unit is already unloaded ("not loaded").
  const isStopComplete = (code: number | null) => code === 0 || code === 5;

  const finishUnit = (unit: string) => {
    pendingStops.delete(unit);
    unitRecords.delete(unit);
  };

  const trackUnitRecord = (unit: string, record: UnitRecord) => {
    unitRecords.delete(unit);
    unitRecords.set(unit, record);
    if (unitRecords.size <= MAX_TRACKED_THREADS) return;
    for (const key of unitRecords.keys()) {
      if (unitRecords.size <= MAX_TRACKED_THREADS) break;
      if (pendingStops.has(key)) continue;
      unitRecords.delete(key);
    }
  };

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

  const forget = Effect.fn("agentScope.forget")(function* (systemctl: string, unit: string) {
    if (pendingStops.has(unit)) yield* schedulePendingStopRetry(systemctl);
    yield* clearFailed(systemctl, unit).pipe(Effect.forkIn(layerScope));
  });

  const evictOldest = Effect.fn("agentScope.evictOldest")(function* (systemctl: string) {
    const oldest = scopeByThread.entries().next();
    if (oldest.done === true) return;
    const [threadId, tracked] = oldest.value;
    const state = yield* readScope(systemctl, tracked.unit);
    if (scopeByThread.get(threadId) !== tracked) return;
    scopeByThread.delete(threadId);
    const mustStop = pendingStops.has(tracked.unit);
    const status = state === undefined ? "running" : classifyScope(state);
    if (!mustStop && (status === "running" || status === "stopping")) {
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
      const tracked: TrackedScope = { unit, oomKilled: false, shared };
      scopeByThread.set(threadId, tracked);
      if (!shared) trackUnitRecord(unit, { threadId, tracked });
    }
    if (previous !== undefined) yield* forget(systemctl, previous.unit);
    if (pendingStops.size > 0) yield* schedulePendingStopRetry(systemctl);
    if (scopeByThread.size > MAX_TRACKED_THREADS) yield* evictOldest(systemctl);
  });

  // Records `oomKillsSeen` when the registered root PID is confirmed alive in `cgroup.procs`.
  // Returns `true` if alive, `false` if absent, and `undefined` if unreadable or not applicable.
  const recordLiveOomKills = Effect.fn("agentScope.recordLiveOomKills")(function* (
    tracked: TrackedScope,
    state: ScopeState,
  ) {
    if (
      state.oomPolicy !== "continue" ||
      state.oomKills === undefined ||
      tracked.pid === undefined
    ) {
      return undefined;
    }
    const procs = yield* readCgroupFile(state.controlGroup, "cgroup.procs");
    if (procs.trim().length === 0) return undefined;
    if (procs.split("\n").includes(String(tracked.pid))) {
      tracked.oomKillsSeen = state.oomKills;
      return true;
    }
    return false;
  });

  // A continuing scope records no OOM result. Only a kill counted after a registered
  // root agent exited with SIGKILL (and not via T3 teardown or Force stop) is attributed.
  // Boundary: cgroup v2 `memory.events` has no victim PID, so an external `kill -9` after
  // an unobserved tool OOM in the same session cannot be distinguished from a root OOM.
  const rootOomKilled = Effect.fn("agentScope.rootOomKilled")(function* (
    tracked: TrackedScope,
    state: ScopeState,
  ) {
    if (tracked.forceKilled === true || state.oomKills === undefined) return false;
    const alive = yield* recordLiveOomKills(tracked, state);
    if (alive !== false) return false;
    return state.oomKills > (tracked.oomKillsSeen ?? 0);
  });

  const markOomKilled = (threadId: string, tracked: TrackedScope) => {
    tracked.oomKilled = true;
    return Effect.logWarning("Agent scope was killed: out of memory", {
      threadId,
      unit: tracked.unit,
    });
  };

  const awaitDiagnosisInFlight = (tracked: TrackedScope) =>
    tracked.diagnosisInFlight === undefined
      ? Effect.void
      : Deferred.await(tracked.diagnosisInFlight).pipe(
          Effect.timeoutOption("5 seconds"),
          Effect.asVoid,
        );

  const retryUnitStop = Effect.fn("agentScope.retryUnitStop")(function* (
    systemctl: string,
    unit: string,
  ) {
    const entry = pendingStops.get(unit);
    if (entry === undefined) return;
    const stopped = yield* run(systemctl, ["--user", "stop", "--no-block", unit]);
    if (pendingStops.get(unit) !== entry) return;
    if (stopped._tag === "Some" && isStopComplete(stopped.value.code)) {
      finishUnit(unit);
      return;
    }
    entry.attempts += 1;
    if (entry.attempts >= MAX_PENDING_STOP_ATTEMPTS) {
      finishUnit(unit);
      yield* Effect.logWarning("Giving up on retrying stop for an exited agent's scope", {
        unit,
        attempts: entry.attempts,
        exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
      });
      return;
    }
    yield* Effect.logWarning("Could not retry stopping an exited agent's scope", {
      unit,
      attempts: entry.attempts,
      exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
    });
  });

  const retryPendingStops = Effect.fn("agentScope.retryPendingStops")(function* (
    systemctl: string,
  ) {
    for (const unit of Array.from(pendingStops.keys())) {
      yield* retryUnitStop(systemctl, unit);
    }
  });

  const schedulePendingStopRetry = (systemctl: string): Effect.Effect<void> => {
    if (retryFiberActive || pendingStops.size === 0) return Effect.void;
    retryFiberActive = true;
    const loop = Effect.gen(function* () {
      let pass = 0;
      while (pendingStops.size > 0) {
        const delay =
          PENDING_STOP_RETRY_DELAYS[Math.min(pass, PENDING_STOP_RETRY_DELAYS.length - 1)] ??
          "30 seconds";
        yield* Effect.sleep(delay);
        pass += 1;
        yield* retryPendingStops(systemctl);
      }
    }).pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          retryFiberActive = false;
          if (pendingStops.size === 0) return Effect.void;
          if (Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)) return Effect.void;
          return schedulePendingStopRetry(systemctl);
        }),
      ),
    );
    return loop.pipe(Effect.forkIn(layerScope), Effect.asVoid);
  };

  const markPendingStop = Effect.fn("agentScope.markPendingStop")(function* (
    systemctl: string,
    unit: string,
  ) {
    const existing = pendingStops.get(unit);
    const next: PendingStop = { attempts: existing?.attempts ?? 0 };
    pendingStops.delete(unit);
    pendingStops.set(unit, next);
    while (pendingStops.size > MAX_PENDING_STOPS) {
      const oldest = pendingStops.keys().next();
      if (oldest.done === true) break;
      pendingStops.delete(oldest.value);
      unitRecords.delete(oldest.value);
      yield* Effect.logWarning("Dropping oldest pending agent scope stop retry", {
        unit: oldest.value,
      });
    }
    yield* schedulePendingStopRetry(systemctl);
  });

  const oomKilled: AgentScopeShape["oomKilled"] = Effect.fn("agentScope.oomKilled")(
    function* (threadId) {
      const tracked = scopeByThread.get(threadId);
      if (tracked === undefined) return false;
      yield* awaitDiagnosisInFlight(tracked);
      if (tracked.oomKilled) return true;
      const scope = yield* systemd;
      if (scope === undefined) return false;
      for (let attempt = 0; attempt < STOPPING_POLL_ATTEMPTS; attempt++) {
        const state = yield* readScope(scope.systemctl, tracked.unit);
        yield* awaitDiagnosisInFlight(tracked);
        if (tracked.oomKilled) return true;
        if (state === undefined) return false;
        const status = classifyScope(state);
        if (status === "running") {
          const alive = yield* recordLiveOomKills(tracked, state);
          yield* awaitDiagnosisInFlight(tracked);
          if (tracked.oomKilled) return true;
          if (alive === false && tracked.stopChecked !== true) {
            yield* Effect.sleep(STOPPING_POLL_INTERVAL);
            continue;
          }
          return false;
        }
        if (status === "stopping") {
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

  const stop: AgentScopeShape["stop"] = Effect.fn("AgentScope.stop")(function* (unit, options) {
    if (!unit.startsWith("t3code-") || !unit.endsWith(".scope")) return;
    const record = unitRecords.get(unit);
    const activeOwner = findByUnit(unit);
    const owner =
      record ??
      (activeOwner === undefined
        ? undefined
        : { threadId: activeOwner[0], tracked: activeOwner[1] });
    if (owner !== undefined && options?.pid !== undefined && owner.tracked.pid === undefined) {
      owner.tracked.pid = options.pid;
      owner.tracked.oomKillsSeen ??= 0;
    }
    if (owner !== undefined && owner.tracked.stopInFlight !== undefined) {
      yield* Deferred.await(owner.tracked.stopInFlight);
      return;
    }
    const diagnosisDone = owner === undefined ? undefined : Deferred.makeUnsafe<void>();
    const stopDone = owner === undefined ? undefined : Deferred.makeUnsafe<void>();
    if (owner !== undefined) {
      owner.tracked.diagnosisInFlight = diagnosisDone;
      owner.tracked.stopInFlight = stopDone;
    }
    const finishDiagnosis = () => {
      if (
        diagnosisDone !== undefined &&
        owner !== undefined &&
        owner.tracked.diagnosisInFlight === diagnosisDone
      ) {
        owner.tracked.diagnosisInFlight = undefined;
        Deferred.doneUnsafe(diagnosisDone, Exit.void);
      }
    };
    return yield* Effect.gen(function* () {
      const scope = yield* systemd;
      if (scope === undefined) return;
      const state = yield* readScope(scope.systemctl, unit);
      if (state === undefined) {
        if (owner !== undefined && !owner.tracked.shared) {
          yield* markPendingStop(scope.systemctl, unit);
          yield* Effect.logWarning("Could not inspect an exited agent's scope to stop it", {
            unit,
          });
        }
        return;
      }
      pendingStops.delete(unit);
      if (
        state.loadState !== "loaded" ||
        state.activeState !== "active" ||
        state.result === "oom-kill" ||
        state.populated === false
      ) {
        unitRecords.delete(unit);
        return;
      }
      // Reaping removes the evidence, so diagnose a SIGKILLed root agent's OOM kill first.
      if (
        owner !== undefined &&
        !owner.tracked.oomKilled &&
        options?.sigkill === true &&
        (yield* rootOomKilled(owner.tracked, state))
      ) {
        yield* markOomKilled(owner.threadId, owner.tracked);
      }
      // For legacy OOMPolicy=stop scopes, the kernel counts OOM kills before signaling
      // the victim: let systemd record oom-kill before a manual stop can overwrite it.
      // Continuing scopes record no OOM result and keep past tool kills counted, so stop
      // them (and older managers without OOMPolicy) to reap lingering descendants.
      if (
        scope.supportsOomPolicy &&
        state.oomPolicy !== "continue" &&
        (state.oomKills === undefined || state.oomKills > 0)
      ) {
        if (owner !== undefined) owner.tracked.stopChecked = true;
        unitRecords.delete(unit);
        return;
      }
      if (owner !== undefined) owner.tracked.stopChecked = true;
      // Release oomKilled() before sleeping while keeping stopInFlight held across stopDelay.
      if (options?.stopDelay !== undefined) {
        finishDiagnosis();
        yield* Effect.sleep(options.stopDelay);
      }
      const stopped = yield* run(scope.systemctl, ["--user", "stop", "--no-block", unit]);
      if (stopped._tag === "None" || !isStopComplete(stopped.value.code)) {
        if (owner !== undefined && !owner.tracked.shared) {
          yield* markPendingStop(scope.systemctl, unit);
        }
        yield* Effect.logWarning("Could not stop an exited agent's scope", {
          unit,
          exitCode: stopped._tag === "Some" ? stopped.value.code : undefined,
        });
        return;
      }
      unitRecords.delete(unit);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          finishDiagnosis();
          if (
            stopDone !== undefined &&
            owner !== undefined &&
            owner.tracked.stopInFlight === stopDone
          ) {
            owner.tracked.stopInFlight = undefined;
            Deferred.doneUnsafe(stopDone, Exit.void);
          }
        }),
      ),
    );
  });

  const kill: AgentScopeShape["kill"] = Effect.fn("AgentScope.kill")(function* (threadId) {
    const tracked = scopeByThread.get(threadId);
    if (tracked === undefined || tracked.shared) return false;
    const previousForceKilled = tracked.forceKilled === true;
    tracked.forceKilled = true;
    let killed = false;
    return yield* Effect.gen(function* () {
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
      if (killedByCgroup) {
        killed = true;
        return true;
      }
      const result = yield* run(scope.systemctl, [
        "--user",
        "kill",
        "--signal=SIGKILL",
        tracked.unit,
      ]);
      killed = result._tag === "Some" && result.value.code === 0;
      return killed;
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (!killed) tracked.forceKilled = previousForceKilled;
        }),
      ),
    );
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
    if (!scopeByThread.has(threadId) && pendingStops.size === 0) return;
    const scope = yield* systemd;
    if (scope === undefined) return;
    if (scopeByThread.has(threadId)) yield* track(scope.systemctl, threadId, undefined);
    else yield* schedulePendingStopRetry(scope.systemctl);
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
      // A shared scope serves other threads: on systemd 253+ it is neither force-stopped
      // nor reported for its launch thread, which only clears its previous scope.
      // Unowned non-shared scopes (terminals, preview browsers) keep OOMPolicy=stop.
      const continuing = (shared === true || threadId !== undefined) && scope.supportsOomPolicy;
      const owned = threadId !== undefined && !(shared === true && scope.supportsOomPolicy);
      const held = owned && scope.supportsOomPolicy && survivesRestart !== true;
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
          ...(held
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
        const record = unitRecords.get(unit);
        if (record !== undefined) {
          record.tracked.pid = pid;
          record.tracked.oomKillsSeen ??= 0;
        }
      }),
    kill,
    controlGroups,
    clear,
  } satisfies AgentScopeShape;
});

export const layer = Layer.effect(AgentScope, make).pipe(
  Layer.provide(ProcessRunner.layer),
  Layer.provideMerge(ProviderProcesses.layer),
);
