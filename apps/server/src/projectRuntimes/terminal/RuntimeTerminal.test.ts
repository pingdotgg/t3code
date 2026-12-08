import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  RuntimeMissingError,
} from "@t3tools/contracts";
import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import type { PtyExitEvent, PtyProcess } from "@t3tools/shared/PtyAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2, type ProjectRow } from "../../orchestration-v2/ProjectStore.ts";
import * as ProcessRunner from "../../processRunner.ts";
import {
  ProjectRuntimeResolver,
  type ProjectRuntimeResolution,
} from "../ProjectRuntimeResolver.ts";
import { RuntimeService, type RuntimeReady } from "../RuntimeService.ts";
import * as NodePtyAdapter from "../../terminal/NodePtyAdapter.ts";
import { buildRuntimeExec, HOST_RUNTIME_KEY, type RuntimeProcessMarker } from "../runtimeExec.ts";
import {
  RUNTIME_SHELL_PREFIX,
  innerTerminalEnvironment,
  make,
  makeRuntimeTerminalFilter,
  wrapRuntimeTerminalProcess,
} from "./RuntimeTerminal.ts";

const EXEC_ID = "0b7e5b4e-3a43-4c39-9a51-2f3c8d6a1e90";
const MARKER_LINE = `T3_RUNTIME_PROCESS pid=10 pgid=10 exec=${EXEC_ID}`;
const SHELL_LINE = `${RUNTIME_SHELL_PREFIX}/usr/bin/fish`;
const READY_LINE = "T3_RUNTIME_ENV_READY";

const pushAll = (chunks: ReadonlyArray<string>) => {
  const filter = makeRuntimeTerminalFilter();
  const output = chunks.map((chunk) => filter.push(chunk)).join("");
  return { filter, output };
};

describe("runtime terminal output filter", () => {
  it("strips the marker and shell-start lines split across chunks", () => {
    const { filter, output } = pushAll([
      "T3_RUNTIME_PR",
      `OCESS pid=10 pgid=10 exec=${EXEC_ID}\r`,
      "\nwarming up\r\n__T3_RUNTIME_SH",
      `ELL__=/usr/b`,
      "in/fish\r",
      "\nhello\r\nwor",
      "ld",
    ]);
    assert.strictEqual(output, "warming up\r\nhello\r\nworld");
    assert.deepStrictEqual(filter.marker(), { pid: 10, pgid: 10, execId: EXEC_ID });
    assert.strictEqual(filter.shell(), "/usr/bin/fish");
  });

  it("passes a first line that is not a marker through unchanged", () => {
    const { filter, output } = pushAll(["motd line\r\n", `${SHELL_LINE}\n`, "prompt$ "]);
    assert.strictEqual(output, "motd line\r\nprompt$ ");
    assert.strictEqual(filter.marker(), null);
  });

  it("stops scanning after the shell starts", () => {
    const spoof = "T3_RUNTIME_PROCESS pid=1 pgid=2\r\n";
    const later = `${RUNTIME_SHELL_PREFIX}/bin/evil\r\n`;
    const { filter, output } = pushAll([`${MARKER_LINE}\n${SHELL_LINE}\n`, spoof, later]);
    assert.strictEqual(output, spoof + later);
    assert.deepStrictEqual(filter.marker(), { pid: 10, pgid: 10, execId: EXEC_ID });
    assert.strictEqual(filter.shell(), "/usr/bin/fish");
  });

  it("gives up holding output after 8 KiB without a shell-start line", () => {
    const chunks = ["a".repeat(3000), "b".repeat(3000), "c".repeat(3000)];
    const filter = makeRuntimeTerminalFilter();
    assert.strictEqual(filter.push(chunks[0]!), "");
    assert.strictEqual(filter.push(chunks[1]!), "");
    const released = filter.push(chunks[2]!);
    assert.strictEqual(released, chunks.join(""));
    assert.strictEqual(filter.shell(), null);
    assert.strictEqual(filter.push("late"), "late");
  });

  it("drops everything from the env-ready line to the shell-start line", () => {
    const { filter, output } = pushAll([
      `${MARKER_LINE}\r\nwarming up\r\n${READY_LINE}\n`,
      "TOKEN=echoed-s3cret\r\n\r\n",
      `${SHELL_LINE}\r\nprompt$ `,
    ]);
    assert.strictEqual(output, "warming up\r\nprompt$ ");
    assert.isTrue(filter.envReady());
    assert.strictEqual(filter.reason(), "warming up");

    const cut = makeRuntimeTerminalFilter();
    assert.strictEqual(cut.push(`${READY_LINE}\nTOKEN=echoed-s3cret`), "");
    assert.strictEqual(cut.flush(), "");
    assert.strictEqual(cut.reason(), null);

    const long = makeRuntimeTerminalFilter();
    assert.strictEqual(long.push(`${READY_LINE}\nTOKEN=echoed-s3cret${"x".repeat(9000)}`), "");
    assert.strictEqual(long.push(`${"y".repeat(9000)}\nNEXT=echoed-s3cret\n`), "");
    assert.strictEqual(long.push(`${SHELL_LINE}\n$ `), "$ ");
  });

  it("flushes a held partial line before the exit", () => {
    const filter = makeRuntimeTerminalFilter();
    assert.strictEqual(filter.push("no newline yet"), "");
    assert.strictEqual(filter.flush(), "no newline yet");
    assert.strictEqual(filter.reason(), "no newline yet");
  });
});

