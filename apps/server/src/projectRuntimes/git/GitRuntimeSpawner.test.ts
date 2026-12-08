import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  ProjectRuntimeId,
  type ProjectRuntimeConfig,
  type ProjectRuntimeTarget,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { vi } from "vite-plus/test";
import type { RuntimeProcessMarker } from "../runtimeExec.ts";
import { decorate } from "./GitRuntimeSpawner.ts";
import {
  GitOnHost,
  GitRuntimeRouterSlot,
  runtimeGitFailureDetail,
  unavailableError,
  type GitRoutePlan,
  type GitRuntimeRouter,
  type RoutedGitPlan,
} from "./RuntimeGitRouter.ts";

const EXEC_ID = "0b7e5b4e-3a43-4c39-9a51-2f3c8d6a1e90";
const MARKER = `T3_RUNTIME_PROCESS pid=10 pgid=20 exec=${EXEC_ID}\n`;

const runtimeWith = (
  exec: Partial<ProjectRuntimeConfig["exec"]> = {},
  rest: Partial<ProjectRuntimeConfig> = {},
): ProjectRuntimeConfig => ({
  displayName: "Devcontainer (dev)",
  status: { args: ["true"], runningPattern: "running" },
  start: { args: ["true"] },
  exec: { args: ["rt-exec", "-i", "--"], env: { flag: "-e" }, failureExitCode: 125, ...exec },
  ...rest,
});

const targetFor = (runtime: ProjectRuntimeConfig): ProjectRuntimeTarget => ({
  projectId: ProjectId.make("project-a"),
  projectRoot: "/repo",
  runtimeId: ProjectRuntimeId.make("dev"),
  runtime,
});

const routedPlan = (
  runtime: ProjectRuntimeConfig,
  overrides: Partial<RoutedGitPlan> = {},
): RoutedGitPlan => ({
  _tag: "routed",
  target: targetFor(runtime),
  kind: "read-only",
  subcommand: "status",
  effectiveDirectory: "/repo",
  gitWhenStopped: "host",
  fallback: "none",
  ...overrides,
});

interface FakeProcess {
  readonly stderr?: ReadonlyArray<string | Uint8Array>;
  readonly stdout?: string;
  readonly exit?: Effect.Effect<number>;
  readonly running?: boolean;
  readonly stdin?: Sink.Sink<void, Uint8Array>;
}

