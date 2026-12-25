// @effect-diagnostics nodeBuiltinImport:off - the spawner's checks are node:fs/promises calls, which the test spies on.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as LaunchedChild from "./launchedChild.ts";
import * as NonBlockingSpawner from "./NonBlockingSpawner.ts";

vi.mock("node:fs/promises", { spy: true });

const hostPath = process.env.PATH;

const wrapped = NonBlockingSpawner.layer.pipe(Layer.provideMerge(NodeServices.layer));

/** What a caller sees of a command: its output, or the error of a spawn that failed. */
const outcome = (command: ChildProcess.Command) =>
  ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.string(command)).pipe(
    Effect.match({
      onSuccess: (output) => ({ output }),
      onFailure: (error) => ({ reason: error.reason._tag, message: error.message }),
    }),
    Effect.catchDefect((defect) =>
      Effect.succeed({
        defect: defect instanceof Error ? { ...defect, message: defect.message } : defect,
      }),
    ),
  );

describe.skipIf(HostProcess.Platform.defaultValue() !== "linux")("NonBlockingSpawner", () => {
  it.live("gives callers what the native spawner gives them", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      for (const [file, mode] of [
        ["stale/tool", 0o644],
        ["fresh/tool", 0o755],
        ["target/bin/tool", 0o755],
        // GNU env reads a lone `-` as -i and `NAME=value` as an assignment, even after `--`.
        ["fresh/-", 0o755],
        ["fresh/launch=stable", 0o755],
      ] as const) {
        yield* fileSystem.makeDirectory(`${root}/${file.slice(0, file.lastIndexOf("/"))}`, {
          recursive: true,
        });
        yield* fileSystem.writeFileString(`${root}/${file}`, `#!/bin/sh\necho ${file} "$@"\n`);
        yield* fileSystem.chmod(`${root}/${file}`, mode);
      }
      yield* fileSystem.writeFileString(`${root}/orphan`, `#!${root}/missing-interpreter\n`);
      yield* fileSystem.chmod(`${root}/orphan`, 0o755);
      for (const [file, target] of [
        ["hop-missing", `${root}/missing-interpreter`],
        ["wrap-missing", `${root}/hop-missing`],
        ["hop-non-exec", `${root}/stale/tool`],
        ["wrap-non-exec", `${root}/hop-non-exec`],
        ["hop-dir", `${root}/dironly/tool`],
        ["wrap-dir", `${root}/hop-dir`],
        ["chain-0", "/bin/sh"],
        ["mchain-0", `${root}/missing-interpreter`],
        ...[1, 2, 3, 4, 5].flatMap((i) => [
          [`chain-${i}`, `${root}/chain-${i - 1}`] as const,
          [`mchain-${i}`, `${root}/mchain-${i - 1}`] as const,
        ]),
      ] as const) {
        yield* fileSystem.writeFileString(`${root}/${file}`, `#!${target}\n`);
        yield* fileSystem.chmod(`${root}/${file}`, 0o755);
      }
      // Linux reads 256 bytes and refuses an interpreter cut off there, so execvp runs `wrap-long`
      // with the shell.
      yield* fileSystem.writeFileString(`${root}/long-hop`, `#!${"/long".repeat(53)}/sh\n`);
      yield* fileSystem.writeFileString(`${root}/wrap-long`, `#!${root}/long-hop\necho outer\n`);
      yield* fileSystem.chmod(`${root}/long-hop`, 0o755);
      yield* fileSystem.chmod(`${root}/wrap-long`, 0o755);
      yield* fileSystem.makeDirectory(`${root}/target/subdir`);
      yield* fileSystem.makeDirectory(`${root}/dironly/tool`, { recursive: true });
      yield* fileSystem.symlink(`${root}/target/subdir`, `${root}/link`);
      const PATH = `${root}/stale:${root}/fresh`;
      const directory = ChildProcess.make(`${root}/dironly/tool`, []);
      // Kernels refuse to exec a directory with EACCES, which the spawner mirrors, or with
      // EISDIR, which no access check can predict.
      const directoryOutcome = yield* outcome(directory).pipe(Effect.provide(NodeServices.layer));
      const directoryDenied =
        "reason" in directoryOutcome && directoryOutcome.reason === "PermissionDenied";
      const directoryCases = directoryDenied
        ? {
            "a directory in PATH": ChildProcess.make("tool", [], {
              env: { PATH: `${root}/dironly` },
            }),
            "a directory before an executable in PATH": ChildProcess.make("tool", [], {
              env: { PATH: `${root}/dironly:${root}/fresh` },
            }),
            "an explicit path to a directory": directory,
          }
        : {};

      const chainedMissing = ChildProcess.make(`${root}/wrap-missing`, []);
      // Some hosts fail a script whose interpreter is a script with an errno other than the
      // ENOENT, EACCES and ELOOP Linux gives, which no access check can predict.
      const chainedMissingOutcome = yield* outcome(chainedMissing).pipe(
        Effect.provide(NodeServices.layer),
      );
      const chainedCases =
        "reason" in chainedMissingOutcome && chainedMissingOutcome.reason === "NotFound"
          ? {
              "a script chained to a missing interpreter": chainedMissing,
              "a script chained to a non-executable interpreter": ChildProcess.make(
                `${root}/wrap-non-exec`,
                [],
              ),
              "a six-script shebang chain": ChildProcess.make(`${root}/chain-5`, []),
              "a script chained to a truncated interpreter": ChildProcess.make(
                `${root}/wrap-long`,
                [],
              ),
              "a six-script chain to a missing interpreter": ChildProcess.make(
                `${root}/mchain-5`,
                [],
              ),
              ...(directoryDenied
                ? {
                    "a script chained to a directory interpreter": ChildProcess.make(
                      `${root}/wrap-dir`,
                      [],
                    ),
                  }
                : {}),
            }
          : {};

      const commands = {
        "enters the cwd": ChildProcess.make("pwd", ["-P"], { cwd: root }),
        "keeps argv": ChildProcess.make(
          "printf",
          ["%s\\n", "-n", "--", "a b", `it's "quoted"`, "$HOME", "; exit 3", "", "A=b"],
          { cwd: root },
        ),
        // dash would drop the exported function and add PWD and OLDPWD.
        "keeps the environment": ChildProcess.make("env", [], {
          cwd: root,
          env: { PATH: hostPath, A: "1", "BASH_FUNC_x%%": "() {  echo exported\n}" },
        }),
        "skips a non-executable PATH entry": ChildProcess.make("tool", [], { env: { PATH } }),
        "resolves `..` in PATH after a symlink": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/link/../bin` },
        }),
        "searches PATH relative to the cwd": ChildProcess.make("tool", [], {
          cwd: root,
          env: { PATH: "fresh" },
        }),
        "a command named -": ChildProcess.make("-", [], { cwd: root, env: { PATH } }),
        "a command containing =": ChildProcess.make("launch=stable", [], { env: { PATH } }),
        "shell mode": ChildProcess.make('pwd -P; echo "$0" "a  b"', [], { cwd: root, shell: true }),
        "a pipeline": ChildProcess.make("printf", ["a\\nb\\n"], { cwd: root }).pipe(
          ChildProcess.pipeTo(ChildProcess.make("tail", ["-n", "1"])),
        ),
        "a missing command": ChildProcess.make("t3code-missing-command", ["--version"]),
        "a missing command with a regular file in PATH": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/fresh/tool:${root}/target` },
        }),
        "a missing command with a regular file last in PATH": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/target:${root}/fresh/tool` },
        }),
        "an explicit path through a regular file": ChildProcess.make(`${root}/fresh/tool/x`, []),
        "a NUL argument takes precedence over ENOTDIR": ChildProcess.make(`${root}/fresh/tool/x`, [
          "invalid\0argument",
        ]),
        "a redacted NUL argument takes precedence over ENOTDIR": ChildProcess.make(
          `${root}/fresh/tool/x`,
          [Redacted.make("invalid\0argument")],
        ),
        "a NUL cwd": ChildProcess.make("true", [], { cwd: `${root}/invalid\0cwd` }),
        "a NUL env value takes precedence over ENOTDIR": ChildProcess.make(
          `${root}/fresh/tool/x`,
          [],
          { env: { INVALID: "invalid\0value" } },
        ),
        "a NUL env key takes precedence over a missing command": ChildProcess.make(
          "t3code-missing-command",
          [],
          { env: { "INVALID\0KEY": "1" } },
        ),
        "a missing command in a cwd": ChildProcess.make("t3code-missing-command", [], {
          cwd: root,
        }),
        "a non-executable command": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/stale` },
        }),
        "a script whose interpreter is missing": ChildProcess.make(`${root}/orphan`, []),
        "a missing explicit path": ChildProcess.make("./missing", [], { cwd: root }),
        "a non-executable explicit path": ChildProcess.make(`${root}/stale/tool`, []),
        "a missing cwd": ChildProcess.make("true", [], { cwd: `${root}/missing` }),
        // The native check sees `missing`, although the path resolves to an existing directory.
        "a cwd through a missing directory": ChildProcess.make("true", [], {
          cwd: `${root}/missing/..`,
        }),
        ...directoryCases,
        ...chainedCases,
      };
      for (const [name, command] of Object.entries(commands)) {
        const native = yield* outcome(command).pipe(Effect.provide(NodeServices.layer));
        expect(yield* outcome(command).pipe(Effect.provide(wrapped)), name).toEqual(native);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("hands the native spawner only `env`, never a cwd or a command to look up", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped();
      const received: Array<ChildProcess.StandardCommand> = [];
      const record = (command: ChildProcess.Command): void => {
        if (command._tag === "StandardCommand") received.push(command);
        else [command.left, command.right].forEach(record);
      };
      const recording = Layer.effect(
        ChildProcessSpawner.ChildProcessSpawner,
        Effect.map(ChildProcessSpawner.ChildProcessSpawner, (native) =>
          ChildProcessSpawner.make((command) => {
            record(command);
            return native.spawn(command);
          }),
        ),
      ).pipe(Layer.provideMerge(NodeServices.layer));
      const commands = [
        ChildProcess.make("true", [], { cwd: directory }),
        ChildProcess.make("true", []),
        ChildProcess.make("/bin/true", []),
        ChildProcess.make("t3code-missing-command", []),
        ChildProcess.make("true", [], { cwd: directory, shell: true }),
        ChildProcess.make("printf", ["a"], { cwd: directory }).pipe(
          ChildProcess.pipeTo(ChildProcess.make("cat", [], { cwd: directory })),
        ),
        ChildProcess.make("true", [], {
          cwd: directory,
          env: { "INVALID\0KEY": undefined },
        }),
      ];
      yield* Effect.forEach(commands, (command) =>
        ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.exitCode(command)).pipe(
          Effect.exit,
        ),
      ).pipe(Effect.provide(NonBlockingSpawner.layer.pipe(Layer.provide(recording))));

      expect(received.map((command) => [command.command, command.options.cwd])).toEqual(
        Array.from({ length: 7 }, () => ["/usr/bin/env", undefined]),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("checks at most two paths at once, however many directories hang", () =>
    Effect.gen(function* () {
      const allArrived = yield* Deferred.make<void>();
      let arrivals = 0;
      // Each spawn resolves its cwd, then starts its check within microtasks.
      const arrivalPath = Layer.effect(
        Path.Path,
        Effect.map(Path.Path, (path) => ({
          ...path,
          resolve: (...segments: ReadonlyArray<string>) => {
            if (++arrivals === 3) setImmediate(() => Deferred.doneUnsafe(allArrived, Effect.void));
            return path.resolve(...segments);
          },
        })),
      );
      const hung: Array<() => void> = [];
      let releasing = false;
      let running = 0;
      let mostRunning = 0;
      using _access = vi.spyOn(NodeFSP, "access").mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            mostRunning = Math.max(mostRunning, ++running);
            const fail = () => {
              running--;
              reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
            };
            if (releasing) fail();
            else hung.push(fail);
          }),
      );
      const spawns = yield* Effect.forEach(
        ["a", "b", "c"],
        (name) =>
          ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
            spawner.exitCode(ChildProcess.make("true", [], { cwd: `/t3code-hung/${name}` })),
          ).pipe(Effect.flip),
        { concurrency: "unbounded" },
      ).pipe(
        Effect.provide(
          NonBlockingSpawner.layer.pipe(
            Layer.provide(arrivalPath),
            Layer.provide(NodeServices.layer),
          ),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(allArrived);
      expect(mostRunning).toBe(2);
      releasing = true;
      for (const fail of hung.splice(0)) fail();
      yield* Fiber.join(spawns);
      expect(mostRunning).toBe(2);
    }),
  );

  it.live("repeated launches check only the binary found before, until it changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
      const binary = `${root}/bin/true`;
      yield* fileSystem.makeDirectory(`${root}/bin`);
      yield* fileSystem.copyFile("/bin/true", binary);
      yield* fileSystem.chmod(binary, 0o755);
      const stale = `${root}/stale/true`;
      yield* fileSystem.makeDirectory(`${root}/stale`);
      yield* fileSystem.writeFileString(stale, "");
      yield* fileSystem.chmod(stale, 0o644);
      const probed: Array<string> = [];
      const defaultAccess = NonBlockingSpawner.AccessProbe.defaultValue();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let hold = false;
      const probe: typeof defaultAccess = async (target, mode) => {
        probed.push(target.toString());
        if (hold) {
          hold = false;
          started.resolve();
          await release.promise;
        }
        return defaultAccess(target, mode);
      };
      const command = ChildProcess.make("true", [], {
        cwd: root,
        env: { PATH: `${root}/stale:${root}/bin` },
      });
      yield* Effect.gen(function* () {
        const launch = ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
          spawner.exitCode(command),
        );
        expect(yield* launch).toBe(0);
        expect(probed).toEqual(expect.arrayContaining([stale, binary]));

        probed.length = 0;
        hold = true;
        const fork = launch.pipe(Effect.forkChild({ startImmediately: true }));
        const first = yield* fork;
        yield* Effect.promise(() => started.promise);
        // The first check is running, so the callers behind it share the next one.
        const others = yield* Effect.all([fork, fork, fork]);
        yield* Fiber.interrupt(others[0]);
        release.resolve();
        for (const fiber of [first, others[1], others[2]]) {
          expect(yield* Fiber.join(fiber)).toBe(0);
        }
        expect(probed.filter((path) => path === root)).toHaveLength(2);
        expect(probed).not.toContain(stale);
        expect(probed).not.toContain(binary);

        yield* fileSystem.chmod(binary, 0o644);
        expect(yield* outcome(command)).toMatchObject({ reason: "PermissionDenied" });
        yield* fileSystem.remove(binary);
        yield* fileSystem.remove(stale);
        expect(yield* outcome(command)).toMatchObject({ reason: "NotFound" });
      }).pipe(
        Effect.ensuring(Effect.sync(() => release.resolve())),
        Effect.provideService(NonBlockingSpawner.AccessProbe, probe),
        Effect.provide(wrapped),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live(
    "drops queued path checks on interruption while keeping running slots until access settles",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
        const hungA = `${root}/hung-a`;
        const hungB = `${root}/hung-b`;
        const hungC = `${root}/hung-c`;
        const queuedD = `${root}/queued-d`;
        const healthy = `${root}/healthy`;
        for (const dir of [hungA, hungB, hungC, queuedD, healthy]) {
          yield* fileSystem.makeDirectory(dir);
        }
        const skippedInterpreter = `${root}/skipped-interpreter`;
        const hungBScript = `${hungB}/script`;
        yield* fileSystem.writeFileString(hungBScript, `#!${skippedInterpreter}\n`);
        yield* fileSystem.chmod(hungBScript, 0o755);

        const startedA = Promise.withResolvers<void>();
        const startedB = Promise.withResolvers<void>();
        const releaseA = Promise.withResolvers<void>();
        const releaseB = Promise.withResolvers<void>();
        const probed: Array<string> = [];
        const defaultAccess = NonBlockingSpawner.AccessProbe.defaultValue();
        let blockedFirstA = false;

        const probe: typeof defaultAccess = async (target, mode) => {
          const targetPath = target.toString();
          probed.push(targetPath);
          if (targetPath === hungA && !blockedFirstA) {
            blockedFirstA = true;
            startedA.resolve();
            await releaseA.promise;
          } else if (targetPath === hungBScript) {
            startedB.resolve();
            await releaseB.promise;
          }
          return defaultAccess(target, mode);
        };

        const runTrue = (cwd: string) =>
          ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
            spawner.exitCode(ChildProcess.make("true", [], { cwd })),
          );
        const runHungBScript = ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
          spawner.exitCode(ChildProcess.make(hungBScript, [])),
        );

        yield* Effect.gen(function* () {
          // Saturate both CHECK_LIMIT slots: one F_OK cwd check and one X_OK shebang script check.
          const runningA = yield* runTrue(hungA).pipe(Effect.forkChild({ startImmediately: true }));
          const runningB = yield* runHungBScript.pipe(Effect.forkChild({ startImmediately: true }));
          yield* Effect.promise(() => Promise.all([startedA.promise, startedB.promise]));

          // Queue callers behind a running directory and in the global wait queue, then interrupt them.
          const queuedSameDirCancelled = yield* runTrue(hungA).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          const queuedSameDirLive = yield* runTrue(hungA).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          const queuedOtherDir = yield* runTrue(hungC).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          // Also queue two callers for queuedD and interrupt only the first so the second must be promoted.
          const queuedDFirst = yield* runTrue(queuedD).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          const queuedDSecond = yield* runTrue(`${queuedD}/`).pipe(
            Effect.forkChild({ startImmediately: true }),
          );
          const healthyFiber = yield* runTrue(healthy).pipe(
            Effect.forkChild({ startImmediately: true }),
          );

          yield* Fiber.interrupt(queuedSameDirCancelled);
          yield* Fiber.interrupt(queuedOtherDir);
          yield* Fiber.interrupt(queuedDFirst);

          // Interrupting in-flight checks must not free their slots before the underlying access settles.
          yield* Fiber.interrupt(runningA);
          yield* Fiber.interrupt(runningB);
          expect(probed).not.toContain(healthy);
          expect(probed).not.toContain(queuedD);

          // Releasing only B frees one global slot while A still holds its directory lock.
          releaseB.resolve();
          expect(yield* Fiber.join(healthyFiber)).toBe(0);
          expect(yield* Fiber.join(queuedDSecond)).toBe(0);
          expect(probed.filter((path) => path === hungA)).toHaveLength(1);
          expect(probed).not.toContain(skippedInterpreter);

          releaseA.resolve();
          expect(yield* Fiber.join(queuedSameDirLive)).toBe(0);

          expect(probed.filter((path) => path === hungA)).toHaveLength(2);
          expect(probed.filter((path) => path === hungBScript)).toHaveLength(1);
          expect(probed.filter((path) => path === hungC)).toHaveLength(0);
          expect(probed).not.toContain(queuedD);
          expect(probed.filter((path) => path === `${queuedD}/`)).toHaveLength(1);
          expect(probed).not.toContain(skippedInterpreter);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              releaseA.resolve();
              releaseB.resolve();
            }),
          ),
          Effect.provideService(NonBlockingSpawner.AccessProbe, probe),
          Effect.provide(wrapped),
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("cancels a killed launch only until the native spawn begins", () =>
    Effect.gen(function* () {
      const native = yield* ChildProcessSpawner.ChildProcessSpawner;
      const launched = Promise.withResolvers<void>();
      const acknowledge = Promise.withResolvers<void>();
      const checking = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let launches = 0;
      // The process runs before the launcher reports its pid.
      const delayed = ChildProcessSpawner.make((command) =>
        Effect.tap(native.spawn(command), () => {
          launches++;
          launched.resolve();
          return Effect.promise(() => acknowledge.promise);
        }),
      );
      const start = Effect.fnUntraced(
        function* (cwd: string | undefined) {
          const launch = LaunchedChild.makeLaunch(yield* ChildProcessSpawner.ChildProcessSpawner);
          const child = launch("sleep", ["60"], { cwd, stdio: ["ignore", "ignore", "ignore"] });
          const exit = new Promise<NodeJS.Signals | null>((resolve) => {
            child.once("exit", (_code: number | null, signal: NodeJS.Signals | null) =>
              resolve(signal),
            );
          });
          return { child, exit };
        },
        Effect.provide(
          Layer.fresh(NonBlockingSpawner.layer).pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, delayed)),
          ),
        ),
      );

      const started = yield* start(undefined);
      yield* Effect.promise(() => launched.promise);
      started.child.kill("SIGKILL");
      acknowledge.resolve();
      expect(yield* Effect.promise(() => started.exit)).toBe("SIGKILL");
      expect(started.child.pid).toBeGreaterThan(0);

      // A path check that hangs in the root keeps the next launch there waiting.
      const hung = yield* ChildProcessSpawner.ChildProcessSpawner.use((spawner) =>
        spawner.exitCode(ChildProcess.make("true", [], { cwd: "/" })),
      ).pipe(
        Effect.provideService(NonBlockingSpawner.AccessProbe, () => {
          checking.resolve();
          return release.promise;
        }),
        Effect.provide(wrapped),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.promise(() => checking.promise);
      const waiting = yield* start("/");
      waiting.child.kill("SIGTERM");
      expect(yield* Effect.promise(() => waiting.exit)).toBe("SIGTERM");
      expect(waiting.child.pid).toBeUndefined();
      expect(launches).toBe(1);
      release.resolve();
      yield* Fiber.interrupt(hung);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