interface FakeHost extends PtyProcess {
  readonly kills: Array<string | undefined>;
  readonly writes: Array<string>;
  readonly emitData: (data: string) => void;
  readonly emitExit: (event: PtyExitEvent) => void;
}

const makeFakeHost = (): FakeHost => {
  const dataListeners = new Set<(data: string) => void>();
  const exitListeners = new Set<(event: PtyExitEvent) => void>();
  const kills: Array<string | undefined> = [];
  const writes: Array<string> = [];
  return {
    pid: 4242,
    kills,
    writes,
    write: (data) => {
      writes.push(String(data));
    },
    resize: () => {},
    kill: (signal) => {
      kills.push(signal);
    },
    onData: (listener) => {
      dataListeners.add(listener);
      return () => dataListeners.delete(listener);
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return () => exitListeners.delete(listener);
    },
    emitData: (data) => {
      for (const listener of dataListeners) listener(data);
    },
    emitExit: (event) => {
      for (const listener of exitListeners) listener(event);
    },
  };
};

const wrap = (failureExitCode: number | null = 125, envPreamble?: string) => {
  const host = makeFakeHost();
  const stops: RuntimeProcessMarker[] = [];
  const failures: string[] = [];
  const received: string[] = [];
  const exits: PtyExitEvent[] = [];
  const wrapped = wrapRuntimeTerminalProcess({
    host,
    runtime: {
      displayName: "Devcontainer",
      exec: {
        args: ["fake-exec"],
        ...(failureExitCode === null ? {} : { failureExitCode }),
      },
    },
    ...(envPreamble === undefined ? {} : { envPreamble }),
    stopInside: (marker) => stops.push(marker),
    onRuntimeFailure: (reason) => failures.push(reason),
  });
  wrapped.process.onData((data) => received.push(data));
  wrapped.process.onExit((event) => exits.push(event));
  return { host, stops, failures, received, exits, ...wrapped };
};

