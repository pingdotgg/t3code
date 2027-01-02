// oxlint-disable effecttsgo/node-builtin-import -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import {
  isMacApp,
  macTreesStartedSince,
  make,
  ownedAgentSlice,
  selectMacJobs,
} from "./agentScope.ts";
import { parseMacProcessLaunch } from "./macProcessEnvironment.ts";

const GiB = 1024 ** 3;

interface FakeUnit {
  activeState: string;
  result: string;
  loadState?: string;
  oomPolicy?: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly systemUnits: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    /** The calls that have exited. */
    readonly completed: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    /** Verbs systemctl is still waiting on when its timeout ends. */
    readonly timingOutVerbs: Set<string>;
    /** Units the journal records as killed by systemd-oomd. */
    readonly oomdKills: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly memory: { total: number; freeSwapKb: number };
    /** Runs inside each successful set-property on the shared slice, before it takes effect. */
    readonly onSetLimits: { current: Effect.Effect<void> };
    /** A second server of the same user. */
    readonly startAnother: Effect.Effect<Effect.Success<typeof make>>;
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    leftovers = false,
    liveOwner = false,
    userUnits,
    systemUnits: initialSystemUnits,
    slow = false,
  }: {
    readonly oomPolicy?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
    readonly userUnits?: ReadonlyArray<readonly [string, FakeUnit]>;
    readonly systemUnits?: ReadonlyArray<readonly [string, FakeUnit]>;
    /** Every systemd call takes a second on the test clock, which runs alongside `body`. */
    readonly slow?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>(userUnits);
    const systemUnits = new Map<string, FakeUnit>(initialSystemUnits);
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
    const completed: Array<ReadonlyArray<string>> = [];
    const firstCall = yield* Deferred.make<void>();
    const timingOutVerbs = new Set<string>();
    let bodyDone = false;
    const oomdKills = new Set<string>();
    let memoryHighDropIn = "";
    const onSetLimits = { current: Effect.void };
    const memory = { total: 16 * GiB, freeSwapKb: 2 * 1024 ** 2 };
    const output = (stdout: string, code = 0): ProcessRunner.ProcessRunOutput => ({
      stdout,
      stderr: "",
      code: ChildProcessSpawner.ExitCode(code),
      timedOut: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutInvalidUtf8: false,
      stderrInvalidUtf8: false,
    });
    const runner = ProcessRunner.ProcessRunner.of({
      run: ({ command, args }) =>
        Effect.gen(function* () {
          calls.push(args);
          if (timingOutVerbs.has(args[1]!)) {
            return yield* new ProcessRunner.ProcessTimeoutError({
              command,
              argumentCount: args.length,
              timeoutMs: 0,
            });
          }
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [manager, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (verb?.startsWith("--user-unit=")) {
            return output(oomdKills.has(verb.slice("--user-unit=".length)) ? "killed\n" : "");
          }
          if (verb === "set-property" && args[3] === "app-t3code-agents.slice") {
            yield* onSetLimits.current;
            memoryHighDropIn = `[Slice]\n${args[4]}\n`;
          }
          if (verb === "reset-failed" && manager === "--user") units.delete(unit);
          if (verb !== "show") return output("");
          const state =
            manager === "--user"
              ? units.get(unit)
              : manager === "--system"
                ? systemUnits.get(unit)
                : undefined;
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=${state.loadState ?? "loaded"}\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }).pipe(
          Effect.tap(() => Deferred.succeed(firstCall, undefined)),
          Effect.tap(() => (slow && !bodyDone ? Effect.sleep("1 second") : Effect.void)),
          Effect.tap(() => Effect.sync(() => completed.push(args))),
        ),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const acquire = make.pipe(
      Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: liveOwner }),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.TotalMemoryBytes, () => memory.total),
      Effect.provideService(HostProcess.Environment, {
        PATH: bin,
        XDG_RUNTIME_DIR: "/run/user/1",
      }),
      Effect.provideService(FileSystem.FileSystem, {
        ...fileSystem,
        // Synchronous, so TestClock.adjust runs a stop from its sleep to its next one.
        readFileString: (path) =>
          Effect.sync(() => {
            if (path === "/proc/meminfo") {
              return `MemTotal:       16384 kB\nSwapTotal:      2097152 kB\nSwapFree:       ${memory.freeSwapKb} kB\n`;
            }
            if (path.endsWith("/app-t3code-agents.slice.d/50-MemoryHigh.conf")) {
              return memoryHighDropIn;
            }
            const target = path.replace("/sys/fs/cgroup", cgroupRoot);
            return NodeFS.existsSync(target) ? NodeFS.readFileSync(target, "utf8") : "";
          }),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    const startAnother = acquire.pipe(
      Effect.provideContext(yield* Effect.context<Effect.Services<typeof acquire>>()),
    );
    const running = acquire.pipe(
      Effect.flatMap((scope) =>
        body({
          scope,
          units,
          systemUnits,
          calls,
          completed,
          failingVerbs,
          timingOutVerbs,
          oomdKills,
          stateDir,
          cgroupRoot,
          memory,
          onSetLimits,
          startAnother,
        }),
      ),
      // The layer closes after the test clock has stopped advancing.
      Effect.ensuring(Effect.sync(() => (bodyDone = true))),
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
    if (!slow) return yield* running;
    const fiber = yield* Effect.forkChild(running);
    yield* Deferred.await(firstCall);
    yield* TestClock.adjust("1 minute");
    return yield* Fiber.join(fiber);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

/** Reports an exit no journal record explains, so stop() looks for one until it gives up. */
const stopUnexplained = Effect.fnUntraced(function* (
  scope: Effect.Success<typeof make>,
  unit: string,
) {
  const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
  yield* TestClock.adjust("2 seconds");
  yield* Fiber.join(stopping);
});

const unitOf = (launch: Pick<ChildProcess.StandardCommand, "args">) =>
  launch.args
    .map(String)
    .find((arg) => arg.startsWith("--unit="))
    ?.slice("--unit=".length) ?? "";

const sliceOf = (launch: { readonly args: ReadonlyArray<string> }) =>
  launch.args.find((arg) => arg.startsWith("--slice="))?.slice("--slice=".length) ?? "";

/** An active scope as systemd and the kernel report it, with the agent itself gone. */
const exitedAgent = (
  units: Map<string, FakeUnit>,
  cgroupRoot: string,
  unit: string,
  {
    populated,
    oomKills,
    oomPolicy = "stop",
    procs = [],
  }: {
    readonly populated: boolean;
    readonly oomKills: number | undefined;
    readonly oomPolicy?: string;
    readonly procs?: ReadonlyArray<number>;
  },
) => {
  const controlGroup = `/${unit}`;
  NodeFS.mkdirSync(NodePath.join(cgroupRoot, controlGroup), { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.events"),
    `populated ${populated ? 1 : 0}\nfrozen 0\n`,
  );
  NodeFS.writeFileSync(
    NodePath.join(cgroupRoot, controlGroup, "cgroup.procs"),
    procs.map((pid) => `${pid}\n`).join(""),
  );
  // An undefined count leaves memory.events unreadable.
  if (oomKills !== undefined) {
    NodeFS.writeFileSync(
      NodePath.join(cgroupRoot, controlGroup, "memory.events"),
      `low 0\nhigh 0\nmax 0\noom ${oomKills}\noom_kill ${oomKills}\noom_group_kill 0\n`,
    );
  }
  units.set(unit, { activeState: "active", result: "success", oomPolicy, controlGroup });
};

const stopsOf = (calls: ReadonlyArray<ReadonlyArray<string>>) =>
  calls.filter(([, verb]) => verb === "stop");
const launchCodex = (
  scope: Effect.Success<typeof make>,
  threadId: string,
  env?: NodeJS.ProcessEnv,
) =>
  makeCodexAppServerSpawnCommand({ command: "agent", args: ["app-server"], threadId, env }).pipe(
    Effect.provideService(AgentScope, scope),
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.map(({ command }) => {
      assert(ChildProcess.isStandardCommand(command));
      return command;
    }),
  );

describe("AgentScope service", () => {
  it.effect("labels a thread from its newest scope until its next session clears it", () =>
    withFakeSystemd(({ scope, units }) =>
      Effect.gen(function* () {
        const first = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(first), { activeState: "failed", result: "oom-kill" });
        const second = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        units.set(unitOf(second), { activeState: "active", result: "success" });
        expect(yield* scope.oomKilled("a")).toBe(false);

        units.set(unitOf(second), { activeState: "failed", result: "oom-kill" });
        expect(yield* scope.oomKilled("a")).toBe(true);
        units.delete(unitOf(second));
        expect(yield* scope.oomKilled("a")).toBe(true);

        yield* scope.clear("a");
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect(
    "keeps shared Codex scopes running without attributing their OOM to the launch thread",
    () =>
      withFakeSystemd(({ scope, units, calls }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(agent.args).toContain("--property=OOMPolicy=continue");
          expect(agent.args).not.toContain("--property=ManagedOOMPreference=avoid");
          units.set(unitOf(agent), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(true);

          const executable = String(agent.args.at(-1));
          const codex = yield* launchCodex(scope, "a", {
            PATH: NodePath.relative(process.cwd(), NodePath.dirname(executable)),
          });
          // Anchored to the cwd for systemd-run, with its ".." kept; it names the same file.
          const anchored = String(codex.args.at(-2));
          expect(NodePath.isAbsolute(anchored)).toBe(true);
          expect(NodePath.resolve(anchored)).toBe(executable);
          expect(codex.args).toContain("--property=OOMPolicy=continue");
          expect(codex.args).not.toContain("--property=OOMPolicy=stop");
          expect(codex.args).toContain("--property=ManagedOOMPreference=avoid");
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          units.set(unitOf(codex), { activeState: "active", result: "success" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          units.set(unitOf(codex), { activeState: "failed", result: "oom-kill" });
          expect(yield* scope.oomKilled("a")).toBe(false);
          expect(
            calls.filter(([, verb, unit]) => verb === "show" && unit === unitOf(codex)),
          ).toEqual([]);
        }),
      ),
  );

  it.effect("labels a continuing scope only for the agent's own OOM kill", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const agentPid = 100;
        const launch = Effect.fnUntraced(function* (threadId: string) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, agentPid);
          const observe = (oomKills: number, procs: ReadonlyArray<number>) =>
            exitedAgent(units, cgroupRoot, unit, {
              populated: true,
              oomPolicy: "continue",
              oomKills,
              procs,
            });
          return { unit, observe };
        });

        // A tool's kill was counted while the agent lived; only the next one is the agent's.
        const own = yield* launch("own");
        own.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("own")).toBe(false);
        own.observe(2, [200]);
        yield* scope.stop(own.unit, { sigkill: true });
        expect(yield* scope.oomKilled("own")).toBe(true);

        const tool = yield* launch("tool");
        tool.observe(1, [agentPid, 200]);
        expect(yield* scope.oomKilled("tool")).toBe(false);
        tool.observe(1, [200]);
        yield* stopUnexplained(scope, tool.unit);
        expect(yield* scope.oomKilled("tool")).toBe(false);

        // The same count after an exit that no unexpected SIGKILL caused.
        const exited = yield* launch("exited");
        exited.observe(1, [200]);
        yield* scope.stop(exited.unit, { sigkill: false });
        expect(yield* scope.oomKilled("exited")).toBe(false);

        const forced = yield* launch("forced");
        forced.observe(1, [agentPid, 200]);
        expect(yield* scope.kill("forced")).toBe(true);
        forced.observe(1, [200]);
        yield* scope.stop(forced.unit, { sigkill: true });
        expect(yield* scope.oomKilled("forced")).toBe(false);

        // Someone's kill -9 of the agent, with nothing OOM-killed.
        const single = yield* launch("single");
        single.observe(0, [200]);
        yield* stopUnexplained(scope, single.unit);
        expect(yield* scope.oomKilled("single")).toBe(false);
      }),
    ),
  );

  it.effect("labels a whole-scope kill only when the journal blames systemd-oomd", () =>
    withFakeSystemd(({ scope, oomdKills }) =>
      Effect.gen(function* () {
        // Both units have unloaded as a success by the time the turn fails.
        const killScope = Effect.fnUntraced(function* (threadId: string, byOomd: boolean) {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId }),
          );
          yield* scope.hold(unit, 100);
          const labeled = yield* Effect.forkChild(scope.oomKilled(threadId));
          const stopping = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
          yield* TestClock.adjust("100 millis");
          // The record follows the exit of the scope's last process.
          if (byOomd) oomdKills.add(unit);
          yield* TestClock.adjust("2 seconds");
          yield* Fiber.join(stopping);
          return yield* Fiber.join(labeled);
        });
        expect(yield* killScope("oomd", true)).toBe(true);
        expect(yield* killScope("manual", false)).toBe(false);
      }),
    ),
  );

  it.effect("labels an OOM kill whose exit arrives late, before the delayed stop", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        yield* scope.hold(unit, 100);
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 1,
          procs: [200],
        });
        // The turn fails on the closed pipe before the exit reaches stop().
        const labeled = yield* Effect.forkChild(scope.oomKilled("a"));
        yield* TestClock.adjust("100 millis");
        yield* Effect.forkChild(scope.stop(unit, { sigkill: true, stopDelay: "2 seconds" }));
        yield* TestClock.adjust("100 millis");
        expect(yield* Fiber.join(labeled)).toBe(true);
        expect(stopsOf(calls)).toEqual([]);
        yield* TestClock.adjust("2 seconds");
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
      }),
    ),
  );

  it.effect("retries a stop systemctl failed, which would leave the holder running", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot, failingVerbs }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 0,
          procs: [200],
        });
        failingVerbs.add("show");
        yield* scope.stop(unit);
        // The thread's next session does not end the retries.
        yield* scope.clear("a");
        failingVerbs.delete("show");
        failingVerbs.add("stop");
        yield* TestClock.adjust("5 seconds");
        expect(stopsOf(calls)).toHaveLength(1);
        failingVerbs.delete("stop");
        yield* TestClock.adjust("5 seconds");
        yield* TestClock.adjust("1 minute");
        expect(stopsOf(calls)).toHaveLength(2);
      }),
    ),
  );

  it.effect.each([{ oomPolicy: true }, { oomPolicy: false }])(
    "Force stop kills a thread's own scope but never a shared Codex scope (OOM policy $oomPolicy)",
    ({ oomPolicy }) =>
      withFakeSystemd(
        ({ scope, units, calls, cgroupRoot }) =>
          Effect.gen(function* () {
            const agent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "t",
              threadId: "a",
            });
            exitedAgent(units, cgroupRoot, unitOf(agent), { populated: true, oomKills: 0 });
            const codex = yield* launchCodex(scope, "b");
            exitedAgent(units, cgroupRoot, unitOf(codex), { populated: true, oomKills: 0 });

            expect(yield* scope.kill("a")).toBe(true);
            expect(
              NodeFS.readFileSync(NodePath.join(cgroupRoot, unitOf(agent), "cgroup.kill"), "utf8"),
            ).toBe("1");
            expect(yield* scope.kill("b")).toBe(false);
            expect(NodeFS.existsSync(NodePath.join(cgroupRoot, unitOf(codex), "cgroup.kill"))).toBe(
              false,
            );
            expect(calls.filter(([, verb]) => verb === "kill")).toEqual([]);
          }),
        { oomPolicy },
      ),
  );

  it.effect("follows a live memory or swap change at the next launch", () =>
    withFakeSystemd(({ scope, calls, failingVerbs, memory, onSetLimits }) =>
      Effect.gen(function* () {
        const launch = scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const memoryLimits = () =>
          calls
            .filter(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
        yield* launch;
        yield* launch;
        expect(memoryLimits()).toEqual([[`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`]]);

        // A VM balloon or `pct set --memory` grows RAM while the server keeps running.
        memory.total = 22 * GiB;
        failingVerbs.add("set-property");
        yield* launch;
        yield* launch;
        failingVerbs.delete("set-property");
        yield* launch;
        yield* launch;
        const grown = [`MemoryHigh=${16 * GiB}`, `MemoryMax=${18 * GiB}`];
        expect(memoryLimits()).toEqual([
          [`MemoryHigh=${10 * GiB}`, `MemoryMax=${12 * GiB}`],
          grown,
          grown,
          grown,
        ]);

        // Without free swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.freeSwapKb = 124;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);

        memory.freeSwapKb = 1024 ** 2;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(grown);

        // A launch under the old MemoryMax could be OOM-killed, so it waits for the new one.
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        onSetLimits.current = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        memory.total = 30 * GiB;
        const waiting = yield* Effect.forkChild(launch);
        yield* Deferred.await(entered);
        yield* Effect.yieldNow;
        expect(waiting.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(waiting);
      }),
    ),
  );

  it.effect("corrects a limit another server set on the shared slice", () =>
    withFakeSystemd(({ scope, calls, memory, startAnother }) =>
      Effect.gen(function* () {
        const launch = { command: "agent", args: [], name: "t", threadId: "a" };
        const lastHigh = () =>
          calls
            .findLast(
              ([, verb, , slice]) => verb === "set-property" && slice === "app-t3code-agents.slice",
            )
            ?.at(4);
        const other = yield* startAnother;
        yield* other.wrap(launch);

        memory.freeSwapKb = 0;
        yield* scope.wrap(launch);
        expect(lastHigh()).toBe("MemoryHigh=infinity");

        // The other server saw free swap before and sees it again now.
        memory.freeSwapKb = 1024 ** 2;
        yield* other.wrap(launch);
        expect(lastHigh()).toBe(`MemoryHigh=${10 * GiB}`);

        // This server last saw full swap and sees it again now.
        memory.freeSwapKb = 0;
        yield* scope.wrap(launch);
        expect(lastHigh()).toBe("MemoryHigh=infinity");
      }),
    ),
  );

  // A VM image's limit on user.slice, or a container's at its cgroup namespace root.
  it.effect.each(["user.slice", ""])(
    "treats swap a parent cgroup forbids as no swap (memory.swap.max 0 at /%s)",
    (forbidding) =>
      withFakeSystemd(({ scope, calls, units, cgroupRoot }) =>
        Effect.gen(function* () {
          const slice =
            "/user.slice/user-1.slice/user@1.service/app.slice/app-t3code.slice/app-t3code-agents.slice";
          NodeFS.mkdirSync(NodePath.join(cgroupRoot, slice), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(cgroupRoot, slice, "memory.swap.max"), "max\n");
          NodeFS.writeFileSync(NodePath.join(cgroupRoot, forbidding, "memory.swap.max"), "0\n");
          units.set("app-t3code-agents.slice", {
            activeState: "active",
            result: "success",
            controlGroup: slice,
          });
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          const memoryLimits = calls
            .filter(
              ([, verb, , unit]) => verb === "set-property" && unit === "app-t3code-agents.slice",
            )
            .map((args) => args.slice(4));
          expect(memoryLimits.at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${12 * GiB}`]);
        }),
      ),
  );

  it.effect("stops agents a killed server left before startup completes", () =>
    withFakeSystemd(
      ({ scope, calls, stateDir }) =>
        Effect.gen(function* () {
          expect(stopsOf(calls)).toEqual([["--user", "stop", ownedAgentSlice(stateDir)]]);
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          expect(sliceOf(agent)).toBe(ownedAgentSlice(stateDir));
          expect(agent.args).toContain("--property=TimeoutStopSec=10s");
          const terminal = yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          expect(sliceOf(terminal)).toBe("app-t3code-agents.slice");
          expect(terminal.args).toContain("--no-ask-password");
          expect(terminal.args).toContain("--property=OOMPolicy=stop");
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
    ),
  );

  it.effect("stops agents still running when the server shuts down cleanly", () =>
    Effect.gen(function* () {
      const { unit, calls } = yield* withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
        Effect.gen(function* () {
          const unit = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
          );
          exitedAgent(units, cgroupRoot, unit, {
            populated: true,
            oomPolicy: "continue",
            oomKills: 0,
            procs: [200],
          });
          return { unit, calls };
        }),
      );
      expect(stopsOf(calls).flat(), "units stopped once the layer has closed").toContain(unit);
    }),
  );

  it.effect("kills agents that ignore the shutdown stop, but not a terminal", () =>
    Effect.gen(function* () {
      const running = yield* Deferred.make<{
        readonly unit: string;
        readonly calls: ReadonlyArray<ReadonlyArray<string>>;
      }>();
      const server = withFakeSystemd(({ scope, calls, timingOutVerbs }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          yield* scope.wrap({
            command: "agent",
            args: [],
            name: "terminal",
            survivesRestart: true,
          });
          timingOutVerbs.add("stop");
          yield* Deferred.succeed(running, { unit: unitOf(agent), calls });
          return yield* Effect.never;
        }),
      );
      const fiber = yield* Effect.forkChild(server);
      const { unit, calls } = yield* Deferred.await(running);
      // A quit signal interrupts the server.
      yield* Fiber.interrupt(fiber);
      expect(calls.slice(-2)).toEqual([
        ["--user", "stop", unit],
        ["--user", "kill", "--signal=SIGKILL", unit],
      ]);
    }),
  );

  it.effect("startup waits only for the cleanup of leftover agents", () =>
    withFakeSystemd(
      ({ completed }) =>
        Effect.sync(() =>
          // The state check and the stop. The scope probe and slice limits can finish later.
          expect(completed.length, "systemd calls awaited before startup").toBe(2),
        ),
      { leftovers: true, slow: true },
    ),
  );

  it.effect("first uses share one scope setup, even when another waiter is interrupted", () =>
    withFakeSystemd(
      ({ scope, calls, completed }) =>
        Effect.gen(function* () {
          const setupOf = (from: ReadonlyArray<ReadonlyArray<string>>) =>
            from.filter(([, verb]) => verb === "--scope" || verb === "set-property");
          const interrupted = yield* Effect.forkChild(scope.controlGroups, {
            startImmediately: true,
          });
          const reading = yield* Effect.forkChild(
            scope.controlGroups.pipe(Effect.map(() => setupOf(completed).length)),
            { startImmediately: true },
          );
          const launching = yield* Effect.forkChild(
            scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
            { startImmediately: true },
          );
          yield* Fiber.interrupt(interrupted);

          expect(yield* Fiber.join(reading)).toBe(3);
          expect(unitOf(yield* Fiber.join(launching))).toMatch(/^t3code-t-/);
          expect(setupOf(calls)).toHaveLength(3);
        }),
      { slow: true },
    ),
  );

  it.effect("leaves the slice to another live server sharing this home", () =>
    withFakeSystemd(({ calls }) => Effect.sync(() => expect(stopsOf(calls)).toEqual([])), {
      leftovers: true,
      liveOwner: true,
    }),
  );

  it.effect("stops leftover processes only in an active agent scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
        const unit = unitOf(agent);
        expect(agent.unit).toBe(unit);

        yield* scope.stop("session-2.scope");
        expect(calls.some((args) => args.includes("session-2.scope"))).toBe(false);
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: false, oomKills: 0 });
        yield* scope.stop(unit);
        exitedAgent(units, cgroupRoot, unit, { populated: true, oomKills: 0 });
        units.get(unit)!.activeState = "deactivating";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([]);

        units.get(unit)!.activeState = "active";
        yield* scope.stop(unit);
        expect(stopsOf(calls)).toEqual([["--user", "stop", "--no-block", unit]]);
        expect(yield* scope.oomKilled("a")).toBe(false);
      }),
    ),
  );

  it.effect("steers oomd away from shared scopes only when user uresourced is not loaded", () =>
    Effect.gen(function* () {
      yield* withFakeSystemd(
        ({ scope, units, calls, failingVerbs }) =>
          Effect.gen(function* () {
            const masked = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(masked.args).toContain("--property=ManagedOOMPreference=avoid");

            units.set("uresourced.service", { activeState: "active", result: "success" });
            const loaded = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(loaded.args).not.toContain("--property=ManagedOOMPreference=avoid");

            units.delete("uresourced.service");
            const absent = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(absent.args).toContain("--property=ManagedOOMPreference=avoid");

            failingVerbs.add("show");
            const failed = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(failed.args).not.toContain("--property=ManagedOOMPreference=avoid");

            const uresourcedQueries = calls.filter(
              ([, verb, unit]) => verb === "show" && unit === "uresourced.service",
            );
            expect(uresourcedQueries).toHaveLength(4);
            expect(uresourcedQueries.every(([manager]) => manager === "--user")).toBe(true);
          }),
        {
          systemUnits: [["uresourced.service", { activeState: "active", result: "success" }]],
          userUnits: [
            [
              "uresourced.service",
              { loadState: "masked", activeState: "inactive", result: "success" },
            ],
          ],
        },
      );

      yield* withFakeSystemd(
        ({ scope, units, calls, failingVerbs }) =>
          Effect.gen(function* () {
            const shared = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(shared.args).not.toContain("--property=ManagedOOMPreference=avoid");
            expect(
              calls.some((args) => args.includes("--property=ManagedOOMPreference=avoid")),
            ).toBe(false);

            units.set("uresourced.service", {
              loadState: "masked",
              activeState: "inactive",
              result: "success",
            });

            failingVerbs.add("--scope");
            const probeFailed = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(probeFailed.args).not.toContain("--property=ManagedOOMPreference=avoid");
            failingVerbs.delete("--scope");

            const recovered = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(recovered.args).toContain("--property=ManagedOOMPreference=avoid");

            const repeated = yield* scope.wrap({
              command: "agent",
              args: [],
              name: "codex",
              shared: true,
            });
            expect(repeated.args).toContain("--property=ManagedOOMPreference=avoid");
            expect(
              calls.filter((args) => args.includes("--property=ManagedOOMPreference=avoid")),
            ).toHaveLength(2);
          }),
        {
          userUnits: [["uresourced.service", { activeState: "active", result: "success" }]],
        },
      );
    }),
  );
});

describe("macOS launch marker", () => {
  it.each([
    ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", true],
    ["/Applications/Visual Studio Code.app/Contents/MacOS/Electron", true],
    [
      "/Applications/Xcode.app/Contents/Developer/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python",
      false,
    ],
    [
      "/opt/homebrew/Cellar/python@3.13/3.13.1/Frameworks/Python.framework/Versions/3.13/Resources/Python.app/Contents/MacOS/Python",
      false,
    ],
    ["/Applications/Xcode.app/Contents/Developer/usr/bin/python3", false],
    ["/opt/homebrew/bin/node", false],
  ])("tells an app from a job: %s", (executable, app) => {
    expect(isMacApp(executable)).toBe(app);
  });

  it("stops a job and its children, but not an app a job launched or the app's helpers", () => {
    const node = "/opt/homebrew/bin/node";
    const editor = "/Applications/Visual Studio Code.app/Contents/MacOS/Electron";
    const helper =
      "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper.app/Contents/MacOS/Code Helper";
    const row = (ppid: number, startedAt = 100) => ({ ppid, startedAt });
    const table = new Map([
      [10, row(1)], // launcher the agent detached, waiting for the editor
      [11, row(10)], // editor
      [12, row(11)], // editor helper, launched without the marker
      [20, row(1)], // detached job
      [21, row(20)], // its `/bin/sleep`, whose environment SIP hides
      [30, row(1, 50)], // the user's shell, older than the agent
      [31, row(30)],
    ]);
    const executables = new Map([
      [10, node],
      [11, editor],
      [12, helper],
      [20, node],
      [21, "/bin/sleep"],
    ]);
    expect(macTreesStartedSince(table, 100)).toEqual([10, 11, 12, 20, 21]);
    expect(selectMacJobs(table, [10, 11, 20], executables)).toEqual([10, 20, 21]);
  });

  it("reads the marker from the environment, never from an argument", () => {
    const launch = (args: ReadonlyArray<string>, env: ReadonlyArray<string>) => {
      const body = Buffer.from(["/usr/bin/job", "", "", ...args, ...env, ""].join("\0"));
      const output = Buffer.concat([Buffer.alloc(4), body]);
      output.writeInt32LE(args.length, 0);
      return parseMacProcessLaunch(output, output.byteLength, "UNIT");
    };
    expect(launch(["job", "UNIT=argument"], ["HOME=/", "UNIT=marked"])).toEqual({
      executable: "/usr/bin/job",
      value: "marked",
    });
    expect(launch(["job", "UNIT=argument"], ["HOME=/"]).value).toBeUndefined();
  });
});