const fakeProcess = (process: FakeProcess = {}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: (process.exit ?? Effect.succeed(0)).pipe(Effect.map(ChildProcessSpawner.ExitCode)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(process.running ?? false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: process.stdin ?? Sink.drain,
    stdout: Stream.encodeText(Stream.make(process.stdout ?? "")),
    stderr: Stream.fromIterable(process.stderr ?? []).pipe(
      Stream.map((chunk) => (typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk)),
    ),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const makeNative = (...processes: ReadonlyArray<FakeProcess>) => {
  const commands: Array<ChildProcess.Command> = [];
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.sync(() => {
      commands.push(command);
      return fakeProcess(processes[Math.min(commands.length, processes.length) - 1]);
    }),
  );
  return { spawner, commands };
};

const makeRouter = (
  runtime: ProjectRuntimeConfig,
  plan: GitRoutePlan | undefined = routedPlan(runtime),
) => {
  const calls = {
    plans: 0,
    failures: [] as Array<{ code: number | null; stderr: string }>,
    restarts: 0,
    stops: [] as Array<RuntimeProcessMarker>,
  };
  const stopped = Deferred.makeUnsafe<RuntimeProcessMarker>();
  const router: GitRuntimeRouter = {
    active: () => true,
    plan: () =>
      Effect.sync(() => {
        calls.plans += 1;
        return plan ?? routedPlan(runtime);
      }),
    runtimeFailed: (routed, exit) =>
      Effect.sync(() => {
        calls.failures.push(exit);
        return {
          fallback: routed.kind === "mutating" ? "fail" : routed.gitWhenStopped,
          error: unavailableError(routed.target, "failed"),
        };
      }),
    restart: () =>
      Effect.sync(() => {
        calls.restarts += 1;
      }),
    stop: (_target, marker) =>
      Effect.sync(() => {
        calls.stops.push(marker);
      }).pipe(Effect.andThen(Deferred.succeed(stopped, marker))),
    routedProject: () => Effect.undefined,
    routesReadsToRuntime: () => Effect.succeed(false),
    tempDirectory: () => Effect.undefined,
  };
  return { router, calls, stopped };
};

const gitCommand = (
  args: ReadonlyArray<string>,
  options: ChildProcess.CommandOptions = {},
  command = "git",
) => ChildProcess.make(command, args, { cwd: "/repo", ...options });

const spawnThrough = (
  native: ReturnType<typeof makeNative>,
  router: GitRuntimeRouter | undefined,
  command: ChildProcess.Command,
) =>
  decorate(native.spawner)
    .spawn(command)
    .pipe(Effect.provideService(GitRuntimeRouterSlot, { current: router }));

const readText = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.mkString(Stream.decodeText(stream));

// The spawner passes plain strings to the runtime launcher; nothing here is redacted.
const argsText = (command: ChildProcess.StandardCommand) => command.args.map(String);

const wrapperScript = (command: ChildProcess.StandardCommand) => {
  const args = argsText(command);
  return args[args.indexOf("sh") + 2]!;
};

const standard = (command: ChildProcess.Command) => {
  assert.isTrue(ChildProcess.isStandardCommand(command));
  return command as ChildProcess.StandardCommand;
};

describe("GitRuntimeSpawner pass-through", () => {
  it.effect("hands a non-git command to the underlying spawner as the same object", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({});
      const { router, calls } = makeRouter(runtime);
      const command = ChildProcess.make("ls", ["-la"], { cwd: "/repo" });
      yield* spawnThrough(native, router, command);
      assert.isTrue(native.commands[0] === command);
      assert.equal(calls.plans, 0);
    }),
  );

  it.effect("hands a git command with no router installed through unchanged", () =>
    Effect.gen(function* () {
      const native = makeNative({});
      const command = gitCommand(["status"]);
      yield* spawnThrough(native, undefined, command);
      assert.isTrue(native.commands[0] === command);
    }),
  );

  it.effect("hands a host decision through unchanged", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({});
      const { router } = makeRouter(runtime, { _tag: "host", fallback: "none" });
      const command = gitCommand(["status"]);
      yield* spawnThrough(native, router, command);
      assert.isTrue(native.commands[0] === command);
    }),
  );

  it.effect("runs a call that would route on the host while GitOnHost is true", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({});
      const { router, calls } = makeRouter(runtime);
      const command = gitCommand(["status"]);
      yield* spawnThrough(native, router, command).pipe(Effect.provideService(GitOnHost, true));
      assert.isTrue(native.commands[0] === command);
      assert.equal(calls.plans, 0);
    }),
  );

  it.effect("does not intercept a git command that asks for a shell", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({});
      const { router, calls } = makeRouter(runtime);
      const command = gitCommand(["status"], { shell: true });
      yield* spawnThrough(native, router, command);
      assert.isTrue(native.commands[0] === command);
      assert.equal(calls.plans, 0);
    }),
  );
});