describe("wrapped runtime terminal process", () => {
  it("reports a runtime failure only when the shell never started", () => {
    const before = wrap();
    before.host.emitData("docker: no such container\r\n");
    before.host.emitExit({ exitCode: 125, signal: null });
    assert.strictEqual(
      before.handle.failureMessage(125),
      "Devcontainer isn't available: docker: no such container",
    );
    assert.strictEqual(before.handle.failureMessage(1), null);
    assert.deepStrictEqual(before.failures, ["docker: no such container"]);

    const after = wrap();
    after.host.emitData(`${MARKER_LINE}\r\n${SHELL_LINE}\r\n`);
    after.host.emitExit({ exitCode: 125, signal: null });
    assert.strictEqual(after.handle.failureMessage(125), null);
    assert.deepStrictEqual(after.failures, []);

    const quiet = wrap();
    quiet.host.emitExit({ exitCode: 125, signal: null });
    assert.strictEqual(
      quiet.handle.failureMessage(125),
      "Devcontainer isn't available: exited with code 125",
    );

    const unconfigured = wrap(null);
    unconfigured.host.emitData("boom\r\n");
    unconfigured.host.emitExit({ exitCode: 125, signal: null });
    assert.strictEqual(unconfigured.handle.failureMessage(125), null);
    assert.deepStrictEqual(unconfigured.failures, []);
  });

  it("delivers held output before the exit", () => {
    const { host, received, exits } = wrap();
    host.emitData("partial");
    host.emitExit({ exitCode: 125, signal: null });
    assert.deepStrictEqual(received, ["partial"]);
    assert.deepStrictEqual(exits, [{ exitCode: 125, signal: null }]);
  });

  it("stops inside the runtime once, on the first kill", () => {
    const { host, process, stops } = wrap();
    host.emitData(`${MARKER_LINE}\r\n${SHELL_LINE}\r\n`);
    process.kill("SIGHUP");
    process.kill("SIGTERM");
    process.kill("SIGKILL");
    assert.deepStrictEqual(host.kills, ["SIGHUP", "SIGTERM", "SIGKILL"]);
    assert.deepStrictEqual(stops, [{ pid: 10, pgid: 10, execId: EXEC_ID }]);
  });

  it("only forwards a kill when no marker was recorded", () => {
    const { host, process, stops } = wrap();
    process.kill("SIGTERM");
    assert.deepStrictEqual(host.kills, ["SIGTERM"]);
    assert.deepStrictEqual(stops, []);
  });

  it("does not stop inside once the process has exited", () => {
    const { host, process, stops } = wrap();
    host.emitData(`${MARKER_LINE}\r\n${SHELL_LINE}\r\n`);
    host.emitExit({ exitCode: 0, signal: null });
    process.kill("SIGTERM");
    assert.deepStrictEqual(stops, []);
  });

  it("writes the environment only after the ready line, and held input once the shell starts", () => {
    const preamble = "TOKEN=wrap-s3cret\n\n";
    const { host, process, received } = wrap(125, preamble);
    process.write("typed early\r");
    host.emitData(`${MARKER_LINE}\r\n`);
    assert.deepStrictEqual(host.writes, []);
    host.emitData(`${READY_LINE}\n`);
    assert.deepStrictEqual(host.writes, [preamble]);
    host.emitData("TOKEN=wrap-s3cret\r\n\r\n");
    assert.deepStrictEqual(host.writes, [preamble]);
    host.emitData(`${SHELL_LINE}\r\n$ `);
    process.write("ls\r");
    assert.deepStrictEqual(host.writes, [preamble, "typed early\r", "ls\r"]);
    assert.notInclude(received.join(""), "wrap-s3cret");
    assert.notInclude(received.join(""), READY_LINE);
  });

  it.effect("closes the terminal unsent when the ready line never comes", () =>
    Effect.gen(function* () {
      const { host, process, handle, envHandshake } = wrap(125, "TOKEN=late-s3cret\n\n");
      yield* Effect.forkChild(envHandshake);
      yield* Effect.yieldNow;
      process.write("typed\r");
      host.emitData(`${MARKER_LINE}\r\n`);
      yield* TestClock.adjust("29 seconds");
      assert.deepStrictEqual(host.kills, []);
      yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(host.kills, [undefined]);
      host.emitData(`${READY_LINE}\n`);
      process.write("more\r");
      assert.deepStrictEqual(host.writes, []);
      host.emitExit({ exitCode: 0, signal: 1 });
      assert.strictEqual(
        handle.failureMessage(0),
        "Devcontainer didn't get the terminal ready within 30 seconds, so T3 Code closed it without sending its environment variables.",
      );
    }),
  );

  it.effect("lets the handshake end when the process exits first", () =>
    Effect.gen(function* () {
      const { host, handle, envHandshake } = wrap(125, "TOKEN=gone-s3cret\n\n");
      const handshake = yield* Effect.forkChild(envHandshake);
      yield* Effect.yieldNow;
      host.emitExit({ exitCode: 1, signal: null });
      yield* Fiber.join(handshake);
      assert.deepStrictEqual(host.kills, []);
      assert.deepStrictEqual(host.writes, []);
      assert.strictEqual(handle.failureMessage(1), null);
    }),
  );

  it.effect("resolves the inner shell once it is seen", () =>
    Effect.gen(function* () {
      const { host, handle } = wrap();
      host.emitData(`${MARKER_LINE}\r\n${SHELL_LINE}\r\n`);
      assert.strictEqual(yield* handle.shell, "/usr/bin/fish");
    }),
  );
});

const runtimeId = "devcontainer" as ProjectRuntimeId;
const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");

