// @effect-diagnostics nodeBuiltinImport:off - Tests kill the server or its helper and watch commands through a FIFO.
import { isWindowsCommandNotFound } from "@t3tools/provider-core/server/snapshotProbe";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as ProcessLauncher from "./process/ProcessLauncher.ts";
import * as ProcessRunner from "./processRunner.ts";

type ChildProcessCommand = {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: {
    readonly shell?: boolean | string;
  };
};

function asChildProcessCommand(command: unknown): ChildProcessCommand {
  return command as ChildProcessCommand;
}

function makeHandle(input: {
  readonly stdout?: string | Stream.Stream<Uint8Array>;
  readonly stderr?: string | Stream.Stream<Uint8Array>;
  readonly code?: number;
  readonly stdin?: ChildProcessSpawner.ChildProcessHandle["stdin"];
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
}) {
  const exitCode = input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode,
    exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: input.stdin ?? Sink.drain,
    stdout:
      typeof input.stdout === "string"
        ? Stream.encodeText(Stream.make(input.stdout))
        : (input.stdout ?? Stream.empty),
    stderr:
      typeof input.stderr === "string"
        ? Stream.encodeText(Stream.make(input.stderr))
        : (input.stderr ?? Stream.empty),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function makeSpawner(
  f: (
    command: ChildProcessCommand,
  ) => Effect.Effect<ChildProcessSpawner.ChildProcessHandle, PlatformError.PlatformError>,
) {
  return ChildProcessSpawner.make((command) => f(asChildProcessCommand(command)));
}

const runWith =
  (spawner: ChildProcessSpawner.ChildProcessSpawner["Service"]) =>
  (input: ProcessRunner.ProcessRunInput) =>
    Effect.service(ProcessRunner.ProcessRunner).pipe(
      Effect.flatMap((runner) =>
        runner.run({
          ...input,
        }),
      ),
      Effect.provide(
        ProcessRunner.layer.pipe(
          Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
        ),
      ),
    );

describe("runProcess", () => {
  it.effect("resolves and escapes Windows command shims before spawning", () => {
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe(
          [
            '^"C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd^"',
            '^"repos^"',
            '^"pr^"',
            '^"list^"',
            '^"--source-branch^"',
            '^"feature^ ^&^ release^"',
          ].join(" "),
        );
        expect(command.args).toEqual([]);
        expect(command.options.shell).toBe(true);
        return makeHandle({ stdout: "[]" });
      }),
    );

    return runWith(spawner)({
      command: "az",
      args: ["repos", "pr", "list", "--source-branch", "feature & release"],
      env: { AZURE_CONFIG_DIR: "C:\\Users\\tester\\.azure" },
    }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, {
        PATH: "C:\\Users\\tester\\AppData\\Roaming\\npm",
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
      }),
      Effect.provideService(SpawnExecutableResolution, (_command, _platform, env) =>
        env.PATH === "C:\\Users\\tester\\AppData\\Roaming\\npm" &&
        env.AZURE_CONFIG_DIR === "C:\\Users\\tester\\.azure"
          ? "C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd"
          : undefined,
      ),
      Effect.map((result) => {
        expect(result.stdout).toBe("[]");
      }),
    );
  });

  it.effect("types spawn failures that the platform spawner throws synchronously", () =>
    Effect.gen(function* () {
      // File-valued PATH entries make spawn throw ENOTDIR synchronously, arriving through Effect.callback as a defect.
      const defect = Object.assign(new Error("spawn jj ENOTDIR"), { code: "ENOTDIR" });
      const spawner = makeSpawner(() =>
        Effect.callback<never, never>(() => {
          throw defect;
        }),
      );

      const error = yield* runWith(spawner)({
        command: "jj",
        args: ["--version"],
        cwd: "/repo",
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessSpawnError");
      if (error._tag !== "ProcessSpawnError") {
        return expect.fail("Expected ProcessSpawnError");
      }
      expect(error).toMatchObject({ command: "jj", argumentCount: 1, cwd: "/repo" });
      expect(error.cause).toBe(defect);
    }),
  );

  it.effect("reports child startup before delivering cancellation during acquisition", () =>
    Effect.gen(function* () {
      let started = false;
      const spawner = makeSpawner(() =>
        Effect.withFiber((fiber) =>
          Effect.sync(() => {
            fiber.interruptUnsafe();
            return makeHandle({});
          }),
        ),
      );
      const result = yield* runWith(spawner)({
        command: "git",
        args: ["restore"],
        onSpawn: () => {
          started = true;
        },
      }).pipe(Effect.exit);
      expect(Exit.isFailure(result) && Cause.hasInterruptsOnly(result.cause)).toBe(true);
      expect(started).toBe(true);
    }).pipe(Effect.scoped),
  );

  it.effect("hands a shell-mode command line to cmd.exe unquoted", () => {
    const line = 'node -e "process.exit(0)" && echo "done"';
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe(line);
        expect(command.args).toEqual([]);
        expect(command.options.shell).toBe("C:\\Windows\\System32\\cmd.exe");
        return makeHandle({ stdout: "" });
      }),
    );

    return runWith(spawner)({ command: "cmd.exe", args: [line], shell: true }).pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { PATH: "C:\\Windows\\System32" }),
      Effect.provideService(SpawnExecutableResolution, () => "C:\\Windows\\System32\\cmd.exe"),
    );
  });

  it.effect("fails when output exceeds max buffer in default mode", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessOutputLimitError");
      if (error._tag !== "ProcessOutputLimitError") {
        return expect.fail("Expected ProcessOutputLimitError");
      }
      expect(error).toMatchObject({
        stream: "stdout",
        maxBytes: 128,
        observedBytes: 2048,
      });
      expect(error.message).toBe(
        "Process 'fake' stdout produced 2048 bytes, exceeding the 128 byte limit",
      );
    }),
  );

  it.effect("accepts output at the byte limit followed by an empty chunk", () =>
    Effect.gen(function* () {
      const output = new TextEncoder().encode("exactly");
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: Stream.make(output, new Uint8Array()),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["exact-limit"],
        maxOutputBytes: output.byteLength,
      });

      expect(result.stdout).toBe("exactly");
    }),
  );

  it.effect("fails fast on output limit before timeout for long-running output", () =>
    Effect.gen(function* () {
      const textChunk = "x".repeat(64);
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: Stream.fromIterable(Array.from({ length: 10 }, () => textChunk)).pipe(
              Stream.encodeText,
            ),
            exitCode: Effect.never,
          }),
        ),
      );

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["spam-stdout"],
        maxOutputBytes: 128,
        timeout: "2 seconds",
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(ProcessRunner.ProcessOutputLimitError);
    }),
  );

  it.effect("truncates output when outputMode is truncate", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "x".repeat(2048) })));

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdout-bytes", "2048"],
        maxOutputBytes: 128,
        outputMode: "truncate",
      });

      expect(result.code).toBe(0);
      expect(result.stdout.length).toBeLessThanOrEqual(128);
      expect(result.stdoutTruncated).toBe(true);
      expect(result.stderrTruncated).toBe(false);
    }),
  );

  it.effect("writes stdin before waiting for exit", () =>
    Effect.gen(function* () {
      const stdinWritten = yield* Deferred.make<void>();
      const decoder = new TextDecoder();
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdout: "stdin payload",
            stdin: Sink.forEach((chunk: Uint8Array) => {
              const text = decoder.decode(chunk, { stream: true });
              return text.includes("stdin payload")
                ? Deferred.succeed(stdinWritten, undefined)
                : Effect.void;
            }),
            exitCode: Deferred.await(stdinWritten).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
          }),
        ),
      );

      const result = yield* runWith(spawner)({
        command: "fake",
        args: ["stdin-echo"],
        stdin: "stdin payload",
      });

      expect(result.stdout).toBe("stdin payload");
      expect(result.code).toBe(0);
    }),
  );

  it.effect("still reports ProcessStdinError when stdin write and exitCode both fail", () =>
    Effect.gen(function* () {
      const spawner = makeSpawner(() =>
        Effect.succeed(
          makeHandle({
            stdin: Sink.fail(
              PlatformError.systemError({ _tag: "Unknown", module: "Stream", method: "write" }),
            ),
            exitCode: Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "ChildProcess",
                method: "exitCode",
              }),
            ),
          }),
        ),
      );

      const error = yield* runWith(spawner)({
        command: "fake",
        args: ["stdin-broken"],
        stdin: "payload",
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessStdinError");
    }),
  );

  it.effect("waits for a healthy process-table poll before taking a fresh snapshot", () =>
    Effect.gen(function* () {
      const finish = yield* Deferred.make<void>();
      let spawns = 0;
      const spawner = makeSpawner(() =>
        Effect.sync(() => {
          spawns += 1;
          return spawns === 1
            ? makeHandle({
                stdout: "idle",
                exitCode: Deferred.await(finish).pipe(Effect.as(ChildProcessSpawner.ExitCode(0))),
              })
            : makeHandle({ stdout: "active" });
        }),
      );
      const run = runWith(spawner);
      const input = { command: "ps", args: [], pollSemaphore: yield* Semaphore.make(1) };
      const poll = yield* run(input).pipe(Effect.forkChild);
      yield* TestClock.adjust(0);
      const check = yield* run({ ...input, timeout: "1 second" }).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* TestClock.adjust(0);
      expect(check.pollUnsafe()).toBeUndefined();
      expect(spawns).toBe(1);
      yield* Deferred.succeed(finish, undefined);
      expect((yield* Fiber.join(poll)).stdout).toBe("idle");
      expect((yield* Fiber.join(check)).stdout).toBe("active");
    }),
  );

  // macOS `U` and Linux `D` states survive SIGKILL, so the spawner's release never sees an exit.
  it.effect("returns on timeout but does not repeat a poll until the killed child exits", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<void>();
      let spawns = 0;
      const spawner = ChildProcessSpawner.make(() =>
        Effect.suspend(() => {
          spawns += 1;
          if (spawns > 1) return Effect.succeed(makeHandle({}));
          return Effect.acquireRelease(Effect.succeed(makeHandle({ exitCode: Effect.never })), () =>
            Deferred.await(exited),
          );
        }),
      );
      const run = runWith(spawner);
      const poll = {
        command: "lsof",
        args: [],
        timeout: "1 second",
        pollSemaphore: yield* Semaphore.make(1),
      } satisfies ProcessRunner.ProcessRunInput;
      const fiber = yield* run(poll).pipe(Effect.flip, Effect.forkDetach);
      yield* TestClock.adjust("30 seconds");

      const exit = fiber.pollUnsafe();
      expect(exit, "run returned within its timeout").toBeDefined();
      expect(exit && Exit.isSuccess(exit) ? exit.value._tag : exit).toBe("ProcessTimeoutError");
      const retry = yield* run({ ...poll, timeoutBehavior: "timedOutResult" }).pipe(
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(retry)).timedOut).toBe(true);
      expect(spawns).toBe(1);
      expect((yield* run({ ...poll, pollSemaphore: yield* Semaphore.make(1) })).timedOut).toBe(
        false,
      );
      yield* Deferred.succeed(exited, undefined);
      yield* TestClock.adjust(0);
      expect((yield* run(poll)).timedOut).toBe(false);
      expect(spawns).toBe(3);
    }),
  );
});