describe("GitRuntimeSpawner routed command", () => {
  it.effect("runs plain git through the launcher and forwards only the git environment", () =>
    Effect.gen(function* () {
      vi.stubEnv("GIT_EXEC_PATH", "/inherited/exec");
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
      const runtime = runtimeWith();
      const native = makeNative({ stderr: [MARKER] });
      const { router } = makeRouter(runtime);
      yield* spawnThrough(
        native,
        router,
        gitCommand(
          ["status", "--porcelain"],
          {
            env: {
              HOME: "/Users/someone",
              PATH: "/usr/bin",
              GIT_EXEC_PATH: "/inherited/exec",
              GIT_OPTIONAL_LOCKS: "0",
              GIT_INDEX_FILE: "/repo/.git/t3code-tmp/index",
              GIT_CONFIG_COUNT: "2",
              GIT_CONFIG_KEY_0: "core.quotepath",
              GIT_CONFIG_VALUE_0: "false",
              GIT_CONFIG_KEY_1: "hook.pre-commit.enabled",
              GIT_CONFIG_VALUE_1: "false",
              GIT_CONFIG_KEY_2: "beyond.count",
              GIT_CONFIG_VALUE_2: "ignored",
              GIT_ASKPASS: undefined,
            },
          },
          "/opt/homebrew/bin/git",
        ),
      );
      const routed = standard(native.commands[0]!);
      assert.equal(routed.command, "rt-exec");
      const expected = {
        GIT_OPTIONAL_LOCKS: "0",
        GIT_INDEX_FILE: "/repo/.git/t3code-tmp/index",
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "core.quotepath",
        GIT_CONFIG_VALUE_0: "false",
        GIT_CONFIG_KEY_1: "hook.pre-commit.enabled",
        GIT_CONFIG_VALUE_1: "false",
      };
      const forwarded = argsText(routed).filter((_, index) => routed.args[index - 1] === "-e");
      for (const name of Object.keys(expected)) assert.include(forwarded, name);
      assert.isFalse(forwarded.some((arg) => arg.includes("=")));
      for (const [name, value] of Object.entries(expected)) {
        assert.equal(routed.options.env?.[name], value);
      }
      assert.isTrue(routed.options.extendEnv);
      assert.isUndefined(routed.options.env?.GIT_EXEC_PATH);
      assert.isUndefined(routed.options.env?.HOME);
      assert.deepStrictEqual(routed.args.slice(-3), ["git", "status", "--porcelain"]);
      assert.isFalse(routed.args.includes("/opt/homebrew/bin/git"));
    }).pipe(Effect.scoped),
  );

  it.effect("maps paths to the runtime and stdout back to the host when a path map is set", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith(
        {},
        { pathMap: [{ hostPath: "/Users/me/app", runtimePath: "/workspace/app" }] },
      );
      const native = makeNative({ stderr: [MARKER], stdout: "/workspace/app\n" });
      const { router } = makeRouter(
        runtime,
        routedPlan(runtime, { subcommand: "rev-parse", effectiveDirectory: "/Users/me/app" }),
      );
      const handle = yield* spawnThrough(
        native,
        router,
        gitCommand(["-C", "/Users/me/app", "rev-parse", "--show-toplevel"], {
          cwd: "/Users/me/app",
        }),
      );
      const routed = standard(native.commands[0]!);
      assert.deepStrictEqual(routed.args.slice(-3), ["git", "rev-parse", "--show-toplevel"]);
      assert.include(wrapperScript(routed), "cd -- '/workspace/app'");
      assert.isFalse(argsText(routed).some((arg) => arg.includes("/Users/me/app")));
      assert.equal(yield* readText(handle.stdout), "/Users/me/app\n");
    }),
  );

  it.effect("starts git in its -C folder, not the folder the caller spawned it from", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({ stderr: [MARKER] });
      const { router } = makeRouter(
        runtime,
        routedPlan(runtime, { subcommand: "rev-parse", effectiveDirectory: "/repo/sub" }),
      );
      yield* spawnThrough(
        native,
        router,
        gitCommand(["-C", "/repo/sub", "rev-parse", "--is-inside-work-tree"], {
          cwd: "/srv/t3-server",
        }),
      );
      const routed = standard(native.commands[0]!);
      assert.deepStrictEqual(routed.args.slice(-3), ["git", "rev-parse", "--is-inside-work-tree"]);
      assert.include(wrapperScript(routed), "cd -- '/repo/sub'");
      assert.notInclude(wrapperScript(routed), "/srv/t3-server");
    }),
  );

  it.effect("passes bytes written to the handle's stdin on to the process", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith({ env: "inner" });
      const received = yield* Queue.unbounded<Uint8Array>();
      const native = makeNative({
        stderr: [MARKER],
        stdin: Sink.forEach((chunk: Uint8Array) => Queue.offer(received, chunk)),
      });
      const { router } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["update-index", "-z"]));
      yield* Stream.run(Stream.encodeText(Stream.make("path-one\0")), handle.stdin);
      const preamble = new TextDecoder().decode(yield* Queue.take(received));
      const body = new TextDecoder().decode(yield* Queue.take(received));
      assert.equal(preamble, "\n");
      assert.equal(body, "path-one\0");
    }),
  );

  it.effect("drops the marker line from stderr and keeps the text after it", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({ stderr: [`${MARKER}warning: after the marker\n`, "second\n"] });
      const { router } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
      assert.equal(yield* readText(handle.stderr), "warning: after the marker\nsecond\n");
    }),
  );

  it.live("finds the marker after an exec client's warning and keeps the warning", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const warning = "WARN[0000] the attribute `version` is obsolete\n";
      const native = makeNative({
        stderr: [warning, MARKER, "after\n"],
        exit: Effect.never,
        running: true,
      });
      const { router, stopped } = makeRouter(runtime);
      const scope = yield* Scope.make();
      const handle = yield* spawnThrough(native, router, gitCommand(["status"])).pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.timeout("5 seconds"),
      );
      assert.equal(yield* readText(handle.stderr), `${warning}after\n`);
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(yield* Deferred.await(stopped), {
        pid: 10,
        pgid: 20,
        execId: EXEC_ID,
      });
    }),
  );

  it.live("hands the call back without waiting for exit when no marker comes early on", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const lines = Array.from({ length: 25 }, (_, index) => `warning ${index}\n`);
      const native = makeNative({ stderr: lines, stdout: "routed output", exit: Effect.never });
      const { router } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["status"])).pipe(
        Effect.timeout("5 seconds"),
      );
      assert.equal(yield* readText(handle.stdout), "routed output");
      assert.equal(yield* readText(handle.stderr), lines.join(""));
    }).pipe(Effect.scoped),
  );

  it.effect(
    "fails exitCode with the runtime error when the runtime dies after noise and no marker",
    () =>
      Effect.gen(function* () {
        const runtime = runtimeWith();
        const exited = yield* Deferred.make<number>();
        const lines = Array.from({ length: 25 }, (_, index) => `warning ${index}\n`);
        const native = makeNative({ stderr: lines, exit: Deferred.await(exited) });
        const { router, calls } = makeRouter(runtime);
        const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
        yield* Deferred.succeed(exited, 125);
        const error = yield* handle.exitCode.pipe(Effect.flip);
        assert.equal((error.cause as { _tag?: string })._tag, "RuntimeGitUnavailableError");
        assert.equal(calls.failures.length, 1);
        assert.include(calls.failures[0]?.stderr, "warning 0\n");
      }),
  );

  it.effect("passes stderr bytes that are not UTF-8 through unchanged", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({
        stderr: [
          Uint8Array.of(0xe9, 0x0a),
          MARKER,
          Uint8Array.of(0xc3),
          Uint8Array.of(0xa9, 0xff, 0x0a),
        ],
      });
      const { router } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
      const chunks = yield* Stream.runCollect(handle.stderr);
      assert.deepStrictEqual(
        Buffer.concat(chunks),
        Buffer.from([0xe9, 0x0a, 0xc3, 0xa9, 0xff, 0x0a]),
      );
    }),
  );

  it.effect("keeps stderr that arrives before the marker when the process has no marker", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith({ failureExitCode: 126 });
      const native = makeNative({ stderr: ["boom\n"], exit: Effect.succeed(125) });
      const { router, calls } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
      assert.equal(yield* handle.exitCode, 125);
      assert.equal(yield* readText(handle.stderr), "boom\n");
      assert.deepStrictEqual(calls.failures, []);
    }),
  );
});

