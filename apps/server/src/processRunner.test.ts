import { isWindowsCommandNotFound } from "@t3tools/provider-core/server/snapshotProbe";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Layer from "effect/Layer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";

import * as ProcessRunner from "./processRunner.ts";

const encodeProcessRunError = Schema.encodeUnknownSync(ProcessRunner.ProcessRunError);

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
}) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: input.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(input.code ?? 0)),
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
      expect(error.cause).toMatchObject({ message: "spawn jj ENOTDIR", code: "ENOTDIR" });
    }),
  );

  it.effect("removes arguments from non-platform spawn defects while retaining diagnostics", () =>
    Effect.gen(function* () {
      const secret = "secret-spawn-defect-arg";
      const message = `spawn jj --token ${secret} ENOTDIR`;
      const diagnostics = {
        code: "ENOTDIR",
        errno: -20,
        syscall: "spawn jj",
        spawnargs: ["--token", secret],
        cause: { message, code: "ENOTDIR" },
      };
      const defects = [
        Object.defineProperty(Object.assign(new Error(message), diagnostics), "stack", {
          value: `Error: ${message}\n    at spawnFixture (/fixture.ts:1:1)`,
          configurable: true,
        }),
        { message, ...diagnostics },
        message,
      ];

      for (const defect of defects) {
        const spawner = makeSpawner(() => Effect.die(defect));
        const error = yield* runWith(spawner)({
          command: "jj",
          args: ["--token", secret],
        }).pipe(Effect.flip);

        if (error._tag !== "ProcessSpawnError") {
          return expect.fail("Expected ProcessSpawnError");
        }
        expect(JSON.stringify(encodeProcessRunError(error))).not.toContain(secret);
        expect(Cause.pretty(Cause.fail(error))).not.toContain(secret);
        if (defect instanceof Error) {
          expect(error.cause).toBeInstanceOf(Error);
          expect(error.cause).toMatchObject({
            stack:
              "Error: spawn jj [REDACTED] [REDACTED] ENOTDIR\n    at spawnFixture (/fixture.ts:1:1)",
          });
        }
        if (typeof defect === "string") {
          expect(error.cause).toBe("spawn jj [REDACTED] [REDACTED] ENOTDIR");
        } else {
          expect(error.cause).toMatchObject({
            message: "spawn jj [REDACTED] [REDACTED] ENOTDIR",
            code: "ENOTDIR",
            errno: -20,
            syscall: "spawn jj",
            spawnargs: [],
            cause: { message: "spawn jj [REDACTED] [REDACTED] ENOTDIR", code: "ENOTDIR" },
          });
          expect(defect.spawnargs).toEqual(["--token", secret]);
          expect(defect.message).toBe(message);
        }
      }

      const getterReads: string[] = [];
      const unreadable = new Error(message);
      Object.defineProperty(unreadable, "stack", {
        get() {
          getterReads.push("stack");
          throw new Error(secret);
        },
      });
      const shortArgumentDefect = Object.assign(new Error(message), {
        code: "ENOENT",
        errno: -2,
        syscall: "spawn jj",
      });
      const outcomes = yield* Effect.forEach([shortArgumentDefect, unreadable], (defect) =>
        runWith(makeSpawner(() => Effect.die(defect)))({
          command: "jj",
          args: ["N", secret],
        }).pipe(Effect.exit),
      );
      const errors = outcomes.map((outcome) =>
        Exit.isFailure(outcome) ? Cause.squash(outcome.cause) : undefined,
      );
      expect(errors).toMatchObject([
        { _tag: "ProcessSpawnError", cause: { code: "ENOENT", errno: -2, syscall: "spawn jj" } },
        { _tag: "ProcessSpawnError" },
      ]);
      expect(getterReads).toEqual([]);
      for (const error of errors) {
        expect(JSON.stringify(encodeProcessRunError(error))).not.toContain(secret);
        expect(Cause.pretty(Cause.fail(error))).not.toContain(secret);
      }
    }),
  );

  it.effect("keeps arguments out of serialized spawn failures from the real spawner", () =>
    Effect.gen(function* () {
      const secret = "secret-spawn-arg";
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const error = yield* runWith(spawner)({
        command: "t3-missing-command-for-spawn-test",
        args: ["--token", secret],
      }).pipe(Effect.flip);

      expect(error._tag).toBe("ProcessSpawnError");
      if (error._tag !== "ProcessSpawnError") {
        return expect.fail("Expected ProcessSpawnError");
      }
      expect(PlatformError.isPlatformError(error.cause)).toBe(true);
      if (!PlatformError.isPlatformError(error.cause)) return;
      expect(error.cause.reason).toMatchObject({ _tag: "NotFound", method: "spawn" });
      expect(error.resolvedCommand).toBe("t3-missing-command-for-spawn-test");
      expect(JSON.stringify(encodeProcessRunError(error))).not.toContain(secret);
      expect(Cause.pretty(Cause.fail(error))).not.toContain(secret);
      const invalidArgumentError = yield* runWith(spawner)({
        command: process.execPath,
        args: [`${secret}\u0000`],
      }).pipe(Effect.flip);
      if (invalidArgumentError._tag !== "ProcessSpawnError") {
        return expect.fail("Expected ProcessSpawnError for an invalid argument");
      }
      expect(invalidArgumentError.cause).toMatchObject({
        reason: { _tag: "BadArgument", module: "ChildProcess", method: "spawn" },
      });
      expect(JSON.stringify(encodeProcessRunError(invalidArgumentError))).not.toContain(secret);
      expect(Cause.pretty(Cause.fail(invalidArgumentError))).not.toContain(secret);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names only the shim executable when a Windows command line fails to spawn", () =>
    Effect.gen(function* () {
      const secret = "secret-shim-arg";
      const spawner = makeSpawner((command) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "PermissionDenied",
            module: "ChildProcess",
            method: "spawn",
            pathOrDescriptor: command.command,
            cause: Object.assign(new Error("spawn EACCES"), { spawnargs: [command.command] }),
          }),
        ),
      );

      const error = yield* runWith(spawner)({ command: "az", args: ["login", secret] }).pipe(
        Effect.provideService(HostProcess.Platform, "win32"),
        Effect.provideService(HostProcess.Environment, { PATHEXT: ".CMD" }),
        Effect.provideService(
          SpawnExecutableResolution,
          () => "C:\\Users\\tester\\AppData\\Roaming\\npm\\az.cmd",
        ),
        Effect.flip,
      );

      if (error._tag !== "ProcessSpawnError") {
        return expect.fail("Expected ProcessSpawnError");
      }
      expect(error).toMatchObject({ resolvedCommand: "az.cmd", shell: true });
      expect(error.cause).toMatchObject({
        reason: { _tag: "PermissionDenied", pathOrDescriptor: "az.cmd" },
      });
      expect(JSON.stringify(encodeProcessRunError(error))).not.toContain(secret);
      expect(Cause.pretty(Cause.fail(error))).not.toContain(secret);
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
});
