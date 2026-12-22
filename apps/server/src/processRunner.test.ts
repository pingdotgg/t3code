// oxlint-disable effecttsgo/node-builtin-import -- A test kills the helper mid-handoff and watches its child through a FIFO.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodeNet from "node:net";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";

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
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
  readonly fd3?: Stream.Stream<Uint8Array>;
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
    getOutputFd: (fd) => (fd === 3 && input.fd3 ? input.fd3 : Stream.empty),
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
  it.effect("drains late fd3 bytes after exit without waiting indefinitely for EOF", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<void>();
      const chunks: string[] = [];
      const handle = makeHandle({
        fd3: Stream.fromEffect(
          Deferred.await(exited).pipe(
            Effect.andThen(Effect.sleep("10 millis")),
            Effect.as(Buffer.from("last event")),
          ),
        ).pipe(Stream.concat(Stream.never)),
        exitCode: Deferred.succeed(exited, undefined).pipe(
          Effect.as(ChildProcessSpawner.ExitCode(0)),
        ),
      });
      const fiber = yield* runWith(makeSpawner(() => Effect.succeed(handle)))({
        command: "git",
        args: [],
        onFd3Chunk: (chunk) => chunks.push(Buffer.from(chunk).toString()),
        timeout: "20 millis",
      }).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(exited);
      yield* TestClock.adjust("1 second");
      expect(fiber.pollUnsafe()).toBeDefined();
      expect((yield* Fiber.join(fiber)).code).toBe(0);
      expect(chunks).toEqual(["last event"]);
    }),
  );

  it.effect("passes argument metacharacters through without a shell", () => {
    const args = ["repos", "pr", "list", "--source-branch", "feature & release"];
    const spawner = makeSpawner((command) =>
      Effect.sync(() => {
        expect(command.command).toBe("az");
        expect(command.args).toEqual(args);
        expect(command.options.shell).toBe(false);
        return makeHandle({ stdout: "[]" });
      }),
    );

    return runWith(spawner)({ command: "az", args }).pipe(
      Effect.map((result) => {
        expect(result.stdout).toBe("[]");
      }),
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

  // macOS `U` and Linux `D` states survive SIGKILL, so the spawner's release never sees an exit.
  it.effect("times out on time even when the child never exits after being killed", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make(() =>
        Effect.acquireRelease(
          Effect.succeed(makeHandle({ exitCode: Effect.never })),
          () => Effect.never,
        ),
      );

      const fiber = yield* runWith(spawner)({
        command: "lsof",
        args: [],
        timeout: "1 second",
      }).pipe(Effect.flip, Effect.forkDetach);
      yield* TestClock.adjust("30 seconds");

      const exit = fiber.pollUnsafe();
      expect(exit, "run returned within its timeout").toBeDefined();
      expect(exit && Exit.isSuccess(exit) ? exit.value._tag : exit).toBe("ProcessTimeoutError");
    }),
  );

  it.effect("marks processRunner.runProcessCore as routine only when routine is true", () =>
    Effect.gen(function* () {
      const ended: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            ended.push(span);
          };
          return span;
        },
      });
      const spawner = makeSpawner(() => Effect.succeed(makeHandle({ stdout: "ok" })));
      const run = runWith(spawner);

      yield* Effect.gen(function* () {
        yield* run({ command: "git", args: ["status"], routine: true });
        yield* run({ command: "git", args: ["status"] });
        yield* run({ command: "git", args: ["status"], routine: false });
      }).pipe(Effect.withTracer(tracer));

      const coreSpans = ended.filter((span) => span.name === "processRunner.runProcessCore");
      expect(coreSpans).toHaveLength(3);
      expect(coreSpans[0]?.attributes.get("t3.trace.routine")).toBe(true);
      expect(coreSpans[1]?.attributes.has("t3.trace.routine")).toBe(false);
      expect(coreSpans[2]?.attributes.has("t3.trace.routine")).toBe(false);
    }),
  );
});