const runtimeConfig = (overrides: Partial<ProjectRuntimeConfig> = {}): ProjectRuntimeConfig => ({
  displayName: "Devcontainer",
  status: { args: ["status"], runningPattern: "running" },
  start: { args: ["start"] },
  exec: { args: ["fake-exec", "-i"], ttyArgs: ["fake-exec", "-i", "-t"], failureExitCode: 125 },
  ...overrides,
});

const row = (projectId: ProjectId, workspaceRoot: string) =>
  ({ projectId, title: "app", workspaceRoot }) as ProjectRow;

interface LaunchOptions {
  readonly threadProject?: ProjectId | null;
  readonly cwdProject?: ProjectRow;
  readonly resolution?: ProjectRuntimeResolution;
  readonly runtime?: ProjectRuntimeConfig;
  readonly ensureReady?: Effect.Effect<RuntimeReady | null, RuntimeMissingError>;
  readonly env?: NodeJS.ProcessEnv;
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly worktreePath?: string | null;
}

const launchWith = (options: LaunchOptions) =>
  Effect.gen(function* () {
    const runtime = options.runtime ?? runtimeConfig();
    const resolverCalls: Array<{ projectId: ProjectId | null; workspaceRoot: string }> = [];
    const ensureCalls: ProjectId[] = [];
    const spawns: Array<{
      shell: string;
      args: ReadonlyArray<string>;
      cwd: string;
      env: NodeJS.ProcessEnv;
      host: FakeHost;
    }> = [];
    const stores = Layer.mergeAll(
      Layer.mock(ProjectionStoreV2)({
        getThreadShell: () =>
          Effect.succeed(
            options.threadProject == null ? null : ({ projectId: options.threadProject } as never),
          ),
      }),
      Layer.mock(ProjectStoreV2)({
        get: (projectId) =>
          Effect.succeed(
            projectId === options.threadProject
              ? Option.some(row(projectId, "/work/app"))
              : Option.none(),
          ),
        findActiveByWorkspaceRoot: (root) =>
          Effect.succeed(
            options.cwdProject !== undefined && options.cwdProject.workspaceRoot === root
              ? Option.some(options.cwdProject)
              : Option.none(),
          ),
      }),
      Layer.mock(ProjectRuntimeResolver)({
        resolve: (input) =>
          Effect.sync(() => {
            resolverCalls.push(input);
            return options.resolution ?? { kind: "host", source: "auto" };
          }),
      }),
      Layer.mock(RuntimeService)({
        ensureReady: ({ projectId }) =>
          Effect.sync(() => ensureCalls.push(projectId)).pipe(
            Effect.andThen(
              options.ensureReady ??
                Effect.succeed({
                  runtimeId,
                  runtime,
                  source: "chosen" as const,
                  projectRoot: "/work/app",
                  runtimeProjectRoot: "/work/app",
                } as RuntimeReady),
            ),
          ),
        reportExecExit: () => Effect.void,
      }),
      ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer), Layer.provide(NodeCrypto.layer)),
    );
    const terminal = yield* make.pipe(Effect.provide(stores));
    const result = yield* terminal
      .launch({
        threadId: "thread-1",
        cwd: options.cwd ?? "/work/app",
        worktreePath: options.worktreePath ?? null,
        cols: 80,
        rows: 24,
        env: options.env ?? {},
        hostEnv: options.hostEnv ?? { PATH: "/usr/bin" },
        spawn: (input) =>
          Effect.sync(() => {
            const host = makeFakeHost();
            spawns.push({
              shell: input.shell,
              args: input.args ?? [],
              cwd: input.cwd,
              env: input.env,
              host,
            });
            return host;
          }),
      })
      .pipe(Effect.exit);
    return { result, resolverCalls, ensureCalls, spawns, terminal };
  });

const runtimeResolution = (runtime: ProjectRuntimeConfig): ProjectRuntimeResolution => ({
  kind: "runtime",
  source: "chosen",
  runtimeId,
  runtime,
});

