// oxlint-disable effecttsgo/node-builtin-import -- fake systemd binaries live in a temp dir.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import { AgentScope, isSigkillExitCause } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeCodexAppServerSpawnCommand } from "../orchestration-v2/Adapters/CodexAdapter.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderProcesses from "./providerProcesses.ts";
import { make, makeWindows, ownedAgentSlice } from "./agentScope.ts";

const GiB = 1024 ** 3;

interface FakeUnit {
  activeState: string;
  result: string;
  oomPolicy?: string;
  controlGroup?: string;
}

const withFakeSystemd = <A, E>(
  body: (input: {
    readonly scope: Effect.Success<typeof make>;
    readonly units: Map<string, FakeUnit>;
    readonly calls: ReadonlyArray<ReadonlyArray<string>>;
    readonly failingVerbs: Set<string>;
    readonly stateDir: string;
    readonly cgroupRoot: string;
    readonly memory: { total: number; swapKb: number };
  }) => Effect.Effect<A, E>,
  // A user manager older than systemd 253 rejects OOMPolicy on scopes.
  {
    oomPolicy = true,
    leftovers = false,
    liveOwner = false,
  }: {
    readonly oomPolicy?: boolean;
    readonly leftovers?: boolean;
    readonly liveOwner?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-"));
    for (const name of ["systemd-run", "systemctl", "agent"]) {
      NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
    }
    const cgroupRoot = NodePath.join(bin, "cgroup");
    const units = new Map<string, FakeUnit>();
    const calls: Array<ReadonlyArray<string>> = [];
    const failingVerbs = new Set<string>();
    const memory = { total: 16 * GiB, swapKb: 2 * 1024 ** 2 };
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
      run: ({ args }) =>
        Effect.sync(() => {
          calls.push(args);
          if (!oomPolicy && args.some((arg) => arg.startsWith("--property=OOMPolicy="))) {
            return output("", 1);
          }
          const [, verb, unit = ""] = args;
          if (failingVerbs.has(verb!)) return output("", 1);
          if (verb === "reset-failed") units.delete(unit);
          if (verb !== "show") return output("");
          const state = units.get(unit);
          return output(
            state === undefined
              ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
              : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                  `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
          );
        }),
    });
    const fileSystem = yield* FileSystem.FileSystem;
    const { stateDir } = yield* ServerConfig.ServerConfig;
    if (leftovers) {
      units.set(ownedAgentSlice(stateDir), { activeState: "active", result: "success" });
    }
    const scope = yield* make.pipe(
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
        readFileString: (path) =>
          // Let TestClock drive readScope -> readCgroupFile -> stop deterministically.
          path === "/proc/meminfo"
            ? Effect.sync(() => `MemTotal:       16384 kB\nSwapTotal:      ${memory.swapKb} kB\n`)
            : Effect.sync(() => {
                const target = path.replace("/sys/fs/cgroup", cgroupRoot);
                return NodeFS.existsSync(target) ? NodeFS.readFileSync(target, "utf8") : "";
              }),
        readDirectory: (path, options) =>
          fileSystem.readDirectory(path.replace("/sys/fs/cgroup", cgroupRoot), options),
        writeFileString: (path, data, options) =>
          fileSystem.writeFileString(path.replace("/sys/fs/cgroup", cgroupRoot), data, options),
      }),
    );
    return yield* body({ scope, units, calls, failingVerbs, stateDir, cgroupRoot, memory }).pipe(
      Effect.ensuring(Effect.sync(() => NodeFS.rmSync(bin, { recursive: true, force: true }))),
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  );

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
          expect(agent.args).not.toContain("--collect");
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
          expect(codex.args).toContain("--property=TimeoutStopSec=10s");
          expect(codex.args).toContain("--collect");
          expect(codex.args.some((arg) => String(arg).includes("setsid sleep"))).toBe(false);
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

  it.effect("returns false in one read for active, empty, and deactivating continuing scopes", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const showsOf = (unit: string) =>
          calls.filter(([, verb, arg]) => verb === "show" && arg === unit).length;
        const continuing = { populated: true, oomPolicy: "continue" };

        const active = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        yield* scope.hold(active, 100);
        exitedAgent(units, cgroupRoot, active, { ...continuing, oomKills: 1, procs: [100, 200] });
        expect(yield* scope.oomKilled("a")).toBe(false);
        expect(showsOf(active)).toBe(1);

        const empty = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "empty" }),
        );
        exitedAgent(units, cgroupRoot, empty, { ...continuing, populated: false, oomKills: 1 });
        expect(yield* scope.oomKilled("empty")).toBe(false);
        expect(showsOf(empty)).toBe(1);

        const deactivating = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "deactivating" }),
        );
        exitedAgent(units, cgroupRoot, deactivating, {
          ...continuing,
          oomKills: 1,
          procs: [100, 200],
        });
        const deactivatingState = units.get(deactivating);
        assert(deactivatingState !== undefined);
        deactivatingState.activeState = "deactivating";
        expect(yield* scope.oomKilled("deactivating")).toBe(false);
        expect(showsOf(deactivating)).toBe(1);
      }),
    ),
  );

  it.effect("labels only a SIGKILLed agent's own OOM kill and keeps holder evidence", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const continuing = { populated: true, oomPolicy: "continue" };

        const agent = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" }),
        );
        yield* scope.hold(agent, 100);
        exitedAgent(units, cgroupRoot, agent, { ...continuing, oomKills: 1, procs: [100, 200] });
        expect(yield* scope.oomKilled("a")).toBe(false);
        exitedAgent(units, cgroupRoot, agent, { ...continuing, oomKills: 1, procs: [200] });
        yield* scope.stop(agent, { sigkill: true });
        expect(yield* scope.oomKilled("a")).toBe(false);
        exitedAgent(units, cgroupRoot, agent, { ...continuing, oomKills: 2, procs: [200] });
        yield* scope.stop(agent, { sigkill: true });
        expect(yield* scope.oomKilled("a")).toBe(true);

        // The agent was the last process: only the holder keeps the scope and its count.
        const alone = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "c" });
        expect(alone.args.some((arg) => String(arg).includes("PATH=/usr/bin:/bin"))).toBe(true);
        expect(alone.args.some((arg) => String(arg).includes("setsid sleep"))).toBe(true);
        exitedAgent(units, cgroupRoot, unitOf(alone), {
          ...continuing,
          oomKills: 1,
          procs: [501],
        });
        // Passing pid directly avoids racing a detached hold() call.
        yield* scope.stop(unitOf(alone), { sigkill: true, pid: 500 });
        expect(yield* scope.oomKilled("c")).toBe(true);
      }),
    ),
  );

  it.effect("does not attribute tool OOMs on non-SIGKILL exits, unset PID, or Force stop", () =>
    withFakeSystemd(({ scope, units, cgroupRoot }) =>
      Effect.gen(function* () {
        const continuing = { populated: true, oomPolicy: "continue" };

        const benign = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "benign" }),
        );
        yield* scope.hold(benign, 200);
        exitedAgent(units, cgroupRoot, benign, { ...continuing, oomKills: 1, procs: [200, 201] });
        expect(yield* scope.oomKilled("benign")).toBe(false);
        exitedAgent(units, cgroupRoot, benign, { ...continuing, oomKills: 1, procs: [201] });
        yield* scope.stop(benign, { sigkill: false });
        units.delete(benign);
        expect(yield* scope.oomKilled("benign")).toBe(false);

        const unheld = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "unheld" }),
        );
        exitedAgent(units, cgroupRoot, unheld, { ...continuing, oomKills: 1, procs: [202] });
        yield* scope.stop(unheld, { sigkill: true });
        expect(yield* scope.oomKilled("unheld")).toBe(false);

        const forced = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "forced" }),
        );
        yield* scope.hold(forced, 250);
        exitedAgent(units, cgroupRoot, forced, { ...continuing, oomKills: 0, procs: [250] });
        const killFiber = yield* Effect.forkChild(scope.kill("forced"));
        // Let kill() enter and mark forceKilled synchronously before the concurrent exit stop runs.
        yield* Effect.yieldNow;
        exitedAgent(units, cgroupRoot, forced, { ...continuing, oomKills: 1, procs: [251] });
        yield* scope.stop(forced, { sigkill: true });
        expect(yield* Fiber.join(killFiber)).toBe(true);
        expect(yield* scope.oomKilled("forced")).toBe(false);
      }),
    ),
  );

  it.effect("oomKilled awaits an in-flight stop diagnosing a SIGKILLed continuing scope", () =>
    Effect.gen(function* () {
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-race-"));
      for (const name of ["systemd-run", "systemctl", "agent"]) {
        NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
      }
      const cgroupRoot = NodePath.join(bin, "cgroup");
      const units = new Map<string, FakeUnit>();
      const showEntered = yield* Deferred.make<void>();
      const showRelease = yield* Deferred.make<void>();
      let gateNextShow = false;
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
        run: ({ args }) =>
          Effect.gen(function* () {
            const [, verb, unit = ""] = args;
            if (verb !== "show") return output("");
            if (gateNextShow) {
              gateNextShow = false;
              yield* Deferred.succeed(showEntered, undefined);
              yield* Deferred.await(showRelease);
            }
            const state = units.get(unit);
            return output(
              state === undefined
                ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
                : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                    `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
            );
          }),
      });
      const fileSystem = yield* FileSystem.FileSystem;
      const scope = yield* make.pipe(
        Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.TotalMemoryBytes, () => 16 * GiB),
        Effect.provideService(HostProcess.Environment, {
          PATH: bin,
          XDG_RUNTIME_DIR: "/run/user/1",
        }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (filePath, encoding) =>
            filePath === "/proc/meminfo"
              ? Effect.succeed("MemTotal:       16384 kB\nSwapTotal:      2097152 kB\n")
              : fileSystem.readFileString(filePath.replace("/sys/fs/cgroup", cgroupRoot), encoding),
        }),
      );
      try {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "race" }),
        );
        yield* scope.hold(unit, 700);
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 1,
          procs: [701],
        });
        gateNextShow = true;
        const stopFiber = yield* Effect.forkChild(scope.stop(unit, { sigkill: true }));
        yield* Deferred.await(showEntered);
        const oomFiber = yield* Effect.forkChild(scope.oomKilled("race"));
        yield* Deferred.succeed(showRelease, undefined);
        expect(yield* Fiber.join(oomFiber)).toBe(true);
        yield* Fiber.join(stopFiber);
      } finally {
        NodeFS.rmSync(bin, { recursive: true, force: true });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-race-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect(
    "retries a failed post-exit stop in the background without blocking clear or track",
    () =>
      withFakeSystemd(({ scope, units, calls, cgroupRoot, failingVerbs }) =>
        Effect.gen(function* () {
          const continuing = { populated: true, oomPolicy: "continue" };

          const first = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "retry" }),
          );
          yield* scope.hold(first, 600);
          exitedAgent(units, cgroupRoot, first, { ...continuing, oomKills: 0, procs: [601] });
          failingVerbs.add("show");
          yield* scope.stop(first, { sigkill: false });
          failingVerbs.delete("show");
          expect(stopsOf(calls).filter((args) => args.includes(first))).toEqual([]);

          // Entry replacement and clear return immediately without blocking on pending retries.
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "retry" });
          yield* scope.clear("retry");
          expect(stopsOf(calls).filter((args) => args.includes(first))).toEqual([]);

          // First background retry fails transiently while idle; next retry succeeds automatically.
          failingVerbs.add("stop");
          yield* TestClock.adjust("5 seconds");
          expect(stopsOf(calls).filter((args) => args.includes(first))).toHaveLength(1);
          failingVerbs.delete("stop");
          yield* TestClock.adjust("15 seconds");
          expect(stopsOf(calls).filter((args) => args.includes(first))).toHaveLength(2);
          // Once stopped, subsequent timer advances do not retry again.
          yield* TestClock.adjust("30 seconds");
          expect(stopsOf(calls).filter((args) => args.includes(first))).toHaveLength(2);
        }),
      ),
  );

  it.effect(
    "oomKilled re-checks stopInFlight after reading cgroup.procs and waits for pending stop",
    () =>
      Effect.gen(function* () {
        const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-procs-"));
        for (const name of ["systemd-run", "systemctl", "agent"]) {
          NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
        }
        const cgroupRoot = NodePath.join(bin, "cgroup");
        const units = new Map<string, FakeUnit>();
        const procsEntered = yield* Deferred.make<void>();
        const procsRelease = yield* Deferred.make<void>();
        let gateProcs = false;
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
          run: ({ args }) =>
            Effect.sync(() => {
              const [, verb, unit = ""] = args;
              if (verb !== "show") return output("");
              const state = units.get(unit);
              return output(
                state === undefined
                  ? "LoadState=not-found\nActiveState=inactive\nResult=success\n"
                  : `LoadState=loaded\nActiveState=${state.activeState}\nResult=${state.result}\n` +
                      `OOMPolicy=${state.oomPolicy ?? ""}\nControlGroup=${state.controlGroup ?? ""}\n`,
              );
            }),
        });
        const fileSystem = yield* FileSystem.FileSystem;
        const scope = yield* make.pipe(
          Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.TotalMemoryBytes, () => 16 * GiB),
          Effect.provideService(HostProcess.Environment, {
            PATH: bin,
            XDG_RUNTIME_DIR: "/run/user/1",
          }),
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            readFileString: (filePath, encoding) => {
              if (filePath === "/proc/meminfo") {
                return Effect.succeed("MemTotal:       16384 kB\nSwapTotal:      2097152 kB\n");
              }
              if (gateProcs && filePath.endsWith("/cgroup.procs")) {
                gateProcs = false;
                return Deferred.succeed(procsEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(procsRelease)),
                  Effect.andThen(
                    fileSystem.readFileString(
                      filePath.replace("/sys/fs/cgroup", cgroupRoot),
                      encoding,
                    ),
                  ),
                );
              }
              return fileSystem.readFileString(
                filePath.replace("/sys/fs/cgroup", cgroupRoot),
                encoding,
              );
            },
          }),
        );
        try {
          // (a) stop() completes while oomKilled() is suspended reading cgroup.procs.
          const first = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "p1" }),
          );
          yield* scope.hold(first, 800);
          exitedAgent(units, cgroupRoot, first, {
            populated: true,
            oomPolicy: "continue",
            oomKills: 1,
            procs: [801],
          });
          gateProcs = true;
          const oomFirst = yield* Effect.forkChild(scope.oomKilled("p1"));
          yield* Deferred.await(procsEntered);
          yield* scope.stop(first, { sigkill: true });
          yield* Deferred.succeed(procsRelease, undefined);
          expect(yield* Fiber.join(oomFirst)).toBe(true);

          // (b) Root already exited while holder lives before stop() starts: polls until stop() records OOM.
          const second = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "p2" }),
          );
          yield* scope.hold(second, 810);
          exitedAgent(units, cgroupRoot, second, {
            populated: true,
            oomPolicy: "continue",
            oomKills: 1,
            procs: [811],
          });
          const oomSecond = yield* Effect.forkChild(scope.oomKilled("p2"));
          yield* Effect.yieldNow;
          yield* scope.stop(second, { sigkill: true });
          yield* TestClock.adjust("100 millis");
          expect(yield* Fiber.join(oomSecond)).toBe(true);
        } finally {
          NodeFS.rmSync(bin, { recursive: true, force: true });
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-procs-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect("retries stopping a cleared thread's old unit after transient show failure", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot, failingVerbs }) =>
      Effect.gen(function* () {
        const oldUnit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "swap" }),
        );
        yield* scope.hold(oldUnit, 900);
        // Replace thread with a new scope before the old scope's exit callback fires.
        yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "swap" });
        exitedAgent(units, cgroupRoot, oldUnit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 1,
          procs: [901],
        });
        failingVerbs.add("show");
        yield* scope.stop(oldUnit, { sigkill: true });
        failingVerbs.delete("show");
        expect(stopsOf(calls).filter((args) => args.includes(oldUnit))).toHaveLength(0);

        yield* TestClock.adjust("5 seconds");
        expect(stopsOf(calls).filter((args) => args.includes(oldUnit))).toHaveLength(1);
      }),
    ),
  );

  it.effect("records OOM immediately while honoring stopDelay before stopping the scope", () =>
    withFakeSystemd(({ scope, units, calls, cgroupRoot }) =>
      Effect.gen(function* () {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "grace" }),
        );
        yield* scope.hold(unit, 700);
        exitedAgent(units, cgroupRoot, unit, {
          populated: true,
          oomPolicy: "continue",
          oomKills: 1,
          procs: [701],
        });
        const stopFiber = yield* Effect.forkChild(
          scope.stop(unit, { sigkill: true, pid: 700, stopDelay: "2 seconds" }),
        );
        yield* Effect.yieldNow;
        expect(yield* scope.oomKilled("grace")).toBe(true);
        const duplicateStop = yield* Effect.forkChild(scope.stop(unit, { sigkill: false }));
        yield* Effect.yieldNow;
        expect(stopsOf(calls).filter((args) => args.includes(unit))).toHaveLength(0);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(stopFiber);
        yield* Fiber.join(duplicateStop);
        expect(stopsOf(calls).filter((args) => args.includes(unit))).toHaveLength(1);
        yield* TestClock.adjust("5 seconds");
        expect(stopsOf(calls).filter((args) => args.includes(unit))).toHaveLength(1);
      }),
    ),
  );

  it.effect(
    "does not resurrect an evicted pendingStop entry past the 500-entry cap during in-flight retry",
    () =>
      Effect.gen(function* () {
        const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-cap-"));
        for (const name of ["systemd-run", "systemctl", "agent"]) {
          NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
        }
        const units = new Map<string, FakeUnit>();
        const stopEntered = yield* Deferred.make<void>();
        const stopRelease = yield* Deferred.make<void>();
        const retriedUnits: Array<string> = [];
        let firstRetryGated = true;
        let failShow = true;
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
          run: ({ args }) =>
            Effect.gen(function* () {
              const [, verb, arg2 = "", arg3 = ""] = args;
              const unit = verb === "stop" && arg2 === "--no-block" ? arg3 : arg2;
              if (verb === "show") {
                return failShow
                  ? output("", 1)
                  : output(
                      "LoadState=loaded\nActiveState=active\nResult=success\nOOMPolicy=continue\n",
                    );
              }
              if (verb === "stop") {
                retriedUnits.push(unit);
                if (firstRetryGated) {
                  firstRetryGated = false;
                  yield* Deferred.succeed(stopEntered, undefined);
                  yield* Deferred.await(stopRelease);
                }
                return output("", 1);
              }
              return output("");
            }),
        });
        const fileSystem = yield* FileSystem.FileSystem;
        const scope = yield* make.pipe(
          Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
          Effect.provideService(ProcessRunner.ProcessRunner, runner),
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.TotalMemoryBytes, () => 16 * GiB),
          Effect.provideService(HostProcess.Environment, {
            PATH: bin,
            XDG_RUNTIME_DIR: "/run/user/1",
          }),
          Effect.provideService(FileSystem.FileSystem, {
            ...fileSystem,
            readFileString: (filePath, encoding) =>
              filePath === "/proc/meminfo"
                ? Effect.succeed("MemTotal:       16384 kB\nSwapTotal:      2097152 kB\n")
                : fileSystem.readFileString(filePath, encoding),
          }),
        );
        try {
          const evicted = unitOf(
            yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "evict-0" }),
          );
          yield* scope.stop(evicted, { sigkill: false });
          const retryStart = yield* Effect.forkChild(TestClock.adjust("5 seconds"));
          yield* Deferred.await(stopEntered);
          for (let i = 1; i <= 500; i++) {
            const u = unitOf(
              yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: `evict-${i}` }),
            );
            yield* scope.stop(u, { sigkill: false });
          }
          failShow = false;
          yield* Deferred.succeed(stopRelease, undefined);
          yield* Fiber.join(retryStart);
          const beforeSecondPass = retriedUnits.filter((u) => u === evicted).length;
          expect(beforeSecondPass).toBe(1);
          yield* TestClock.adjust("15 seconds");
          expect(retriedUnits.filter((u) => u === evicted).length).toBe(1);
          expect(units.size).toBe(0);
        } finally {
          NodeFS.rmSync(bin, { recursive: true, force: true });
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-cap-" }).pipe(
            Layer.provideMerge(NodeServices.layer),
          ),
        ),
      ),
  );

  it.effect("treats systemctl stop exit code 5 as already stopped in pendingStops", () =>
    Effect.gen(function* () {
      const bin = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-agent-scope-e5-"));
      for (const name of ["systemd-run", "systemctl", "agent"]) {
        NodeFS.writeFileSync(NodePath.join(bin, name), "", { mode: 0o755 });
      }
      const calls: Array<ReadonlyArray<string>> = [];
      let failShow = false;
      let stopCode = 5;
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
        run: ({ args }) =>
          Effect.sync(() => {
            calls.push(args);
            const [, verb] = args;
            if (verb === "show") {
              return failShow
                ? output("", 1)
                : output("LoadState=not-found\nActiveState=inactive\nResult=success\n");
            }
            if (verb === "stop") return output("", stopCode);
            return output("");
          }),
      });
      const fileSystem = yield* FileSystem.FileSystem;
      const scope = yield* make.pipe(
        Effect.provideService(ProviderProcesses.ProviderProcesses, { hasOtherLiveOwner: false }),
        Effect.provideService(ProcessRunner.ProcessRunner, runner),
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.TotalMemoryBytes, () => 16 * GiB),
        Effect.provideService(HostProcess.Environment, {
          PATH: bin,
          XDG_RUNTIME_DIR: "/run/user/1",
        }),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          readFileString: (filePath, encoding) =>
            filePath === "/proc/meminfo"
              ? Effect.succeed("MemTotal:       16384 kB\nSwapTotal:      2097152 kB\n")
              : fileSystem.readFileString(filePath, encoding),
        }),
      );
      try {
        const unit = unitOf(
          yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "e5" }),
        );
        failShow = true;
        yield* scope.stop(unit, { sigkill: false });
        failShow = false;
        stopCode = 5;
        expect(stopsOf(calls).filter((args) => args.includes(unit))).toHaveLength(0);
        yield* TestClock.adjust("5 seconds");
        expect(stopsOf(calls).filter((args) => args.includes(unit))).toHaveLength(1);
        yield* TestClock.adjust("30 seconds");
        expect(stopsOf(calls).filter((args) => args.includes(unit))).toHaveLength(1);
      } finally {
        NodeFS.rmSync(bin, { recursive: true, force: true });
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-agent-scope-e5-" }).pipe(
          Layer.provideMerge(NodeServices.layer),
        ),
      ),
    ),
  );

  it.effect("keeps unowned non-shared scopes on OOMPolicy=stop without a holder", () =>
    withFakeSystemd(({ scope }) =>
      Effect.gen(function* () {
        const terminal = yield* scope.wrap({
          command: "agent",
          args: [],
          name: "terminal",
          survivesRestart: true,
        });
        expect(terminal.args).toContain("--property=OOMPolicy=stop");
        expect(terminal.args).toContain("--collect");
        expect(terminal.args.some((arg) => String(arg).includes("setsid sleep"))).toBe(false);
      }),
    ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "isSigkillExitCause matches real SIGKILL only",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const exitCause = (script: string) =>
          Effect.scoped(
            Effect.gen(function* () {
              const handle = yield* spawner.spawn(ChildProcess.make("/bin/sh", ["-c", script]));
              return yield* handle.exitCode.pipe(
                Effect.match({ onFailure: (cause) => cause, onSuccess: () => undefined }),
              );
            }),
          );
        expect(isSigkillExitCause(yield* exitCause("kill -KILL $$"))).toBe(true);
        expect(isSigkillExitCause(yield* exitCause("kill -TERM $$"))).toBe(false);
        expect(isSigkillExitCause(yield* exitCause("exit 137"))).toBe(false);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("omits OOMPolicy and keeps oom-kill labeling on older systemd", () =>
    withFakeSystemd(
      ({ scope, units }) =>
        Effect.gen(function* () {
          const agent = yield* scope.wrap({ command: "agent", args: [], name: "t", threadId: "a" });
          const unit = unitOf(agent);
          expect(agent.args.some((arg) => String(arg).startsWith("--property=OOMPolicy="))).toBe(
            false,
          );
          expect(agent.args).not.toContain("--collect");
          units.set(unit, { activeState: "failed", result: "oom-kill", oomPolicy: "stop" });
          expect(yield* scope.oomKilled("a")).toBe(true);
        }),
      { oomPolicy: false },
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
    withFakeSystemd(({ scope, calls, failingVerbs, memory }) =>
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

        // Without swap, MemoryHigh only throttles; MemoryMax must OOM-kill the runaway.
        memory.swapKb = 0;
        yield* launch;
        expect(memoryLimits().at(-1)).toEqual(["MemoryHigh=infinity", `MemoryMax=${18 * GiB}`]);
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
          expect(stopsOf(calls)).toHaveLength(1);
        }),
      { leftovers: true },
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

  it.effect(
    "Windows scope honors stopDelay, serializes concurrent stops, and stops immediately without one",
    () =>
      Effect.gen(function* () {
        const jobsByPid = new Map<number, { stops: number; readonly pids: number[] }>();
        const scope = makeWindows((pid) => {
          const entry = { stops: 0, pids: [pid] };
          jobsByPid.set(pid, entry);
          return {
            add: (childPid) => {
              entry.pids.push(childPid);
              return true;
            },
            stop: () => {
              entry.stops += 1;
              entry.pids.length = 0;
            },
            pids: () => [...entry.pids],
          };
        });

        // Unheld units return immediately even when stopDelay is set.
        const unheld = yield* scope.wrap({ command: "claude", args: [], name: "claude" });
        assert(unheld.unit !== undefined);
        yield* scope.stop(unheld.unit, { stopDelay: "2 seconds" });

        // Delayed stop holds the job open and serializes a concurrent stop until stopDelay elapses.
        const delayed = yield* scope.wrap({ command: "claude", args: [], name: "claude" });
        assert(delayed.unit !== undefined);
        yield* scope.hold(delayed.unit, 1001);
        const stopFiber = yield* Effect.forkChild(
          scope.stop(delayed.unit, { stopDelay: "2 seconds" }),
        );
        yield* Effect.yieldNow;
        const concurrentStop = yield* Effect.forkChild(scope.stop(delayed.unit));
        yield* Effect.yieldNow;
        expect(jobsByPid.get(1001)?.stops).toBe(0);
        expect(scope.windowsJobPids?.(delayed.unit)).toEqual([1001]);
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(stopFiber);
        yield* Fiber.join(concurrentStop);
        expect(jobsByPid.get(1001)?.stops).toBe(1);
        expect(scope.windowsJobPids?.(delayed.unit)).toEqual([]);

        // Interruption leaves the job held and clears stop-in-flight so a retry terminates it.
        const interrupted = yield* scope.wrap({ command: "claude", args: [], name: "claude" });
        assert(interrupted.unit !== undefined);
        yield* scope.hold(interrupted.unit, 1002);
        const canceledStop = yield* Effect.forkChild(
          scope.stop(interrupted.unit, { stopDelay: "2 seconds" }),
        );
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(canceledStop);
        expect(jobsByPid.get(1002)?.stops).toBe(0);
        expect(scope.windowsJobPids?.(interrupted.unit)).toEqual([1002]);
        yield* scope.stop(interrupted.unit);
        expect(jobsByPid.get(1002)?.stops).toBe(1);
        expect(scope.windowsJobPids?.(interrupted.unit)).toEqual([]);

        // Interrupting a delayed stop lets a concurrent waiter take over stopping the job.
        const takeover = yield* scope.wrap({ command: "claude", args: [], name: "claude" });
        assert(takeover.unit !== undefined);
        yield* scope.hold(takeover.unit, 1003);
        const first = yield* Effect.forkChild(
          scope.stop(takeover.unit, { stopDelay: "2 seconds" }),
        );
        yield* Effect.yieldNow;
        const waiter = yield* Effect.forkChild(scope.stop(takeover.unit));
        yield* Effect.yieldNow;
        yield* Fiber.interrupt(first);
        yield* Fiber.join(waiter);
        expect(jobsByPid.get(1003)?.stops).toBe(1);
        expect(scope.windowsJobPids?.(takeover.unit)).toEqual([]);
      }),
  );
});