// The server's spawner stack, as server.ts builds it.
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

  // The helper's stdin and stdout are /dev/null, so inherited stdio must come from the server.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "forks the server for a command that inherits its stdio",
    () =>
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const handle = yield* spawner.spawn(
          ChildProcess.make("sh", ["-c", "echo $PPID >&2"], { stdin: "inherit" }),
        );
        const parent = yield* handle.stderr.pipe(Stream.decodeText(), Stream.mkString);

        expect(Number(parent.trim())).toBe(process.pid);
      }).pipe(
        Effect.scoped,
        Effect.provide(ProcessLauncher.layerServer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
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
              if (
                Array.isArray(launcherArgs) &&
                launcherArgs.some((arg) => String(arg).includes("process-launcher"))
              ) {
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
        // The command may still be starting (running, not sleeping), so look for a kill instead:
        // SIGKILL pending, or an exit under way. Status is read first so a kill delivered in
        // between still shows as PF_EXITING (0x4) or a zombie in stat.
        const status = yield* fs.readFileString(`/proc/${pid}/status`);
        const stat = yield* fs.readFileString(`/proc/${pid}/stat`);
        const [state, , , , , , flags] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        const pending = ["SigPnd", "ShdPnd"].map((name) =>
          BigInt(`0x${new RegExp(`^${name}:\\s*(\\w+)`, "m").exec(status)?.[1]}`),
        );

        expect(state).not.toMatch(/^[ZX]$/);
        expect(Number(flags) & 0x4).toBe(0);
        expect(pending.map((mask) => mask & 0x100n)).toEqual([0n, 0n]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "runs in the server's working directory and fails stdin a command never reads",
    () =>
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({ command: "pwd", args: [] });
        const error = yield* runner
          .run({ command: "true", args: [], stdin: "x".repeat(16 * 1024 * 1024) })
          .pipe(Effect.flip);

        expect(result.stdout.trim()).toBe(process.cwd());
        expect(error._tag).toBe("ProcessStdinError");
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

  // Descendants keep writing after the leader exits; losing the helper must not truncate that.
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "delivers output written after the helper process dies",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const handle = yield* spawner.spawn(
          ChildProcess.make("sh", [
            "-c",
            `d=$(mktemp -d); mkfifo "$d/f"; (cat "$d/f"; rm -r "$d") & echo "$PPID $d/f"`,
          ]),
        );
        expect(yield* handle.exitCode).toBe(0);
        const output = yield* handle.stdout.pipe(
          Stream.tap((chunk) => {
            const [helper = "", fifo] = new TextDecoder().decode(chunk).trim().split(" ");
            if (fifo === undefined) return Effect.void;
            process.kill(expectHelperPid(helper), "SIGKILL");
            return fs.writeFileString(fifo, "complete\n");
          }),
          Stream.decodeText(),
          Stream.mkString,
        );

        expect(output).toMatch(/ \S+\ncomplete\n$/);
      }).pipe(
        Effect.scoped,
        Effect.provide(ProcessLauncher.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "kills a command whose helper dies while handing over its pipes",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const fifo = `${yield* fs.makeTempDirectoryScoped()}/alive`;
        NodeChildProcess.execFileSync("mkfifo", [fifo]);
        // Reaches EOF once the command, its only writer, is gone.
        const alive = new NodeNet.Socket({
          fd: NodeFS.openSync(fifo, NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK),
          readable: true,
          writable: false,
        });
        const commandReady = Deferred.makeUnsafe<void>();
        const commandGone = Deferred.makeUnsafe<void>();
        alive.once("data", () => Deferred.doneUnsafe(commandReady, Exit.void));
        alive.once("end", () => Deferred.doneUnsafe(commandGone, Exit.void));

        const helperPaused = Deferred.makeUnsafe<number>();
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const spawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
              const helper = spawn(...args);
              helper.on("message", (event: { readonly type: string }) => {
                if (event.type !== "stdio" || Deferred.isDoneUnsafe(helperPaused)) return;
                process.kill(helper.pid!, "SIGSTOP");
                Deferred.doneUnsafe(helperPaused, Exit.succeed(helper.pid!));
              });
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
        const runner = Context.get(yield* Layer.build(layerLaunched), ProcessRunner.ProcessRunner);
        const run = yield* runner
          .run({
            command: "sh",
            args: ["-c", `exec 3>"$0"; echo ready >&3; exec sleep 1000`, fifo],
          })
          .pipe(Effect.forkChild);
        const helper = yield* Deferred.await(helperPaused);
        yield* Deferred.await(commandReady);
        process.kill(helper, "SIGKILL");

        expect((yield* Effect.flip(Fiber.join(run)))._tag).toBe("ProcessSpawnError");
        yield* Deferred.await(commandGone);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "fails a command whose output pipe never arrives instead of returning no output",
    () =>
      Effect.gen(function* () {
        const childProcess: typeof NodeChildProcess = NodeModule.createRequire(import.meta.url)(
          "node:child_process",
        );
        const spawn = childProcess.spawn;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            childProcess.spawn = ((...args: Parameters<typeof spawn>) => {
              const helper = spawn(...args);
              const emit = helper.emit.bind(helper);
              helper.emit = ((event: string, ...rest: Array<unknown>) => {
                const [message, socket] = rest as [{ type?: string; fd?: number }, NodeNet.Socket?];
                if (event !== "message" || message.type !== "stdio" || message.fd !== 1) {
                  return emit(event, ...rest);
                }
                socket?.destroy();
                return emit(event, message, undefined);
              }) as typeof helper.emit;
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
        const runner = Context.get(yield* Layer.build(layerLaunched), ProcessRunner.ProcessRunner);

        const error = yield* runner.run({ command: "echo", args: ["output"] }).pipe(Effect.flip);

        expect(error._tag).toBe("ProcessSpawnError");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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

  it.live.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "keeps the IPC helper after the temporary directory is deleted",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const tmpdir = `${yield* fs.makeTempDirectoryScoped()}/tmp`;
        yield* fs.makeDirectory(tmpdir);
        vi.stubEnv("TMPDIR", tmpdir);
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        const runner = Context.get(
          yield* Layer.build(ProcessRunner.layer.pipe(Layer.provide(ProcessLauncher.layerServer))),
          ProcessRunner.ProcessRunner,
        );
        const parentPid = runner
          .run({ command: "sh", args: ["-c", "echo $PPID"] })
          .pipe(Effect.map((result) => expectHelperPid(result.stdout)));
        const helper = yield* parentPid;
        yield* fs.remove(tmpdir, { recursive: true });

        expect(yield* parentPid).toBe(helper);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(NodeServices.layer),
      ),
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
              helper.on("message", (event: { readonly type: string }) => {
                if (event.type !== "pid" || blocked) return;
                blocked = true;
                // Holds the server's event loop past the reply deadline, as a loaded server does.
                NodeChildProcess.execFileSync("sleep", ["1.5"]);
              });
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

  it.live("ignores stdin by default so children watching stdin exit promptly", () =>
    Effect.gen(function* () {
      const runner = yield* ProcessRunner.ProcessRunner;
      const result = yield* runner.run({
        command: process.execPath,
        args: [
          "-e",
          'const rl = require("readline").createInterface({ input: process.stdin }); console.log("ok");',
        ],
        timeout: "5 seconds",
      });

      expect(result.code).toBe(0);
      expect(result.stdout.trim()).toBe("ok");
    }).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provide(NodeServices.layer)))),
  );
});