// The server's spawner stack, as server.ts builds it.
// Stands in for the server: leads its own process group and runs `commands` through the launcher.
const spawnLauncherServer = (commands: string) =>
  NodeChildProcess.spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as Effect from "effect/Effect";
      import * as Layer from "effect/Layer";
      import * as ChildProcess from "effect/process/ChildProcess";
      import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
      import * as ProcessLauncher from ${JSON.stringify(import.meta.resolve("./process/ProcessLauncher.ts"))};
      const program = Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        ${commands}
        yield* Effect.never;
      });
      await Effect.runPromise(program.pipe(
        Effect.scoped,
        Effect.provide(ProcessLauncher.layerServer.pipe(Layer.provide(NodeServices.layer))),
      ));`,
    ],
    {
      cwd: `${import.meta.dirname}/..`,
      detached: true,
      stdio: ["ignore", "ignore", "inherit"],
    },
  );

const layerLaunched = ProcessRunner.layer.pipe(Layer.provide(ProcessLauncher.layerServer));

// A command's $PPID, required to be the helper: signalling a fallback's parent would hit the test runner.
const expectHelperPid = (stdout: string) => {
  expect(stdout.trim()).toMatch(/^[1-9]\d*$/);
  const pid = Number(stdout.trim());
  expect(pid, "the command's parent process is the server process itself").not.toBe(process.pid);
  return pid;
};

describe("ProcessRunner.layer", () => {
  // Forking the server for every git call stalls its event loop in proportion to its RSS.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "launches commands from a helper process instead of forking the server",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({ command: "sh", args: ["-c", "echo $PPID"] });
        const helper = expectHelperPid(result.stdout);

        // A helper that inherits the server's stdout or stderr shares that file, and a stalled
        // reader then blocks the server's own writes, so the helper must open its own.
        for (const fd of [1, 2]) {
          const own = NodeFS.readlinkSync(`/proc/${process.pid}/fd/${fd}`);
          // Output discarded to /dev/null matches the helper's own /dev/null, so there is no signal.
          if (own !== "/dev/null")
            expect(NodeFS.readlinkSync(`/proc/${helper}/fd/${fd}`)).not.toBe(own);
        }
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  // Node throws some spawn errnos, such as ENOMEM, instead of emitting "error".
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "runs commands natively when starting the helper throws",
    () =>
      Effect.gen(function* () {
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const spawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
              const launcherArgs = args[1];
              if (Array.isArray(launcherArgs) && launcherArgs.includes("--input-type=module")) {
                throw Object.assign(new Error("spawn ENOMEM"), { code: "ENOMEM" });
              }
              return spawn(...args);
            }) as typeof spawn;
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = spawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );
        const runner = Context.get(yield* Layer.build(layerLaunched), ProcessRunner.ProcessRunner);
        const result = yield* runner.run({ command: "sh", args: ["-c", "echo $PPID"] });

        expect(Number(result.stdout.trim())).toBe(process.pid);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Callers report a missing CLI from the NotFound reason.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports a missing command as a NotFound spawn failure",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const error = yield* runner
          .run({ command: "t3code-missing-command", args: [] })
          .pipe(Effect.flip);

        expect(error._tag).toBe("ProcessSpawnError");
        expect(error.cause).toBeInstanceOf(PlatformError.PlatformError);
        expect((error.cause as PlatformError.PlatformError).reason._tag).toBe("NotFound");
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "kills descendants that ignore SIGTERM when a run is interrupted",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const runner = yield* ProcessRunner.ProcessRunner;
        const started = yield* Deferred.make<number>();
        const run = yield* runner
          .run({
            command: "sh",
            // The descendant prints its pid only once it ignores SIGTERM.
            args: ["-c", `sh -c 'trap "" TERM; echo $$; exec sleep 1000' & wait`],
            onStdoutChunk: (chunk) =>
              Deferred.doneUnsafe(started, Exit.succeed(Number(new TextDecoder().decode(chunk)))),
          })
          .pipe(Effect.forkChild);
        const descendant = yield* Deferred.await(started);
        const ignored = (yield* fs.readFileString(`/proc/${descendant}/status`)).match(
          /^SigIgn:\s*([0-9a-f]+)$/m,
        )?.[1];
        expect(
          BigInt(`0x${ignored ?? "0"}`) & (1n << 14n),
          "the descendant ignores SIGTERM",
        ).not.toBe(0n);
        yield* Fiber.interrupt(run);
        // A killed process stays a zombie until reaped, and a PID namespace's init may never reap it.
        const state = yield* fs.readFileString(`/proc/${descendant}/stat`).pipe(
          Effect.map((stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]),
          Effect.orElseSucceed(() => "gone"),
        );

        expect(["gone", "Z"]).toContain(state);
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  // A killed server runs no finalizers; closing the channel from this side is what the helper sees.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "kills its commands' descendants when the server's channel closes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const spawn = childProcess.spawn;
        let helper: NodeChildProcess.ChildProcess | undefined;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
              const spawned = spawn(...args);
              helper ??= spawned;
              return spawned;
            }) as typeof spawn;
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = spawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );
        const runner = Context.get(yield* Layer.build(layerLaunched), ProcessRunner.ProcessRunner);
        const started = yield* Deferred.make<number>();
        yield* runner
          .run({
            command: "sh",
            args: ["-c", "sleep 1000 & echo $!; wait"],
            onStdoutChunk: (chunk) =>
              Deferred.doneUnsafe(started, Exit.succeed(Number(new TextDecoder().decode(chunk)))),
          })
          .pipe(Effect.ignore, Effect.forkScoped);
        const descendant = yield* Deferred.await(started);
        const launcher = helper;
        if (launcher === undefined) return expect.fail("the helper was not started");
        const exited = Effect.callback<void>((resume) => {
          if (launcher.exitCode !== null || launcher.signalCode !== null) resume(Effect.void);
          else launcher.once("exit", () => resume(Effect.void));
        });
        launcher.disconnect();
        // The helper outlives its commands, so its exit means they are gone.
        yield* exited;
        const state = yield* fs.readFileString(`/proc/${descendant}/stat`).pipe(
          Effect.map((stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]),
          Effect.orElseSucceed(() => "gone"),
        );

        expect(["gone", "Z"]).toContain(state);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // The desktop app force-kills a hung server through its process group, while agents such as
  // OpenCode lead their own group and would keep working with nobody left to stop them.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "kills a detached command when the server's whole process group is killed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fifo = `${yield* fs.makeTempDirectoryScoped()}/alive`;
        NodeChildProcess.execFileSync("mkfifo", [fifo]);
        // The command holds the FIFO open for as long as it lives, so its end is the command's death.
        const reader = NodeChildProcess.spawn("cat", [fifo], {
          stdio: ["ignore", "pipe", "ignore"],
        });
        const started = yield* Deferred.make<number>();
        const died = yield* Deferred.make<void>();
        reader.stdout.once("data", (chunk) =>
          Deferred.doneUnsafe(started, Exit.succeed(Number(String(chunk)))),
        );
        reader.once("exit", () => Deferred.doneUnsafe(died, Exit.void));
        const server = spawnLauncherServer(`
          yield* spawner.spawn(ChildProcess.make(
            "sh",
            ["-c", 'exec > "$0"; echo $$; exec sleep 1000', ${JSON.stringify(fifo)}],
            { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" },
          ));`);
        const serverPid = server.pid;
        if (serverPid === undefined) return expect.fail("the server was not started");
        let command: number | undefined;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            reader.kill("SIGKILL");
            for (const target of [-serverPid, command]) {
              try {
                if (target !== undefined) process.kill(target, "SIGKILL");
              } catch {}
            }
          }),
        );
        command = yield* Deferred.await(started);
        process.kill(-serverPid, "SIGKILL");

        yield* Deferred.await(died);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // An editor opened from T3 Code is unreferenced, and may hold unsaved work.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "leaves an unreferenced command running when the server's whole process group is killed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped();
        const [output, owned, resume] = ["output", "owned", "resume"].map(
          (name) => `${directory}/${name}`,
        ) as [string, string, string];
        NodeChildProcess.execFileSync("mkfifo", [output, owned, resume]);
        const read = (fifo: string) => {
          const child = NodeChildProcess.spawn("cat", [fifo], {
            stdio: ["ignore", "pipe", "ignore"],
          });
          const started = Deferred.makeUnsafe<void>();
          const ended = Deferred.makeUnsafe<string>();
          let text = "";
          child.stdout.on("data", (chunk) => {
            text += String(chunk);
            Deferred.doneUnsafe(started, Exit.void);
          });
          child.once("close", () => Deferred.doneUnsafe(ended, Exit.succeed(text)));
          return { child, started: Deferred.await(started), ended: Deferred.await(ended) };
        };
        const editor = read(output);
        const agent = read(owned);
        // The editor starts first, so a helper that kills both has signalled it before the agent.
        const server = spawnLauncherServer(`
          const options = { detached: true, stdin: "ignore", stdout: "ignore", stderr: "ignore" };
          const editor = yield* spawner.spawn(ChildProcess.make(
            "sh",
            ["-c", 'exec > "$0"; echo started; read -r _ < "$1"; echo survived', ${JSON.stringify(output)}, ${JSON.stringify(resume)}],
            options,
          ));
          yield* editor.unref;
          yield* spawner.spawn(ChildProcess.make(
            "sh",
            ["-c", 'exec > "$0"; echo started; exec sleep 1000', ${JSON.stringify(owned)}],
            options,
          ));`);
        const serverPid = server.pid;
        if (serverPid === undefined) return expect.fail("the server was not started");
        const children: Array<NodeChildProcess.ChildProcess> = [editor.child, agent.child, server];
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            for (const child of children) child.kill("SIGKILL");
          }),
        );
        yield* editor.started;
        yield* agent.started;
        process.kill(-serverPid, "SIGKILL");
        yield* agent.ended;
        children.push(
          NodeChildProcess.spawn("sh", ["-c", 'echo > "$0"', resume], { stdio: "ignore" }),
        );

        expect(yield* editor.ended).toBe("started\nsurvived\n");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // External launches unref their command so it outlives the server's graceful shutdown.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "leaves an unreferenced command running when the server closes the helper",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const spawn = childProcess.spawn;
        let helper: NodeChildProcess.ChildProcess | undefined;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = ((
              command: string,
              args: ReadonlyArray<string>,
              ...rest: Array<never>
            ) => {
              if (helper !== undefined) return spawn(command, args, ...rest);
              // Ends the helper right after its disconnect handlers, so its exit means they ran.
              const preload =
                "--import=data:text/javascript,process.on('disconnect',()=>setImmediate(()=>process.kill(process.pid,'SIGKILL')))";
              helper = spawn(command, [preload, ...args], ...rest);
              return helper;
            }) as typeof spawn;
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = spawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );
        const scope = yield* Scope.make();
        const context = yield* Layer.buildWithScope(ProcessLauncher.layerServer, scope);
        const spawner = Context.get(context, ChildProcessSpawner.ChildProcessSpawner);
        const pid = yield* spawner
          .spawn(
            ChildProcess.make("sleep", ["1000"], {
              detached: true,
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
            }),
          )
          .pipe(
            Effect.tap((handle) => handle.unref),
            Effect.map((handle) => handle.pid),
            Effect.scoped,
          );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            try {
              process.kill(pid, "SIGKILL");
            } catch {}
          }),
        );
        const launcher = helper;
        if (launcher === undefined) return expect.fail("the helper was not started");
        const exited = Effect.callback<void>((resume) => {
          if (launcher.exitCode !== null || launcher.signalCode !== null) resume(Effect.void);
          else launcher.once("exit", () => resume(Effect.void));
        });
        yield* Scope.close(scope, Exit.void);
        yield* exited;
        const state = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(
          Effect.map((stat) => stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0]),
          Effect.orElseSucceed(() => "gone"),
        );

        expect(state).toBe("S");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "runs in the server's working directory and reports the exit of a command that never reads stdin",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({ command: "pwd", args: [] });
        const unread = yield* runner.run({
          command: "true",
          args: [],
          stdin: "x".repeat(16 * 1024 * 1024),
        });

        expect(result.stdout.trim()).toBe(process.cwd());
        expect(unread.code).toBe(0);
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "rejects a NUL byte in an environment value without echoing the value",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const error = yield* runner
          .run({ command: "true", args: [], env: { T3_TOKEN: "secret\0value" } })
          .pipe(Effect.flip);

        expect(error._tag).toBe("ProcessSpawnError");
        expect((error.cause as PlatformError.PlatformError).reason._tag).toBe("BadArgument");
        expect(String(error.cause)).toContain("T3_TOKEN");
        expect(String(error.cause)).not.toContain("secret");
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "replaces a helper that stops answering",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const launcher = yield* ProcessLauncher.ProcessLauncher;
        const parentPid = runner
          .run({ command: "sh", args: ["-c", "echo $PPID"] })
          .pipe(Effect.map((result) => expectHelperPid(result.stdout)));
        const helper = yield* parentPid;
        expect(yield* launcher.currentPid).toBe(helper);
        process.kill(helper, "SIGSTOP");
        const error = yield* runner.run({ command: "true", args: [] }).pipe(Effect.flip);
        const replacement = yield* parentPid;

        expect(error._tag).toBe("ProcessSpawnError");
        expect(replacement).not.toBe(helper);
        expect(replacement).not.toBe(process.pid);
        expect(yield* launcher.currentPid).toBe(replacement);
      }).pipe(
        Effect.provide(
          ProcessRunner.layer.pipe(
            Layer.provideMerge(Layer.effectContext(ProcessLauncher.make("1 second"))),
            Layer.provide(NodeServices.layer),
          ),
        ),
      ),
  );

  // A host-wide /tmp cleanup can delete the helper's socket directory while the server runs.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps launching commands after the helper's socket directory is deleted",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpdir = yield* fs.makeTempDirectoryScoped();
        vi.stubEnv("TMPDIR", tmpdir);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        const runner = Context.get(
          yield* Layer.build(ProcessRunner.layer.pipe(Layer.provide(ProcessLauncher.layerServer))),
          ProcessRunner.ProcessRunner,
        );
        const parentPid = runner
          .run({ command: "sh", args: ["-c", "echo $PPID"] })
          .pipe(Effect.map((result) => expectHelperPid(result.stdout)));
        yield* parentPid;
        const proxyDirectories = (yield* fs.readDirectory(tmpdir)).filter((name) =>
          name.startsWith("effect-proxy-"),
        );
        expect(proxyDirectories).toHaveLength(1);
        yield* fs.remove(`${tmpdir}/${proxyDirectories[0]}`, { recursive: true });

        // One failed launch while the loss is noticed is acceptable; a permanent outage is not.
        yield* Effect.ignore(runner.run({ command: "true", args: [] }));
        const result = yield* runner.run({ command: "echo", args: ["still launching"] });

        expect(result.stdout.trim()).toBe("still launching");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Under load the server reads the helper's replies late; that is not a hung helper.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "keeps a helper whose replies wait behind a busy server",
    () =>
      Effect.gen(function* () {
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const spawn = childProcess.spawn;
        let blocked = false;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
              const helper = spawn(...args);
              const send = helper.send.bind(helper);
              helper.send = ((message: { readonly command?: string }, ...rest: Array<never>) => {
                const sent = send(message, ...rest);
                if (message.command !== undefined && !blocked) {
                  blocked = true;
                  // Holds the server's event loop past the reply deadline, as a loaded server does.
                  NodeChildProcess.execFileSync("sleep", ["1.5"]);
                }
                return sent;
              }) as typeof helper.send;
              return helper;
            }) as typeof spawn;
            NodeModule.syncBuiltinESMExports();
          }),
          () =>
            Effect.sync(() => {
              childProcess.spawn = spawn;
              NodeModule.syncBuiltinESMExports();
            }),
        );
        const runner = Context.get(
          yield* Layer.build(
            ProcessRunner.layer.pipe(
              Layer.provide(Layer.effectContext(ProcessLauncher.make("1 second"))),
            ),
          ),
          ProcessRunner.ProcessRunner,
        );
        const parentPid = runner
          .run({ command: "sh", args: ["-c", "echo $PPID"] })
          .pipe(Effect.map((result) => expectHelperPid(result.stdout)));
        const first = yield* parentPid;
        const second = yield* parentPid;

        expect(blocked).toBe(true);
        expect(second).toBe(first);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("isWindowsCommandNotFound", () => {
  it.effect("matches the localized German cmd.exe error text", () =>
    Effect.gen(function* () {
      const isCommandNotFound = yield* isWindowsCommandNotFound(
        1,
        "wird nicht als interner oder externer Befehl, betriebsfahiges Programm oder Batch-Datei erkannt",
      ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
      expect(isCommandNotFound).toBe(true);
    }),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "reports exit code and stderr when a child exits before reading stdin",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({
          command: "sh",
          args: ["-c", "echo boom >&2; exit 3"],
          stdin: "x".repeat(256 * 1024),
        });

        expect(result.code).toBe(3);
        expect(result.stderr).toBe("boom\n");
      }).pipe(Effect.provide(layerLaunched.pipe(Layer.provide(NodeServices.layer)))),
  );
});