describe("RuntimeTerminal.launch", () => {
  it.effect("is a host terminal when no project owns the thread or cwd", () =>
    Effect.gen(function* () {
      const { result, resolverCalls, spawns } = yield* launchWith({ threadProject: null });
      assert.deepStrictEqual(result, Exit.succeed(Option.none()));
      assert.deepStrictEqual(resolverCalls, []);
      assert.deepStrictEqual(spawns, []);
    }),
  );

  it.effect("is a host terminal when the resolver says host", () =>
    Effect.gen(function* () {
      const { result, ensureCalls } = yield* launchWith({
        threadProject: projectA,
        resolution: { kind: "host", source: "auto" },
      });
      assert.deepStrictEqual(result, Exit.succeed(Option.none()));
      assert.deepStrictEqual(ensureCalls, []);
    }),
  );

  it.effect("is a host terminal when the runtime's terminal route is off", () =>
    Effect.gen(function* () {
      const runtime = runtimeConfig({ routes: { terminal: false } });
      const { result, ensureCalls } = yield* launchWith({
        threadProject: projectA,
        runtime,
        resolution: runtimeResolution(runtime),
      });
      assert.deepStrictEqual(result, Exit.succeed(Option.none()));
      assert.deepStrictEqual(ensureCalls, []);
    }),
  );

  it.effect("spawns the runtime's tty exec for a thread's project", () =>
    Effect.gen(function* () {
      const { result, resolverCalls, ensureCalls, spawns } = yield* launchWith({
        threadProject: projectA,
        resolution: runtimeResolution(runtimeConfig()),
      });
      assert.deepStrictEqual(resolverCalls, [{ projectId: projectA, workspaceRoot: "/work/app" }]);
      assert.deepStrictEqual(ensureCalls, [projectA]);
      assert.strictEqual(spawns.length, 1);
      assert.strictEqual(spawns[0]?.shell, "fake-exec");
      assert.deepStrictEqual(spawns[0]?.args.slice(0, 2), ["-i", "-t"]);
      assert.strictEqual(spawns[0]?.cwd, "/work/app");
      assert.isTrue(Exit.isSuccess(result));
      if (Exit.isSuccess(result) && Option.isSome(result.value)) {
        assert.strictEqual(result.value.value.shellLabel, "Devcontainer: fake-exec -i -t");
      } else {
        assert.fail("expected a runtime spawn");
      }
    }),
  );

  it.effect(
    "keys a launch by runtime and project root, and gives the same key without starting",
    () =>
      Effect.gen(function* () {
        const { result, ensureCalls, spawns, terminal } = yield* launchWith({
          threadProject: projectA,
          resolution: runtimeResolution(runtimeConfig()),
        });
        const expected = `${runtimeId}\0/work/app`;
        assert.isTrue(Exit.isSuccess(result) && Option.isSome(result.value));
        if (Exit.isSuccess(result) && Option.isSome(result.value)) {
          assert.strictEqual(result.value.value.runtimeKey, expected);
        }
        assert.strictEqual(
          yield* terminal.runtimeKey({ threadId: "thread-1", cwd: "/work/app" }),
          expected,
        );
        assert.strictEqual(ensureCalls.length, 1);
        assert.strictEqual(spawns.length, 1);
      }),
  );

  it.effect("keys a host terminal as host", () =>
    Effect.gen(function* () {
      const runtime = runtimeConfig({ routes: { terminal: false } });
      for (const resolution of [
        { kind: "host", source: "auto" } as const,
        runtimeResolution(runtime),
      ]) {
        const { terminal } = yield* launchWith({ threadProject: projectA, runtime, resolution });
        assert.strictEqual(
          yield* terminal.runtimeKey({ threadId: "thread-1", cwd: "/work/app" }),
          HOST_RUNTIME_KEY,
        );
      }
    }),
  );

  it.effect("finds the project by cwd when the thread has none", () =>
    Effect.gen(function* () {
      const { resolverCalls, spawns } = yield* launchWith({
        threadProject: null,
        cwdProject: row(projectB, "/work/other"),
        cwd: "/work/other",
        resolution: runtimeResolution(runtimeConfig()),
      });
      assert.deepStrictEqual(resolverCalls, [
        { projectId: projectB, workspaceRoot: "/work/other" },
      ]);
      assert.strictEqual(spawns.length, 1);
    }),
  );

  it.effect("fails and never spawns when the chosen runtime is not configured", () =>
    Effect.gen(function* () {
      const { result, spawns } = yield* launchWith({
        threadProject: projectA,
        resolution: { kind: "missing", runtimeId: "gone" },
      });
      assert.isTrue(Exit.isFailure(result));
      assert.include(JSON.stringify(result), 'set to run in \\"gone\\"');
      assert.deepStrictEqual(spawns, []);
    }),
  );

  it.effect("fails with the ensureReady message and never spawns", () =>
    Effect.gen(function* () {
      const { result, spawns } = yield* launchWith({
        threadProject: projectA,
        resolution: runtimeResolution(runtimeConfig()),
        ensureReady: Effect.fail(
          new RuntimeMissingError({ projectId: projectA, runtimeId: "devcontainer" }),
        ),
      });
      assert.isTrue(Exit.isFailure(result));
      assert.include(JSON.stringify(result), "RuntimeTerminalError");
      assert.include(JSON.stringify(result), "devcontainer");
      assert.deepStrictEqual(spawns, []);
    }),
  );

  it.effect("keeps host variables out of the runtime and maps path variables", () =>
    Effect.gen(function* () {
      const runtime = runtimeConfig({
        pathMap: [{ hostPath: "/work", runtimePath: "/workspaces" }],
      });
      const { result, spawns } = yield* launchWith({
        threadProject: projectA,
        runtime,
        resolution: runtimeResolution(runtime),
        env: {
          T3CODE_WORKTREE_PATH: "/work/app/wt",
          T3CODE_TERMINAL_SHELL: "/bin/zsh",
          HOME: "/Users/host",
          PATH: "/host/bin",
          USER: "host",
          TMPDIR: "/host/tmp",
        },
        hostEnv: { HOME: "/Users/host", PATH: "/host/bin" },
      });
      const spawn = spawns[0]!;
      const launched = Exit.isSuccess(result) ? Option.getOrUndefined(result.value) : undefined;
      launched?.process.onData(() => {});
      spawn.host.emitData(`${READY_LINE}\n`);
      const inner = spawn.host.writes.join("").split("\n");
      assert.include(inner, "TERM=xterm-256color");
      assert.include(inner, "T3CODE_WORKTREE_PATH=/workspaces/app/wt");
      for (const name of ["T3CODE_TERMINAL_SHELL", "HOME", "PATH", "USER", "TMPDIR"]) {
        assert.isFalse(
          inner.some((pair) => pair.startsWith(`${name}=`)),
          name,
        );
      }
    }),
  );
});

