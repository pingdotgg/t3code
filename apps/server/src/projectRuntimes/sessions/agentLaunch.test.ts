// @effect-diagnostics nodeBuiltinImport:off - The fake CLI child is a Node EventEmitter with Node streams, as the Claude SDK expects.
import * as NodeEvents from "node:events";
import * as NodeStream from "node:stream";
import { assert, describe, it } from "@effect/vitest";
import {
  ProjectId,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type ProjectRuntimeTarget,
} from "@t3tools/contracts";
import { runtimeFailureIn } from "@t3tools/provider-core/server/failure";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as CodexErrors from "effect-codex-app-server/errors";
import { spawnClaudeProcessGroup } from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import type { RuntimeProcessMarker } from "../runtimeExec.ts";
import { claudeRuntimeSpawn, codexRuntimeAppServer } from "./agentLaunch.ts";
import { RuntimeExecFailedError } from "./errors.ts";
import { RuntimeSessions, type RuntimeSessionsShape } from "./RuntimeSessions.ts";

const EXEC_ID = "0b7e5b4e-3a43-4c39-9a51-2f3c8d6a1e90";
const MARKER_LINE = `T3_RUNTIME_PROCESS pid=10 pgid=10 exec=${EXEC_ID}\n`;
const pathMap = [{ hostPath: "/Users/me/w", runtimePath: "/workspaces/w" }];
const encoder = new TextEncoder();

const runtimeWith = (rest: Partial<ProjectRuntimeConfig> = {}, failureExitCode?: number) =>
  ({
    displayName: "Test runtime",
    status: { args: ["true"], runningPattern: "running" },
    start: { args: ["true"] },
    exec: { args: ["fake-exec"], ...(failureExitCode === undefined ? {} : { failureExitCode }) },
    ...rest,
  }) satisfies ProjectRuntimeConfig;

const targetFor = (runtime: ProjectRuntimeConfig): ProjectRuntimeTarget => ({
  projectId: ProjectId.make("project-a"),
  runtimeId: "dev" as ProjectRuntimeId,
  projectRoot: "/Users/me/w/app",
  runtime,
});

const recordingSessions = () => {
  const stopped: Array<RuntimeProcessMarker> = [];
  const reports = Deferred.makeUnsafe<number | null>();
  const sessions: RuntimeSessionsShape = {
    ...RuntimeSessions.defaultValue(),
    stopInside: ({ marker }) => Effect.sync(() => void stopped.push(marker)),
    reportExecExit: ({ code }) => Deferred.succeed(reports, code).pipe(Effect.asVoid),
  };
  return { sessions, stopped, reports };
};

class FakeChild extends NodeEvents.EventEmitter {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  readonly stdio = Array.from({ length: 5 }, () => new NodeStream.PassThrough());
  get stdin() {
    return this.stdio[0]!;
  }
  get stderr() {
    return this.stdio[2]!;
  }
}

const launchClaude = (input: {
  readonly runtime: ProjectRuntimeConfig;
  readonly args?: ReadonlyArray<string>;
  readonly env?: Record<string, string>;
  readonly hostCwdExists?: boolean;
}) => {
  const child = new FakeChild();
  const launched: Array<{
    command: string;
    args: ReadonlyArray<string>;
    env: Readonly<Record<string, string | undefined>> | undefined;
  }> = [];
  const recorded = recordingSessions();
  const stderr: Array<string> = [];
  const forked: Array<Effect.Effect<void>> = [];
  const spawned = claudeRuntimeSpawn({
    target: targetFor(input.runtime),
    spawnOptions: {
      command: "node",
      args: [...(input.args ?? [])],
      cwd: "/Users/me/w/app",
      env: {
        HOME: "/other-home",
        PATH: "/other/bin",
        USER: "other",
        TMPDIR: "/other/tmp",
        CLAUDE_CODE_ENTRYPOINT: "sdk-ts",
        INSTANCE_KEY: "instance-value",
        UNCHANGED: "same",
        ...input.env,
      },
      signal: new AbortController().signal,
    },
    hostLauncherArgCount: 0,
    hostEnvironment: { HOME: "/home", PATH: "/bin", USER: "me", TMPDIR: "/tmp", UNCHANGED: "same" },
    runtimeSessions: recorded.sessions,
    fileSystem: { exists: () => Effect.succeed(input.hostCwdExists ?? true) },
    runFork: (effect) => void forked.push(effect),
    spawnGroup: spawnClaudeProcessGroup,
    onStderr: (text) => void stderr.push(text),
    onStderrClose: () => {},
    register: undefined,
    launchChild: (command, args, options) => {
      launched.push({ command, args, env: options.env });
      return child as never;
    },
  });
  const exit = (code: number, stderrText: string) =>
    Effect.promise(async () => {
      const closed = new Promise<void>((resolve) => child.stderr.once("close", () => resolve()));
      child.stderr.end(stderrText);
      await closed;
      child.exitCode = code;
      child.emit("exit", code);
    }).pipe(Effect.andThen(Effect.all(forked, { discard: true })));
  return { child, launched, spawned, stderr, exit, ...recorded };
};