describe("GitRuntimeSpawner runtime failure before the marker", () => {
  const exited125 = { exit: Effect.succeed(125) };

  it.effect("runs a read-only call on the host under host", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative(exited125, { stdout: "host output" });
      const { router, calls } = makeRouter(
        runtime,
        routedPlan(runtime, { gitWhenStopped: "host" }),
      );
      const command = gitCommand(["status"]);
      const handle = yield* spawnThrough(native, router, command);
      assert.equal(native.commands.length, 2);
      assert.isTrue(native.commands[1] === command);
      assert.equal(yield* readText(handle.stdout), "host output");
      assert.equal(calls.failures.length, 1);
    }),
  );

  it.effect("fails a read-only call with the runtime error under fail", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative(exited125);
      const { router } = makeRouter(runtime, routedPlan(runtime, { gitWhenStopped: "fail" }));
      const error = yield* spawnThrough(native, router, gitCommand(["status"])).pipe(Effect.flip);
      assert.equal((error.cause as { _tag?: string })._tag, "RuntimeGitUnavailableError");
      assert.isDefined(runtimeGitFailureDetail(error));
      assert.equal(native.commands.length, 1);
    }),
  );

  it.effect("starts the runtime once and routes a read-only call again under start", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative(exited125, { stderr: [MARKER], stdout: "routed output" });
      const { router, calls } = makeRouter(
        runtime,
        routedPlan(runtime, { gitWhenStopped: "start" }),
      );
      const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
      assert.equal(calls.restarts, 1);
      assert.equal(native.commands.length, 2);
      assert.notStrictEqual(native.commands[1], native.commands[0]);
      assert.equal(yield* readText(handle.stdout), "routed output");
    }),
  );

  it.effect("fails a read-only call that fails again after the restart under start", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative(exited125, exited125);
      const { router, calls } = makeRouter(
        runtime,
        routedPlan(runtime, { gitWhenStopped: "start" }),
      );
      const error = yield* spawnThrough(native, router, gitCommand(["status"])).pipe(Effect.flip);
      assert.equal((error.cause as { _tag?: string })._tag, "RuntimeGitUnavailableError");
      assert.equal(calls.restarts, 1);
      assert.equal(native.commands.length, 2);
    }),
  );

  it.effect("fails a mutating call and never runs it on the host, even under host", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative(exited125, { stdout: "host output" });
      const { router } = makeRouter(
        runtime,
        routedPlan(runtime, { kind: "mutating", subcommand: "update-ref", gitWhenStopped: "host" }),
      );
      const error = yield* spawnThrough(
        native,
        router,
        gitCommand(["update-ref", "refs/heads/x", "abc"]),
      ).pipe(Effect.flip);
      const cause = error.cause as { _tag?: string; reason?: string };
      assert.equal(cause._tag, "RuntimeGitUnavailableError");
      assert.equal(cause.reason, "failed");
      assert.equal(native.commands.length, 1);
    }),
  );

  it.effect("treats only the configured failure code as a runtime failure", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith({ failureExitCode: 126 });
      const native = makeNative(exited125);
      const { router, calls } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
      assert.equal(yield* handle.exitCode, 125);
      assert.equal(calls.failures.length, 0);
    }),
  );
});

