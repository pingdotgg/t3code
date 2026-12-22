import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";
import { ChildProcessSpawner } from "effect/process";

import { VcsProcessExitError, VcsProcessSpawnError } from "@t3tools/contracts";
import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "./VcsProcess.ts";

const encodeExitError = Schema.encodeEffect(Schema.fromJsonString(VcsProcessExitError));

const run = (input: VcsProcess.VcsProcessInput) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    return yield* process.run(input);
  });

const layerLive = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));

const provideLive = <A, E, R>(effect: Effect.Effect<A, E, R | VcsProcess.VcsProcess>) =>
  effect.pipe(Effect.provide(layerLive));

const baseInput = {
  operation: "test.process-boundary",
  command: "git",
  args: ["status", "--short"],
  cwd: "/workspace",
} satisfies VcsProcess.VcsProcessInput;

const captureProcessResult = (
  result: Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
) =>
  VcsProcess.make.pipe(
    Effect.provideService(
      ProcessRunner.ProcessRunner,
      ProcessRunner.ProcessRunner.of({ run: () => result }),
    ),
    Effect.flatMap((service) => service.run(baseInput)),
    Effect.flip,
  );

describe("VcsProcess.run", () => {
  it.effect.each([
    {
      subcommand: "cat-file",
      args: ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
      capture: true,
    },
    { subcommand: "status", args: ["status", "--porcelain=v2"], capture: false },
    { subcommand: "ls-files", args: ["ls-files", "-v", "-z"], capture: false },
  ])(
    "retains safe $subcommand timings even when trace events arrive late",
    ({ subcommand, args, capture }) =>
      Effect.gen(function* () {
        const logs: unknown[] = [];
        const started = yield* Deferred.make<void>();
        const deliver = yield* Deferred.make<void>();
        const service = yield* VcsProcess.make.pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provideService(
            ProcessRunner.ProcessRunner,
            ProcessRunner.ProcessRunner.of({
              run: (input) =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(deliver);
                  const enter = {
                    sid: "root",
                    thread: "main",
                    event: "region_enter",
                    category: "index",
                    label: "preload",
                    msg: "private-path",
                  };
                  const lines = [
                    enter,
                    { ...enter, event: "region_leave", t_rel: 0.031 },
                    {
                      ...enter,
                      category: "status",
                      label: "untracked",
                      event: "region_leave",
                      t_rel: 0.042,
                    },
                    {
                      ...enter,
                      category: "dir",
                      label: "read_directory",
                      time: "1970-01-01T00:00:00.250123Z",
                    },
                    { ...enter, category: "index", label: "refresh", time: "invalid" },
                  ]
                    .map((entry) => JSON.stringify(entry))
                    .join("\n");
                  input.onFd3Chunk?.(Buffer.from(lines.slice(0, 13)));
                  input.onFd3Chunk?.(Buffer.from(lines.slice(13) + "\n"));
                  return yield* Effect.never;
                }),
            }),
          ),
        );
        const fiber = yield* service
          .run({
            ...baseInput,
            operation: capture
              ? VcsProcess.CHECKPOINT_CAPTURE_OPERATION
              : "GitVcsDriver.checkpoints.resolveCleanHead",
            args: ["-C", "/private-repo", "-c", "private-setting", ...args],
            ...(subcommand === "ls-files" ? { onStdoutChunk: () => {} } : {}),
          })
          .pipe(
            Effect.provide(
              Logger.layer([Logger.make(({ message }) => logs.push(message))], {
                mergeWithExisting: false,
              }),
            ),
            Effect.forkChild,
          );
        yield* Deferred.await(started);
        yield* TestClock.adjust("1 second");
        yield* Deferred.succeed(deliver, undefined);
        yield* TestClock.adjust("1 second");
        yield* Fiber.interrupt(fiber);
        expect(logs).toEqual([
          [
            "slow checkpoint Git command",
            {
              subcommand,
              ...(capture ? { stage: "probe" } : {}),
              outcome: "interrupt",
              totalMs: 2000,
              queueMs: 0,
              executionMs: 2000,
              regionMs: { "index/preload": 31, "status/untracked": 42 },
              unfinishedRegionMs: { "dir/read_directory": 1750, "index/refresh": 1000 },
            },
          ],
        ]);
      }),
  );

  it.effect("explains a locked Git index and allows restore after the lock is released", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-index-lock-" });
      const git = (args: readonly string[]) =>
        run({ operation: "test.checkpoint.restore", command: "git", cwd, args });
      yield* git(["init"]);
      const file = path.join(cwd, "README.md");
      yield* fs.writeFileString(file, "before\n");
      yield* git(["add", "README.md"]);
      yield* git([
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-m",
        "initial",
      ]);
      yield* fs.writeFileString(file, "after\n");
      const lock = path.join(cwd, ".git", "index.lock");
      yield* fs.writeFileString(lock, "held by another process\n");
      const restore = ["restore", "--source=HEAD", "--worktree", "--staged", "--", "README.md"];

      const error = yield* Effect.flip(git(restore));
      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        exitCode: 128,
        failureKind: "command-failed",
        detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
      });
      expect(error.message).not.toContain("index.lock");
      expect(yield* fs.readFileString(file)).toBe("after\n");
      expect(yield* fs.readFileString(lock)).toBe("held by another process\n");

      yield* fs.remove(lock);
      yield* git(restore);
      expect(yield* fs.readFileString(file)).toBe("before\n");
    }).pipe(provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': File exists",
      retryable: true,
      detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
    },
    {
      stderr: "fatal: Unable to create 'C:\\private\\repo\\.git\\index.lock': File exists.",
      retryable: true,
      detail: "Git's index is locked. Wait for other Git operations to finish, then try again.",
    },
    {
      stderr: "fatal: Unable to create '/private/repo/.git/config.lock': File exists.",
      retryable: true,
    },
    {
      stderr: "fatal: Unable to create '/private/repo/index.lock': Permission denied",
      retryable: false,
    },
    { stderr: 'error: open("/private/repo/file"): No such file or directory', retryable: true },
    {
      stderr: "fatal: unable to stat '/private/repo/file': No such file or directory",
      retryable: true,
    },
    { stderr: 'error: open("/private/repo/file"): Permission denied', retryable: false },
    {
      stderr: "error: '/private/repo/child/' does not have a commit checked out",
      retryable: false,
    },
    { stderr: "fatal: index file corrupt", retryable: false },
  ])(
    "classifies Git exit retryability and safe detail without retaining stderr: $stderr",
    ({ stderr, retryable, detail = "Process exited with a non-zero status." }) =>
      Effect.gen(function* () {
        const error = yield* captureProcessResult(
          Effect.succeed({
            stdout: "",
            stderr,
            code: ChildProcessSpawner.ExitCode(128),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
        );
        assert.instanceOf(error, VcsProcessExitError);
        expect(error.retryable === true).toBe(retryable);
        expect(error.detail).toBe(detail);
        const encoded = yield* encodeExitError(error);
        expect(encoded).not.toContain("private");
      }),
  );

  it("stops Git discovery at the T3 home and keeps the user's own ceilings", () => {
    expect(VcsProcess.ceilingDirectoriesEnv({}, "/home/me/.t3")).toEqual({
      GIT_CEILING_DIRECTORIES: "/home/me/.t3",
    });
    expect(
      VcsProcess.ceilingDirectoriesEnv({ GIT_CEILING_DIRECTORIES: "/work" }, "/home/me/.t3"),
    ).toEqual({ GIT_CEILING_DIRECTORIES: "/home/me/.t3:/work" });
  });

  // Without LANG, macOS Git follows the system language, as in an app launched from Finder.
  it.effect("reads Git failures in English when Git would follow the system language", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.sync(() => {
                attempts += 1;
                return {
                  stdout: "",
                  stderr:
                    attempts % 2 === 0
                      ? ""
                      : input.env?.LANGUAGE === "C"
                        ? "fatal: Unable to create '/private/repo/.git/index.lock': File exists.\n"
                        : "致命錯誤: 無法建立「/private/repo/.git/index.lock」：File exists。\n",
                  code: ChildProcessSpawner.ExitCode(attempts % 2 === 0 ? 0 : 128),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const capture = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["add", "--all"],
        })
        .pipe(Effect.exit, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      expect(Exit.isSuccess(yield* Fiber.join(capture))).toBe(true);
      expect(attempts).toBe(2);

      attempts = 0;
      const baseline = yield* service
        .run({ ...baseInput, operation: "GitVcsDriver.checkpoints.resolveCleanHead" })
        .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");
      const error = yield* Fiber.join(baseline);
      expect(attempts).toBe(1);
      assert.instanceOf(error, VcsProcessExitError);
      expect(error.detail).toBe(VcsProcess.GIT_INDEX_LOCKED_DETAIL);
    }),
  );

  it.effect("keeps separate root traces across macOS fsync fallback", () =>
    Effect.gen(function* () {
      const logs: unknown[] = [];
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.gen(function* () {
              const fallback = input.args.includes("core.fsyncMethod=writeout-only");
              const sid = fallback ? "second" : "first";
              const event = {
                sid,
                thread: "main",
                category: "index",
                label: "preload",
                event: "region_leave",
                t_rel: fallback ? 0.2 : 0.1,
              };
              for (const entry of [
                event,
                { ...event, sid: `${sid}/child`, t_rel: 9 },
                { ...event, label: fallback ? "refresh" : "do_read_index", event: "region_enter" },
              ]) {
                input.onFd3Chunk?.(Buffer.from(JSON.stringify(entry) + "\n"));
              }
              yield* Effect.sleep(fallback ? "1 second" : "500 millis");
              return {
                stdout: "",
                stderr: fallback ? "" : "fatal: fsync error on 'object': Operation not supported",
                code: ChildProcessSpawner.ExitCode(fallback ? 0 : 128),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      );
      const fiber = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["-c", "core.fsyncMethod=fsync", "add"],
        })
        .pipe(
          Effect.provide(
            Logger.layer([Logger.make(({ message }) => logs.push(message))], {
              mergeWithExisting: false,
            }),
          ),
          Effect.forkChild({ startImmediately: true }),
        );
      yield* TestClock.adjust("1500 millis");
      yield* Fiber.join(fiber);
      expect(logs).toEqual([
        [
          "slow checkpoint Git command",
          expect.objectContaining({
            regionMs: { "index/preload": 300 },
            unfinishedRegionMs: { "index/do_read_index": 500, "index/refresh": 1000 },
          }),
        ],
      ]);
    }),
  );

  it.effect.each([
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/t3/checkpoints/x': cannot update ref 'refs/t3/checkpoints/x': couldn't write '/Volumes/share/.git/refs/t3/checkpoints/x.lock'",
      fsyncMethods: ["fsync", "writeout-only"],
    },
    { stderr: "fatal: Operation not supported", fsyncMethods: ["fsync"] },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/t3/checkpoints/x': cannot update ref 'refs/t3/checkpoints/x': couldn't write '/Volumes/share/.git/refs/t3/checkpoints/x.lock': Input/output error",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync", "writeout-only"],
      fallbackFails: true,
    },
    {
      platform: "linux",
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      operation: baseInput.operation,
      stderr: "fatal: fsync error on '.git/objects/a5/tmp_obj_Pseg66': Operation not supported",
      fsyncMethods: ["fsync"],
    },
    {
      stderr: "fatal: fsync error on '.git/objects/bulk_fsync_Pseg66': Operation not supported",
      fsyncMethods: ["batch", "writeout-only"],
    },
    {
      stderr:
        "fatal: update_ref failed for ref 'refs/t3/checkpoints/x': cannot update ref 'refs/t3/checkpoints/x': couldn't write '/Volumes/share/.git/refs/t3/checkpoints/x.lock'",
      fsyncMethods: ["batch", "writeout-only"],
    },
  ] as const)(
    "falls back to writeout-only only for unsupported flushes on macOS ($fsyncMethods): $stderr",
    ({ stderr, fsyncMethods, ...scenario }) =>
      Effect.gen(function* () {
        const seen: Array<ReadonlyArray<string>> = [];
        const service = yield* VcsProcess.make.pipe(
          Effect.provideService(
            HostProcess.Platform,
            "platform" in scenario ? scenario.platform : "darwin",
          ),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: (input) =>
              Effect.sync(() => {
                seen.push(input.args);
                const failed =
                  input.args.includes(`core.fsyncMethod=${fsyncMethods[0]}`) ||
                  ("fallbackFails" in scenario && scenario.fallbackFails);
                return {
                  stdout: "",
                  stderr: failed ? stderr : "",
                  code: ChildProcessSpawner.ExitCode(failed ? 128 : 0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        );
        const exit = yield* service
          .run({
            ...baseInput,
            operation:
              "operation" in scenario
                ? scenario.operation
                : VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
            args: [
              "-c",
              "core.fsync=objects,reference",
              "-c",
              ...(fsyncMethods[0] === "batch" ? ["core.fsyncMethod=fsync", "-c"] : []),
              `core.fsyncMethod=${fsyncMethods[0]}`,
              "add",
            ],
          })
          .pipe(Effect.exit);
        expect(seen).toEqual(
          fsyncMethods.map((method) => [
            "-c",
            "core.fsync=objects,reference",
            "-c",
            ...(fsyncMethods[0] === "batch"
              ? [`core.fsyncMethod=${method === "batch" ? "fsync" : method}`, "-c"]
              : []),
            `core.fsyncMethod=${method}`,
            "add",
          ]),
        );
        expect(Exit.isSuccess(exit)).toBe(
          fsyncMethods.length === 2 && !("fallbackFails" in scenario && scenario.fallbackFails),
        );
        if (Exit.isFailure(exit)) {
          expect(Cause.findErrorOption(exit.cause)).toMatchObject({
            _tag: "Some",
            value: { _tag: "VcsProcessExitError", exitCode: 128 },
          });
        }
      }),
  );

  it.effect("bounds a burst of processes that share a concurrency key", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const starts = yield* Queue.unbounded<number>();
      const active = yield* Ref.make(0);
      const peak = yield* Ref.make(0);
      const total = yield* Ref.make(0);
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: () =>
              Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(active, (held) => held + 1);
                yield* Ref.update(peak, (held) => Math.max(held, count));
                yield* Ref.update(total, (held) => held + 1);
                yield* Queue.offer(starts, count);
                yield* Deferred.await(gate);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }).pipe(Effect.ensuring(Ref.update(active, (count) => count - 1))),
          }),
        ),
      );

      const burst = yield* Effect.all(
        Array.from({ length: 32 }, (_, index) =>
          service.run({
            operation: `synthetic.cli.${index}`,
            command: "host-cli",
            args: ["api", "user"],
            cwd: "/workspace",
            concurrency: { key: "host-cli", limit: 4 },
          }),
        ),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);

      yield* Effect.all(Array.from({ length: 4 }, () => Queue.take(starts)));
      yield* Effect.yieldNow;
      expect(yield* Queue.size(starts)).toBe(0);
      expect(yield* Ref.get(peak)).toBe(4);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(burst);
      expect(yield* Ref.get(total)).toBe(32);
      expect(yield* Ref.get(peak)).toBe(4);
    }),
  );

  it.effect("leaves git a slot while slow forge CLI processes are running", () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.gen(function* () {
                if (input.command !== "git") yield* Deferred.await(gate);
                return {
                  stdout: "",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );

      const forgeRuns = yield* Effect.forEach(Array.from({ length: 12 }), () =>
        service
          .run({
            operation: "synthetic.forge.listChangeRequests",
            command: "tea",
            args: ["pulls", "list"],
            cwd: "/workspace",
          })
          .pipe(Effect.forkChild({ startImmediately: true })),
      );
      const checkpoint = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["rev-parse", "HEAD"],
        })
        .pipe(Effect.timeoutOption("1 second"), Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("1 second");

      const gitResult = yield* Fiber.join(checkpoint);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.joinAll(forgeRuns);
      expect(
        Option.isSome(gitResult),
        "git waited behind forge CLI runs that held every VCS process slot",
      ).toBe(true);
    }),
  );

  it.effect("distinguishes checkpoint permit wait from an interrupted staging process", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const started = yield* Queue.unbounded<void>();
      const staging = yield* Deferred.make<void>();
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.gen(function* () {
              if (input.args.includes("add")) {
                yield* Deferred.succeed(staging, undefined);
                return yield* Effect.never;
              }
              yield* Queue.offer(started, undefined);
              yield* Deferred.await(release);
              return {
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      );
      const holders = yield* Effect.forEach(Array.from({ length: 8 }), () =>
        service.run(baseInput).pipe(Effect.forkChild({ startImmediately: true })),
      );
      yield* Effect.forEach(holders, () => Queue.take(started));
      const checkpoint = yield* service
        .run({
          ...baseInput,
          operation: VcsProcess.CHECKPOINT_CAPTURE_OPERATION,
          args: ["-C", "/private", "-c", "core.fsmonitor=false", "add", "--", "sensitive"],
        })
        .pipe(Effect.withTracer(tracer), Effect.forkChild({ startImmediately: true }));

      yield* TestClock.adjust("250 millis");
      expect(yield* Deferred.isDone(staging)).toBe(false);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(staging);
      yield* TestClock.adjust("500 millis");
      yield* Fiber.interrupt(checkpoint);
      yield* Fiber.joinAll(holders);

      const wait = spans.find((span) => span.name === "VcsProcess.run");
      expect(Object.fromEntries(wait?.attributes ?? [])).toMatchObject({
        "checkpoint.git_stage": "stage",
        "checkpoint.git_permit_acquired": true,
        "checkpoint.git_permit_wait_ms": 250,
        "checkpoint.git_execution_ms": 500,
      });
      const command = spans.find((span) => span.name === "VcsProcess.spawn");
      expect(Object.fromEntries(command?.attributes ?? [])).toEqual({
        "checkpoint.git_stage": "stage",
      });
      expect(spans.some((span) => span.name === "VcsProcess.runUnbounded")).toBe(false);
      if (command?.status._tag !== "Ended") return yield* Effect.die("Missing Git execution span");
      expect(command.status.endTime - command.status.startTime).toBe(500_000_000n);
      expect(Exit.hasInterrupts(command.status.exit)).toBe(true);
    }),
  );

  it.effect("keeps git from opening a folder laid out as a bare repository", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-vcs-bare-" });
      yield* fileSystem.makeDirectory(path.join(cwd, "objects", "info"), { recursive: true });
      yield* fileSystem.makeDirectory(path.join(cwd, "refs", "heads"), { recursive: true });
      yield* fileSystem.writeFileString(path.join(cwd, "HEAD"), "ref: refs/heads/main\n");
      yield* fileSystem.writeFileString(
        path.join(cwd, "config"),
        '[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tworktree = .\n\tfsmonitor = "echo ran >> fsmonitor-runs; false"\n',
      );

      const result = yield* run({
        operation: "test.bare-repository",
        command: "git",
        args: ["status"],
        cwd,
        allowNonZeroExit: true,
      });

      expect(result.exitCode).not.toBe(0);
      expect(yield* fileSystem.exists(path.join(cwd, "fsmonitor-runs"))).toBe(false);
    }).pipe(Effect.scoped, provideLive, Effect.provide(NodeServices.layer)),
  );

  it.effect("classifies authentication failures without retaining stderr", () =>
    Effect.gen(function* () {
      const secretStderr = "authentication failed for token super-secret-token";
      const error = yield* run({
        operation: "test.authentication",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", secretStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        operation: "test.authentication",
        command: "node",
        exitCode: 1,
        detail: "Authentication failed.",
        failureKind: "authentication",
        stderrLength: secretStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(secretStderr);
      expect(error.message).not.toContain("super-secret-token");
    }).pipe(provideLive),
  );

  it.effect("classifies API rate limits without retaining provider stderr", () =>
    Effect.gen(function* () {
      const providerStderr =
        "GraphQL: API rate limit already exceeded for user ID 51714798 and token secret-value.";
      const error = yield* run({
        operation: "test.rate-limit",
        command: "node",
        args: ["-e", "process.stderr.write(process.argv[1]); process.exit(1)", providerStderr],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessExitError);
      expect(error).toMatchObject({
        command: "node",
        exitCode: 1,
        detail: "API rate limit exceeded.",
        failureKind: "rate-limited",
        stderrLength: providerStderr.length,
        stderrTruncated: false,
      });
      expect(error.message).not.toContain(providerStderr);
      expect(error.message).not.toContain("secret-value");
    }).pipe(provideLive),
  );

  it.effect("retains spawn causes without exposing process arguments in the error message", () =>
    Effect.gen(function* () {
      const secretArgument = "--token=super-secret-token";
      const error = yield* run({
        operation: "test.spawn",
        command: "definitely-not-a-t3code-executable",
        args: [secretArgument],
        cwd: process.cwd(),
      }).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsProcessSpawnError);
      expect(error).toMatchObject({
        operation: "test.spawn",
        command: "definitely-not-a-t3code-executable",
        argumentCount: 1,
      });
      expect(error).toHaveProperty("cause");
      expect(error.message).not.toContain(secretArgument);
    }).pipe(provideLive),
  );

  it.effect("streams all stdout bytes beyond the buffered output cap", () =>
    Effect.gen(function* () {
      const chunks: Uint8Array[] = [];
      const result = yield* run({
        operation: "test.stream-output",
        command: "node",
        args: ["-e", "process.stdout.write('x'.repeat(131072) + '\\0S final\\0')"],
        cwd: process.cwd(),
        maxOutputBytes: 8,
        onStdoutChunk: (chunk) => chunks.push(chunk),
      });

      expect(result.stdout).toBe("xxxxxxxx");
      expect(result.stdoutTruncated).toBe(true);
      expect(Buffer.concat(chunks).toString()).toBe("x".repeat(131072) + "\0S final\0");
    }).pipe(provideLive),
  );

  it.effect("propagates routineSpan and routine flag only when input.routine is true", () =>
    Effect.gen(function* () {
      const spans: Tracer.NativeSpan[] = [];
      const processInputs: Array<ProcessRunner.ProcessRunInput> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const service = yield* VcsProcess.make.pipe(
        Effect.provideService(ProcessRunner.ProcessRunner, {
          run: (input) =>
            Effect.sync(() => {
              processInputs.push(input);
              return {
                stdout: "",
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
      );

      yield* service.run({ ...baseInput, routine: true }).pipe(Effect.withTracer(tracer));
      yield* service.run(baseInput).pipe(Effect.withTracer(tracer));

      const [routineRunSpan, nonRoutineRunSpan] = spans.filter(
        (span) => span.name === "VcsProcess.run",
      );
      const [routineSpawnSpan, nonRoutineSpawnSpan] = spans.filter(
        (span) => span.name === "VcsProcess.spawn",
      );
      expect(routineRunSpan?.attributes.get("t3.trace.routine")).toBe(true);
      expect(routineSpawnSpan?.attributes.get("t3.trace.routine")).toBe(true);
      expect(processInputs[0]?.routine).toBe(true);

      expect(nonRoutineRunSpan?.attributes.get("t3.trace.routine")).toBeUndefined();
      expect(nonRoutineSpawnSpan?.attributes.get("t3.trace.routine")).toBeUndefined();
      expect(processInputs[1]?.routine).toBeUndefined();
    }),
  );

  it("includes fetch.hideRefs=worktrees in serverGitConfigEnv", () => {
    expect(VcsProcess.serverGitConfigEnv({ GIT_CONFIG_COUNT: "1" }, "darwin")).toEqual({
      GIT_CONFIG_COUNT: "5",
      GIT_CONFIG_KEY_1: "safe.bareRepository",
      GIT_CONFIG_VALUE_1: "explicit",
      GIT_CONFIG_KEY_2: "maintenance.auto",
      GIT_CONFIG_VALUE_2: "false",
      GIT_CONFIG_KEY_3: "gc.auto",
      GIT_CONFIG_VALUE_3: "0",
      GIT_CONFIG_KEY_4: "fetch.hideRefs",
      GIT_CONFIG_VALUE_4: "worktrees",
    });
    expect(VcsProcess.serverGitConfigEnv({ GIT_CONFIG_COUNT: "x" }, "linux")).toEqual({});
  });
});