describe("claudeRuntimeSpawn", () => {
  it("hands the launcher command to the host group watcher after the host cwd", () => {
    const { launched, child } = launchClaude({ runtime: runtimeWith({ pathMap }) });
    const [watch] = launched;
    assert.equal(watch?.command, "/bin/sh");
    const [, , , cwd, launcher, ...inner] = watch!.args;
    assert.equal(cwd, "/Users/me/w/app");
    assert.equal(launcher, "fake-exec");
    assert.equal(inner.at(-1), "claude");
    assert.equal(child.stdio.length, 5);
  });

  it("runs the configured provider binary", () => {
    const { launched } = launchClaude({
      runtime: runtimeWith({ providerBinaries: { claudeAgent: "/opt/claude" } }),
    });
    assert.equal(launched[0]!.args.at(-1), "/opt/claude");
  });

  it("maps path arguments only under a path map", () => {
    const args = ["--add-dir", "/Users/me/w/x", "--plugin-dir=/Users/me/w/p"];
    const mapped = launchClaude({ runtime: runtimeWith({ pathMap }), args }).launched[0]!.args;
    assert.deepEqual(mapped.slice(-3), [
      "--add-dir",
      "/workspaces/w/x",
      "--plugin-dir=/workspaces/w/p",
    ]);
    const plain = launchClaude({ runtime: runtimeWith(), args }).launched[0]!.args;
    assert.deepEqual(plain.slice(-3), args);
  });

  it("sends T3's own environment through the preamble, never the host's login keys", () => {
    const { child } = launchClaude({ runtime: runtimeWith() });
    const preamble = String(child.stdin.read()).split("\n");
    assert.include(preamble, "CLAUDE_CODE_ENTRYPOINT=sdk-ts");
    assert.include(preamble, "INSTANCE_KEY=instance-value");
    for (const name of ["HOME", "PATH", "USER", "TMPDIR", "UNCHANGED"]) {
      assert.isFalse(
        preamble.some((line) => line.startsWith(`${name}=`)),
        name,
      );
    }
  });

  it("keeps every value off the spawned argv, sending it on stdin or by name", () => {
    const secrets = { INSTANCE_KEY: "instance-s3cret", RUNTIME_KEY: "runtime-s3cret" };
    for (const flagMode of [false, true]) {
      const { launched, child } = launchClaude({
        runtime: runtimeWith({
          env: { RUNTIME_KEY: secrets.RUNTIME_KEY },
          ...(flagMode ? { exec: { args: ["rt-exec", "-i", "--"], env: { flag: "-e" } } } : {}),
        }),
        env: { INSTANCE_KEY: secrets.INSTANCE_KEY },
      });
      const [spawn] = launched;
      const argv = [spawn!.command, ...spawn!.args];
      for (const value of Object.values(secrets)) {
        assert.isFalse(
          argv.some((arg) => arg.includes(value)),
          `${value} flag=${flagMode}`,
        );
      }
      const stdin = String(child.stdin.read() ?? "");
      if (flagMode) {
        assert.include(argv.join(" "), "rt-exec -i -e");
        for (const [name, value] of Object.entries(secrets)) {
          assert.include(argv, name);
          assert.equal(spawn!.env?.[name], value);
        }
        assert.notInclude(stdin, "s3cret");
      } else {
        for (const [name, value] of Object.entries(secrets)) {
          assert.include(stdin.split("\n"), `${name}=${value}`);
          assert.isUndefined(spawn!.env?.[name]);
        }
      }
    }
  });

  it("fails before spawning when the flag's exec client can't take a name alone", () => {
    assert.throws(
      () =>
        launchClaude({
          runtime: runtimeWith({
            exec: { args: ["devcontainer", "exec"], env: { flag: "--remote-env" } },
          }),
        }),
      "can't take a variable by name alone",
    );
  });

  describe("exit classification", () => {
    const classify = (input: {
      readonly failureExitCode?: number;
      readonly code: number;
      readonly stderr?: string;
      readonly hostCwdExists?: boolean;
    }) =>
      Effect.gen(function* () {
        const launch = launchClaude({
          runtime: runtimeWith({}, input.failureExitCode),
          ...(input.hostCwdExists === undefined ? {} : { hostCwdExists: input.hostCwdExists }),
        });
        yield* launch.exit(input.code, input.stderr ?? `${MARKER_LINE}docker daemon is down\n`);
        return { launch, failure: yield* launch.spawned.classifyExit };
      });

    it.effect("reads the runtime's failure code and the last stderr line, without the marker", () =>
      Effect.gen(function* () {
        const { launch, failure } = yield* classify({ failureExitCode: 125, code: 125 });
        assert.instanceOf(failure, RuntimeExecFailedError);
        assert.equal(failure?.reason, "docker daemon is down");
        assert.equal(failure?.exitCode, 125);
        assert.equal(yield* Deferred.await(launch.reports), 125);
      }),
    );

    it.effect("calls a missing host folder a workspace problem, not a runtime failure", () =>
      Effect.gen(function* () {
        const { failure } = yield* classify({
          failureExitCode: 125,
          code: 125,
          hostCwdExists: false,
        });
        assert.isUndefined(failure);
      }),
    );

    it.effect("calls a missing runtime-side folder a workspace problem", () =>
      Effect.gen(function* () {
        const { failure } = yield* classify({
          failureExitCode: 125,
          code: 125,
          stderr: `${MARKER_LINE}T3_RUNTIME_CWD_MISSING\n`,
        });
        assert.isUndefined(failure);
      }),
    );

    it.effect("ignores other exit codes", () =>
      Effect.gen(function* () {
        assert.isUndefined((yield* classify({ failureExitCode: 125, code: 1 })).failure);
      }),
    );

    it.effect("ignores every exit when the runtime has no failure code", () =>
      Effect.gen(function* () {
        assert.isUndefined((yield* classify({ code: 125 })).failure);
      }),
    );
  });

  describe("stopping", () => {
    it.effect("stops the process inside the runtime once, with the parsed marker", () =>
      Effect.gen(function* () {
        const launch = launchClaude({ runtime: runtimeWith() });
        yield* launch.exit(0, `${MARKER_LINE}bye\n`);
        assert.deepEqual(launch.stopped, [{ pid: 10, pgid: 10, execId: EXEC_ID }]);
        assert.deepEqual(launch.stderr, ["bye\n"]);
      }),
    );

    it.effect("does not stop anything when no marker was seen", () =>
      Effect.gen(function* () {
        const launch = launchClaude({ runtime: runtimeWith() });
        yield* launch.exit(0, "plain stderr\n");
        assert.deepEqual(launch.stopped, []);
      }),
    );
  });
});

