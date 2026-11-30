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
      yield* fileSystem.makeDirectory(`${root}/target/subdir`);
      yield* fileSystem.makeDirectory(`${root}/dironly/tool`, { recursive: true });
      yield* fileSystem.symlink(`${root}/target/subdir`, `${root}/link`);
      const PATH = `${root}/stale:${root}/fresh`;
      const directory = ChildProcess.make(`${root}/dironly/tool`, []);
      // Kernels refuse to exec a directory with EACCES, which the spawner mirrors, or with
      // EISDIR, which no access check can predict.
      const directoryCases =
        "reason" in (yield* outcome(directory).pipe(Effect.provide(NodeServices.layer)))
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
        "a missing command in a cwd": ChildProcess.make("t3code-missing-command", [], {
          cwd: root,
        }),
        "a non-executable command": ChildProcess.make("tool", [], {
          env: { PATH: `${root}/stale` },
        }),
        "a missing explicit path": ChildProcess.make("./missing", [], { cwd: root }),
        "a non-executable explicit path": ChildProcess.make(`${root}/stale/tool`, []),
        "a missing cwd": ChildProcess.make("true", [], { cwd: `${root}/missing` }),
        // The native check sees `missing`, although the path resolves to an existing directory.
        "a cwd through a missing directory": ChildProcess.make("true", [], {
          cwd: `${root}/missing/..`,
        }),
        ...directoryCases,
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
      ];
      yield* Effect.forEach(commands, (command) =>
        ChildProcessSpawner.ChildProcessSpawner.use((spawner) => spawner.exitCode(command)).pipe(
          Effect.exit,
        ),
      ).pipe(Effect.provide(NonBlockingSpawner.layer.pipe(Layer.provide(recording))));

      expect(received.map((command) => [command.command, command.options.cwd])).toEqual(
        Array.from({ length: 6 }, () => ["/usr/bin/env", undefined]),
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

  it.live("lets a healthy retry queue when the preceding launch was canceled", () =>
    Effect.gen(function* () {
      const first = "/bin/true";
      const second = "/t3code-hung/b/tool";
      const waiter = "/t3code-hung/c/tool";
      const access = yield* holdAccess([first, second, waiter]);
      for (const path of [first, second]) {
        yield* launch(path);
        yield* access.started(path);
      }
      yield* launch(waiter);
      yield* Fiber.interrupt(yield* launch("/bin/canceled"));
      const retry = yield* launch("/bin/echo", ["ready"]);

      access.release(first);
      yield* access.started(waiter);
      yield* nextTurn;
      const later = yield* launch("/usr/bin/true");
      yield* nextTurn;
      access.release(waiter);

      expect(yield* Fiber.join(retry)).toEqual({ output: "ready\n" });
      expect(yield* Fiber.join(later)).toEqual({ output: "" });
      expect(access.checked).toEqual([first, second, waiter, "/bin/echo", "/usr/bin/true"]);
    }).pipe(Effect.scoped, Effect.provide(wrapped)),
  );

  it.live("lets a retry queue when the preceding launch was canceled in the global queue", () =>
    Effect.gen(function* () {
      const hung = ["/t3code-hung/a/tool", "/t3code-hung/b/tool"] as const;
      const retryPath = "/bin/echo";
      const laterPath = "/t3code-hung/d/tool";
      const access = yield* holdAccess([...hung, retryPath, laterPath]);
      for (const path of hung) {
        yield* launch(path);
        yield* access.started(path);
      }
      const canceled = yield* launch("/bin/canceled");
      yield* nextTurn;
      yield* Fiber.interrupt(canceled);
      const retry = yield* launch(retryPath, ["ready"]);
      yield* nextTurn;
      yield* launch(laterPath);
      yield* nextTurn;
      expect(access.checked).toEqual(hung);
      access.release(hung[0]);

      const nextCheck = yield* Effect.raceFirst(
        access.started(retryPath).pipe(Effect.as(retryPath)),
        access.started(laterPath).pipe(Effect.as(laterPath)),
      );
      expect(nextCheck).toBe(retryPath);
      expect(access.checked).toEqual([...hung, retryPath]);
      access.release(retryPath);
      expect(yield* Fiber.join(retry)).toEqual({ output: "ready\n" });
    }).pipe(Effect.scoped, Effect.provide(wrapped)),
  );
});

/** Starts a command in the background, as a launch a caller can cancel. */
const launch = (command: string, args: ReadonlyArray<string> = []) =>
  outcome(ChildProcess.make(command, args)).pipe(Effect.forkChild({ startImmediately: true }));

// oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- Drain the directory handoff microtasks without waiting for elapsed time.
const nextTurn = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

/** Holds `access` on each of `paths` until released or the scope closes; other paths pass. */
const holdAccess = (paths: ReadonlyArray<string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const holds = new Map(
        paths.map((path) => [
          path,
          { started: Promise.withResolvers<void>(), released: Promise.withResolvers<void>() },
        ]),
      );
      const checked: Array<string> = [];
      const spy = vi.spyOn(NodeFSP, "access").mockImplementation(async (path) => {
        checked.push(String(path));
        const hold = holds.get(String(path));
        hold?.started.resolve();
        await hold?.released.promise;
      });
      return {
        checked,
        started: (path: string) => Effect.promise(async () => holds.get(path)?.started.promise),
        release: (path: string) => holds.get(path)?.released.resolve(),
        restore: () => {
          for (const hold of holds.values()) hold.released.resolve();
          spy.mockRestore();
        },
      };
    }),
    (access) => Effect.sync(access.restore),
  );