describe("RuntimeTerminal.launch environment", () => {
  const secrets = { RUNTIME_TOKEN: "runtime-s3cret", PASSED_TOKEN: "passed-s3cret" };
  const launchWithSecrets = (exec: Partial<ProjectRuntimeConfig["exec"]> = {}) => {
    const base = runtimeConfig();
    const runtime = runtimeConfig({
      exec: { ...base.exec, ...exec },
      env: { RUNTIME_TOKEN: secrets.RUNTIME_TOKEN },
      envPassthrough: ["PASSED_TOKEN"],
    });
    return launchWith({
      threadProject: projectA,
      runtime,
      resolution: runtimeResolution(runtime),
      hostEnv: { PATH: "/usr/bin", PASSED_TOKEN: secrets.PASSED_TOKEN },
    });
  };
  const assertNoValueInArgs = (args: ReadonlyArray<string>) => {
    for (const value of Object.values(secrets)) {
      assert.isFalse(
        args.some((arg) => arg.includes(value)),
        value,
      );
    }
  };

  it.effect("sends inner values over the PTY after the ready line, never on argv", () =>
    Effect.gen(function* () {
      const { result, spawns } = yield* launchWithSecrets();
      const spawn = spawns[0]!;
      assertNoValueInArgs([spawn.shell, ...spawn.args]);
      assert.isUndefined(spawn.env.RUNTIME_TOKEN);
      const launched = Exit.isSuccess(result) ? Option.getOrUndefined(result.value) : undefined;
      launched?.process.onData(() => {});
      assert.deepStrictEqual(spawn.host.writes, []);
      spawn.host.emitData(`${READY_LINE}\n`);
      const lines = spawn.host.writes.join("").split("\n");
      for (const [name, value] of Object.entries(secrets)) {
        assert.include(lines, `${name}=${value}`);
      }
    }),
  );

  it.effect("passes flag values by name and in the exec client's environment", () =>
    Effect.gen(function* () {
      const { result, spawns } = yield* launchWithSecrets({
        args: ["rt-exec", "-i", "--"],
        ttyArgs: ["rt-exec", "-i", "-t", "--"],
        env: { flag: "-e" },
      });
      const spawn = spawns[0]!;
      assertNoValueInArgs([spawn.shell, ...spawn.args]);
      for (const [name, value] of Object.entries(secrets)) {
        assert.include(spawn.args, name);
        assert.strictEqual(spawn.env[name], value);
      }
      assert.strictEqual(spawn.env.PATH, "/usr/bin");
      const launched = Exit.isSuccess(result) ? Option.getOrUndefined(result.value) : undefined;
      launched?.process.write("ls\r");
      assert.deepStrictEqual(spawn.host.writes, ["ls\r"]);
    }),
  );

  it.effect("fails and never spawns when the flag's exec client can't take a name alone", () =>
    Effect.gen(function* () {
      const { result, spawns } = yield* launchWithSecrets({
        args: ["devcontainer", "exec"],
        ttyArgs: ["devcontainer", "exec"],
        env: { flag: "--remote-env" },
      });
      assert.isTrue(Exit.isFailure(result));
      assert.include(JSON.stringify(result), "can't take a variable by name alone");
      assert.deepStrictEqual(spawns, []);
    }),
  );
});