describe("codexRuntimeAppServer", () => {
  const open = (runtime: ProjectRuntimeConfig) => {
    const recorded = recordingSessions();
    return {
      ...recorded,
      server: codexRuntimeAppServer({
        target: targetFor(runtime),
        args: ["app-server"],
        environment: {
          CODEX_HOME: "/Users/me/w/.codex",
          HOME: "/other-home",
          CODEX_INTERNAL_ORIGINATOR_OVERRIDE: "t3",
        },
        hostEnvironment: { HOME: "/home" },
        runtimeSessions: recorded.sessions,
      }),
    };
  };

  const fakeHandle = (stderr: string) => {
    const written: Array<string> = [];
    const handle = {
      stdin: Sink.forEach((chunk: Uint8Array) =>
        Effect.sync(() => void written.push(new TextDecoder().decode(chunk))),
      ),
      stderr: Stream.make(encoder.encode(stderr)),
    };
    return { handle, written };
  };

  it.effect("passes CODEX_HOME mapped and never HOME, before the first protocol write", () =>
    Effect.gen(function* () {
      const { server } = open(runtimeWith({ pathMap }));
      const { handle, written } = fakeHandle("");
      const wrapped = (yield* server).wrapHandle(handle as never);
      yield* Stream.make(encoder.encode("{}\n")).pipe(Stream.run(wrapped.stdin));
      const lines = written.join("").split("\n");
      assert.include(lines, "CODEX_HOME=/workspaces/w/.codex");
      assert.include(lines, "CODEX_INTERNAL_ORIGINATOR_OVERRIDE=t3");
      assert.isFalse(lines.some((line) => line.startsWith("HOME=")));
      assert.equal(lines.at(-2), "{}");
    }),
  );

  it.effect("keeps every value off the spawned argv, sending it on stdin or by name", () =>
    Effect.gen(function* () {
      const secret = "/Users/me/w/.codex";
      for (const flagMode of [false, true]) {
        const { server } = open(
          runtimeWith(
            flagMode ? { exec: { args: ["rt-exec", "-i", "--"], env: { flag: "-e" } } } : {},
          ),
        );
        const opened = yield* server;
        const { handle, written } = fakeHandle("");
        yield* Stream.make(encoder.encode("{}\n")).pipe(
          Stream.run(opened.wrapHandle(handle as never).stdin),
        );
        const command = opened.command;
        assert.equal(command._tag, "StandardCommand");
        if (command._tag !== "StandardCommand") return;
        const argv = [
          command.command,
          ...command.args.map((arg) => (typeof arg === "string" ? arg : Redacted.value(arg))),
        ];
        assert.isFalse(
          argv.some(
            (arg) => arg.includes(secret) || arg.includes("CODEX_INTERNAL_ORIGINATOR_OVERRIDE="),
          ),
          `flag=${flagMode}`,
        );
        if (flagMode) {
          assert.include(argv, "CODEX_HOME");
          assert.include(argv, "CODEX_INTERNAL_ORIGINATOR_OVERRIDE");
          assert.equal(command.options.env?.CODEX_HOME, secret);
          assert.equal(command.options.env?.CODEX_INTERNAL_ORIGINATOR_OVERRIDE, "t3");
          assert.isUndefined(command.options.env?.HOME);
          assert.isTrue(command.options.extendEnv);
          assert.equal(written.join(""), "{}\n");
        } else {
          assert.isUndefined(command.options.env);
          assert.include(written.join("").split("\n"), `CODEX_HOME=${secret}`);
        }
      }
    }),
  );

  it.effect("keeps the marker line away from the client and records it for stop", () =>
    Effect.gen(function* () {
      const { server, stopped } = open(runtimeWith());
      const opened = yield* server;
      const { handle } = fakeHandle(`${MARKER_LINE}app-server ready\n`);
      const wrapped = opened.wrapHandle(handle as never);
      const chunks = yield* Stream.runCollect(wrapped.stderr);
      assert.equal(
        chunks.map((chunk) => new TextDecoder().decode(chunk)).join(""),
        "app-server ready\n",
      );
      yield* opened.stop;
      assert.deepEqual(stopped, [{ pid: 10, pgid: 10, execId: EXEC_ID }]);
    }),
  );

  describe("awaitTermination", () => {
    const terminate = (code: number) =>
      Effect.gen(function* () {
        const { server, reports } = open(runtimeWith({}, 125));
        const exited = new CodexErrors.CodexAppServerProcessExitedError({
          code,
          stderr: `warming up\nruntime is unreachable\n`,
        });
        const client = {
          awaitTermination: Effect.fail(exited),
          request: () => Effect.fail(exited),
        };
        const error = yield* (yield* server)
          .mapClient(client as never)
          .awaitTermination.pipe(Effect.flip);
        return { error, exited, reports };
      });

    it.effect("turns the runtime's failure code into a runtime failure", () =>
      Effect.gen(function* () {
        const { error, reports } = yield* terminate(125);
        assert.deepEqual(runtimeFailureIn(error)?.code, "t3_runtime_exec_failed");
        assert.include(runtimeFailureIn(error)?.message ?? "", "runtime is unreachable");
        assert.equal(yield* Deferred.await(reports), 125);
      }),
    );

    it.effect("leaves other exits unchanged", () =>
      Effect.gen(function* () {
        const { error, exited } = yield* terminate(1);
        assert.strictEqual(error, exited);
      }),
    );
  });
});