describe("GitRuntimeSpawner after the marker", () => {
  it.effect("fails exitCode with the runtime error when the runtime dies mid-call", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({ stderr: [MARKER], exit: Effect.succeed(125) });
      const { router, calls } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
      const error = yield* handle.exitCode.pipe(Effect.flip);
      assert.equal((error.cause as { _tag?: string })._tag, "RuntimeGitUnavailableError");
      assert.equal(calls.failures.length, 1);
    }),
  );

  it.effect("returns an ordinary exit code untouched", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({ stderr: [MARKER], exit: Effect.succeed(1) });
      const { router, calls } = makeRouter(runtime);
      const handle = yield* spawnThrough(native, router, gitCommand(["status"]));
      assert.equal(yield* handle.exitCode, 1);
      assert.equal(calls.failures.length, 0);
    }),
  );
});

describe("GitRuntimeSpawner interruption", () => {
  it.effect("stops the call inside the runtime by the marker's process group", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({ stderr: [MARKER], exit: Effect.never, running: true });
      const { router, stopped } = makeRouter(runtime);
      const scope = yield* Scope.make();
      yield* spawnThrough(native, router, gitCommand(["fetch"])).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(yield* Deferred.await(stopped), {
        pid: 10,
        pgid: 20,
        execId: EXEC_ID,
      });
    }),
  );

  it.effect("does not stop a call that already exited", () =>
    Effect.gen(function* () {
      const runtime = runtimeWith();
      const native = makeNative({ stderr: [MARKER], running: false });
      const { router, calls } = makeRouter(runtime);
      const scope = yield* Scope.make();
      yield* spawnThrough(native, router, gitCommand(["fetch"])).pipe(
        Effect.provideService(Scope.Scope, scope),
      );
      yield* Scope.close(scope, Exit.void);
      assert.deepStrictEqual(calls.stops, []);
    }),
  );
});