// Stands in for the login shell: it starts with the shell-start line, then reports what it got.
const ENV_CHECK_SCRIPT = [
  `echo "${RUNTIME_SHELL_PREFIX}/bin/sh" >&2`,
  '[ "$TOKEN" = "$(cat "$1")" ] && echo token-ok',
  "if stty -a | tr ' ;' '\\n\\n' | grep -qx -e -echo -e -icanon; then echo tty-raw; else echo tty-restored; fi",
  'IFS= read -r typed; echo "typed=$typed"',
].join("\n");

describe("runtime terminal environment over a real PTY", () => {
  it.live("reads values with echo off, restores the terminal, and never shows them", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const pty = yield* PtyAdapter.PtyAdapter;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-runtime-tty-" });
      // Control characters a cooked terminal would act on, past its 4 KiB line limit.
      const secret = `pty-s3cret\r\u0003\u0015\u001a${"x".repeat(5000)}`;
      const expected = path.join(dir, "expected");
      yield* fs.writeFileString(expected, secret);
      const runtime = runtimeConfig({ exec: { args: ["env"] } });
      const exec = buildRuntimeExec({
        runtime,
        projectRoot: dir,
        command: "/bin/sh",
        args: ["-c", ENV_CHECK_SCRIPT, "check", expected],
        env: { TOKEN: secret },
        tty: true,
      });
      assert.isFalse([exec.command, ...exec.args].some((arg) => arg.includes("pty-s3cret")));
      const host = yield* pty.spawn({
        shell: exec.command,
        args: [...exec.args],
        cwd: dir,
        cols: 80,
        rows: 24,
        env: { PATH: "/usr/bin:/bin" },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => host.kill("SIGKILL")));
      const wrapped = wrapRuntimeTerminalProcess({
        host,
        runtime,
        envPreamble: exec.ttyEnvPreamble!,
        stopInside: () => {},
        onRuntimeFailure: () => {},
      });
      let output = "";
      const exited = Deferred.makeUnsafe<PtyExitEvent>();
      wrapped.process.onData((data) => {
        output += data;
      });
      wrapped.process.onExit((event) => Deferred.doneUnsafe(exited, Exit.succeed(event)));
      wrapped.process.write("typed early\r");
      const exit = yield* Deferred.await(exited).pipe(Effect.timeout("10 seconds"));
      assert.strictEqual(exit.exitCode, 0, output);
      assert.include(output, "token-ok");
      assert.include(output, "tty-restored");
      assert.include(output, "typed=typed early");
      assert.notInclude(output, "pty-s3cret");
      assert.notInclude(output, "xxxxxxxx");
      assert.notInclude(output, READY_LINE);
      assert.notInclude(output, "T3_RUNTIME_PROCESS");
    }).pipe(
      Effect.scoped,
      Effect.provide(NodePtyAdapter.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
  );
});

describe("innerTerminalEnvironment", () => {
  it("never carries host HOME, PATH, USER or TMPDIR, even from the runtime config", () => {
    const env = innerTerminalEnvironment(runtimeConfig({ env: { HOME: "/x", FOO: "bar" } }), {
      env: { TERM: "dumb", PATH: "/host/bin" },
      hostEnv: { HOME: "/Users/host", USER: "host", TMPDIR: "/t" },
    });
    assert.strictEqual(env.TERM, "dumb");
    assert.strictEqual(env.FOO, "bar");
    for (const name of ["HOME", "PATH", "USER", "TMPDIR"]) assert.notProperty(env, name);
  });
});
