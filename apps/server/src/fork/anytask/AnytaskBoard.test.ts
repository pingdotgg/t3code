import * as NodeServices from "@effect/platform-node/NodeServices";
import { ANYTASK_WS_METHODS, AuthFilesystemReadScope } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { requiredScopeForRpcMethod } from "../../auth/RpcAuthorization.ts";
import {
  AnytaskBoard,
  type AnytaskCliResult,
  type AnytaskCliRunner,
  buildCliEnv,
  layerFromRunner,
  makeCliRunner,
  MAX_WIRE_ACTIVE_TASKS,
  MAX_WIRE_DONE_TASKS,
} from "./AnytaskBoard.ts";

interface RawTaskFixture {
  id: string;
  title: string;
  overview?: string | null;
  state: "todo" | "in_progress" | "blocked" | "done";
  projects: string[];
  thread_key: string | null;
  status: string | null;
  ask: string | null;
  created_at: string;
  updated_at: string;
  body: string;
}

function makeRawTask(overrides: Partial<RawTaskFixture> = {}): RawTaskFixture {
  return {
    id: "t-1",
    title: "Implement dashboard",
    state: "in_progress",
    projects: ["t3code"],
    thread_key: null,
    status: "Writing service",
    ask: null,
    created_at: "2026-11-29T10:00:00.000000Z",
    updated_at: "2026-11-29T12:00:00.000000Z",
    body: "Detailed task body",
    ...overrides,
  };
}

function makeFakeRunner(initial: {
  listResult: AnytaskCliResult;
  activeListResult?: AnytaskCliResult;
  showById?: Record<string, AnytaskCliResult>;
}) {
  let listResult = initial.listResult;
  let activeListResult = initial.activeListResult;
  const showById = new Map<string, AnytaskCliResult>(Object.entries(initial.showById ?? {}));
  const runCalls: Array<ReadonlyArray<string>> = [];

  const runner: AnytaskCliRunner = {
    run: (args) =>
      Effect.sync(() => {
        runCalls.push(args);
        if (args[0] === "list") {
          if (!args.includes("--all") && activeListResult !== undefined) {
            return activeListResult;
          }
          return listResult;
        }
        if (args[0] === "show") {
          const id = args.at(-1) ?? "";
          return (
            showById.get(id) ?? {
              _tag: "error",
              message: `anytask: task not found: ${id}`,
              stderr: `anytask: task not found: ${id}`,
            }
          );
        }
        return { _tag: "error", message: `unexpected args: ${args.join(" ")}` };
      }),
  };

  return {
    runner,
    runCalls,
    setListResult(next: AnytaskCliResult) {
      listResult = next;
    },
    setActiveListResult(next: AnytaskCliResult | undefined) {
      activeListResult = next;
    },
  };
}

describe("AnytaskBoard", () => {
  it("gates all anytask RPC methods on filesystem:read", () => {
    expect(requiredScopeForRpcMethod(ANYTASK_WS_METHODS.getBoard)).toBe(AuthFilesystemReadScope);
    expect(requiredScopeForRpcMethod(ANYTASK_WS_METHODS.readTask)).toBe(AuthFilesystemReadScope);
  });

  it.live("forces UTF-8 Python stdio and appends ~/.local/bin when no explicit binary is set", () =>
    Effect.gen(function* () {
      const pathService = yield* Path.Path;
      const winEnv = buildCliEnv(
        { Path: "C:\\Windows" },
        false,
        "C:\\Users\\dev",
        pathService,
        "win32",
      );
      expect(winEnv.PYTHONUTF8).toBe("1");
      expect(winEnv.PYTHONIOENCODING).toBe("utf-8");
      expect(winEnv.Path).toContain(pathService.join("C:\\Users\\dev", ".local", "bin"));

      const explicitEnv = buildCliEnv(
        { PATH: "/usr/bin" },
        true,
        "/home/dev",
        pathService,
        "linux",
      );
      expect(explicitEnv.PYTHONUTF8).toBe("1");
      expect(explicitEnv.PYTHONIOENCODING).toBe("utf-8");
      expect(explicitEnv.PATH).toBe("/usr/bin");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live(
    "strips task bodies, preserves microsecond ordering, prioritizes blocked tasks, and reserves per-project done items",
    () => {
      const isoAtMinute = (minuteOffset: number): string => {
        const hours = Math.floor(minuteOffset / 60);
        const minutes = minuteOffset % 60;
        return `2026-11-01T${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:00.000000Z`;
      };
      const rawTasks: Array<RawTaskFixture> = [
        // Older blocked task must survive even when MAX_WIRE_ACTIVE_TASKS newer todo tasks exist.
        makeRawTask({
          id: "t-1",
          state: "blocked",
          ask: "Need decision",
          updated_at: "2026-10-01T00:00:00.000000Z",
          body: "secret body",
        }),
        ...Array.from({ length: MAX_WIRE_ACTIVE_TASKS }, (_, index) =>
          makeRawTask({
            id: `t-${2 + index}`,
            title: `Todo ${index + 1}`,
            state: "todo",
            updated_at: isoAtMinute(10 + index),
            body: "   ",
          }),
        ),
        // Two completions in the same millisecond with different microsecond fractions.
        makeRawTask({
          id: "t-600",
          title: "Earlier in ms",
          state: "done",
          projects: ["micro"],
          updated_at: "2026-11-30T00:00:00.123100Z",
        }),
        makeRawTask({
          id: "t-601",
          title: "Later in ms",
          state: "done",
          projects: ["micro"],
          updated_at: "2026-11-30T00:00:00.123900Z",
        }),
        // Quiet project older done tasks must survive when busy project exceeds MAX_WIRE_DONE_TASKS.
        ...Array.from({ length: 5 }, (_, index) =>
          makeRawTask({
            id: `t-${700 + index}`,
            title: `Quiet done ${index + 1}`,
            state: "done",
            projects: ["quiet-project"],
            updated_at: isoAtMinute(index),
            body: "quiet archived body",
          }),
        ),
        ...Array.from({ length: MAX_WIRE_DONE_TASKS + 20 }, (_, index) =>
          makeRawTask({
            id: `t-${1000 + index}`,
            title: `Busy done ${index + 1}`,
            state: "done",
            projects: ["busy-project"],
            updated_at: isoAtMinute(100 + index),
            body: "archived body",
          }),
        ),
      ];
      const fake = makeFakeRunner({
        listResult: { _tag: "ok", stdout: JSON.stringify(rawTasks) },
      });

      return Effect.gen(function* () {
        const board = yield* AnytaskBoard;
        const snapshot = yield* board.getBoard;

        expect(snapshot.status).toBe("ready");
        expect(snapshot.message).toBeNull();
        const activeTasks = snapshot.tasks.filter((task) => task.state !== "done");
        expect(activeTasks).toHaveLength(MAX_WIRE_ACTIVE_TASKS);
        expect(activeTasks[0]?.id).toBe("t-1");
        expect(activeTasks[0]?.hasBody).toBe(true);
        expect("body" in activeTasks[0]!).toBe(false);
        expect(activeTasks[1]?.hasBody).toBe(false);

        const doneTasks = snapshot.tasks.filter((task) => task.state === "done");
        expect(doneTasks).toHaveLength(MAX_WIRE_DONE_TASKS);
        expect(snapshot.totalDoneCount).toBe(MAX_WIRE_DONE_TASKS + 27);
        // Microsecond precision places t-601 (.123900) before t-600 (.123100).
        expect(doneTasks[0]?.id).toBe("t-601");
        expect(doneTasks[1]?.id).toBe("t-600");
        expect(doneTasks.filter((task) => task.projects.includes("quiet-project"))).toHaveLength(5);
      }).pipe(Effect.provide(layerFromRunner(fake.runner)));
    },
  );

  it.live(
    "falls back to active-only list with null totalDoneCount when archive exceeds size limit or times out",
    () => {
      const fake = makeFakeRunner({
        listResult: { _tag: "size_limit", message: "anytask output exceeded size limit." },
        activeListResult: {
          _tag: "ok",
          stdout: JSON.stringify([makeRawTask({ id: "t-7", title: "Active task" })]),
        },
      });

      return Effect.gen(function* () {
        const board = yield* AnytaskBoard;
        const fromSizeLimit = yield* board.getBoard;
        expect(fromSizeLimit.status).toBe("ready");
        expect(fromSizeLimit.totalDoneCount).toBeNull();
        expect(fromSizeLimit.message).toContain("active tasks only");
        expect(fromSizeLimit.tasks.map((task) => task.id)).toEqual(["t-7"]);

        fake.setListResult({ _tag: "timeout", message: "anytask command timed out." });
        const fromTimeout = yield* board.getBoard;
        expect(fromTimeout.status).toBe("ready");
        expect(fromTimeout.totalDoneCount).toBeNull();
        expect(fromTimeout.tasks.map((task) => task.id)).toEqual(["t-7"]);

        expect(fake.runCalls).toEqual([
          ["list", "--all", "--json"],
          ["list", "--json"],
          ["list", "--all", "--json"],
          ["list", "--json"],
        ]);
      }).pipe(Effect.provide(layerFromRunner(fake.runner)));
    },
  );

  it.live(
    "preserves every project's newest completion up to the 200-item done cap before reserving global top 10",
    () => {
      const rawTasks: Array<RawTaskFixture> = [
        ...Array.from({ length: 10 }, (_, index) =>
          makeRawTask({
            id: `t-${index + 1}`,
            title: `Newest ${index + 1}`,
            state: "done",
            projects: ["p-000"],
            updated_at: `2026-11-30T01:${String(index).padStart(2, "0")}:00.000000Z`,
          }),
        ),
        ...Array.from({ length: 194 }, (_, index) =>
          makeRawTask({
            id: `t-${index + 20}`,
            title: `Other project ${index + 1}`,
            state: "done",
            projects: [`p-${String(index + 1).padStart(3, "0")}`],
            updated_at: `2026-11-01T00:${String(index % 60).padStart(2, "0")}:00.000000Z`,
          }),
        ),
      ];
      const fake = makeFakeRunner({
        listResult: { _tag: "ok", stdout: JSON.stringify(rawTasks) },
      });

      return Effect.gen(function* () {
        const board = yield* AnytaskBoard;
        const snapshot = yield* board.getBoard;
        expect(snapshot.tasks).toHaveLength(MAX_WIRE_DONE_TASKS);
        const projects = new Set(snapshot.tasks.flatMap((task) => task.projects));
        expect(projects.size).toBe(195);
      }).pipe(Effect.provide(layerFromRunner(fake.runner)));
    },
  );

  it.live(
    "maps overview from newer anytask output and defaults it to null for older output",
    () => {
      const legacyTask = makeRawTask({ id: "t-1", title: "Legacy task" });
      expect("overview" in legacyTask).toBe(false);
      const rawTasks: Array<RawTaskFixture> = [
        legacyTask,
        makeRawTask({ id: "t-2", title: "Null overview", overview: null }),
        makeRawTask({ id: "t-3", title: "With overview", overview: "Ships the overview field." }),
      ];
      const fake = makeFakeRunner({
        listResult: { _tag: "ok", stdout: JSON.stringify(rawTasks) },
        showById: {
          "t-3": { _tag: "ok", stdout: JSON.stringify(rawTasks[2]) },
        },
      });

      return Effect.gen(function* () {
        const board = yield* AnytaskBoard;
        const snapshot = yield* board.getBoard;
        expect(snapshot.status).toBe("ready");
        const overviewById = Object.fromEntries(
          snapshot.tasks.map((task) => [task.id, task.overview]),
        );
        expect(overviewById).toEqual({
          "t-1": null,
          "t-2": null,
          "t-3": "Ships the overview field.",
        });

        const detail = yield* board.readTask("t-3");
        expect(detail.status).toBe("ok");
      }).pipe(Effect.provide(layerFromRunner(fake.runner)));
    },
  );

  it.live("dispatches Windows .cmd shims through resolveSpawnCommand with shell enabled", () => {
    const spawned: Array<{
      readonly command: string;
      readonly shell: boolean | string | undefined;
    }> = [];
    const fakeSpawner = ChildProcessSpawner.make((command) => {
      const standard = command as {
        readonly command: string;
        readonly options: { readonly shell?: boolean | string };
      };
      spawned.push({ command: standard.command, shell: standard.options.shell });
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make("[]")),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        }),
      );
    });

    return Effect.gen(function* () {
      const runner = yield* makeCliRunner();
      const result = yield* runner.run(["list", "--all", "--json"], {
        maxBytes: 1024,
        timeoutMs: 5_000,
      });
      expect(result).toEqual({ _tag: "ok", stdout: "[]" });
      expect(spawned).toHaveLength(1);
      expect(spawned[0]?.shell).toBe(true);
      expect(spawned[0]?.command).toContain("anytask.cmd");
    }).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fakeSpawner),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, { Path: "C:\\Users\\dev\\.local\\bin" }),
      Effect.provideService(
        SpawnExecutableResolution,
        () => "C:\\Users\\dev\\.local\\bin\\anytask.cmd",
      ),
      Effect.provide(NodeServices.layer),
    );
  });

  it.live("serializes concurrent getBoard calls to a single in-flight CLI invocation", () => {
    let active = 0;
    let maxActive = 0;
    const gate = Deferred.makeUnsafe<void>();
    const firstEntered = Deferred.makeUnsafe<void>();
    const runner: AnytaskCliRunner = {
      run: () =>
        Effect.acquireUseRelease(
          Effect.sync(() => {
            active += 1;
            maxActive = Math.max(maxActive, active);
            if (active === 1) Deferred.doneUnsafe(firstEntered, Exit.void);
          }),
          () =>
            Deferred.await(gate).pipe(
              Effect.as({
                _tag: "ok" as const,
                stdout: JSON.stringify([makeRawTask()]),
              }),
            ),
          () =>
            Effect.sync(() => {
              active -= 1;
            }),
        ),
    };

    return Effect.gen(function* () {
      const board = yield* AnytaskBoard;
      const runAll = yield* Effect.all([board.getBoard, board.getBoard, board.getBoard], {
        concurrency: "unbounded",
      }).pipe(Effect.forkChild);
      yield* Deferred.await(firstEntered);
      Deferred.doneUnsafe(gate, Exit.void);
      const results = yield* Fiber.join(runAll);
      expect(results).toHaveLength(3);
      expect(maxActive).toBe(1);
    }).pipe(Effect.provide(layerFromRunner(runner)));
  });

  it.live(
    "handles unavailable binary, CLI errors, config errors mentioning 'task not found', and on-demand reads",
    () => {
      const fake = makeFakeRunner({
        listResult: { _tag: "unavailable", reason: "NotFound" },
        showById: {
          "t-5": {
            _tag: "ok",
            stdout: JSON.stringify(makeRawTask({ id: "t-5", body: "# Full body\n\nDetails" })),
          },
          "t-6": {
            _tag: "error",
            message: "anytask: cannot open /tmp/task not found/store",
            stderr: "anytask: cannot open /tmp/task not found/store",
          },
        },
      });

      return Effect.gen(function* () {
        const board = yield* AnytaskBoard;
        const unavailable = yield* board.getBoard;
        expect(unavailable.status).toBe("unavailable");
        expect(unavailable.tasks).toEqual([]);

        fake.setListResult({ _tag: "error", message: "anytask: store locked" });
        const failed = yield* board.getBoard;
        expect(failed.status).toBe("error");
        expect(failed.message).toContain("store locked");

        fake.setListResult({ _tag: "ok", stdout: "not valid json" });
        const invalid = yield* board.getBoard;
        expect(invalid.status).toBe("error");
        expect(invalid.message).toContain("invalid JSON");

        const found = yield* board.readTask("t-5");
        expect(found).toEqual({
          status: "ok",
          detail: {
            id: "t-5",
            updatedAt: "2026-11-29T12:00:00.000000Z",
            body: "# Full body\n\nDetails",
          },
          message: null,
        });
        expect(fake.runCalls.at(-1)).toEqual(["show", "--json", "--", "t-5"]);

        const configError = yield* board.readTask("t-6");
        expect(configError.status).toBe("error");
        expect(configError.message).toContain("/tmp/task not found/store");

        const missing = yield* board.readTask("t-999");
        expect(missing).toEqual({ status: "not_found", detail: null, message: null });
      }).pipe(Effect.provide(layerFromRunner(fake.runner)));
    },
  );

  it.live("spawns CLI with UTF-8 env and observes runtime PATH refreshes deterministically", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const execPath = yield* HostProcess.ExecutablePath;
        const platform = yield* HostProcess.Platform;

        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-anytask-cli-" });
        const binDir = pathService.join(root, "bin");
        const scriptJs = pathService.join(root, "fake-anytask.mjs");
        yield* fs.makeDirectory(binDir, { recursive: true });

        const taskFixture = makeRawTask({
          id: "t-1",
          title: "Verify Unicode 🚀 摘要",
          body: "Read `/tmp/example.txt` — café.",
        });
        yield* fs.writeFileString(
          scriptJs,
          [
            `if (process.env.PYTHONUTF8 !== "1" || process.env.PYTHONIOENCODING !== "utf-8") {`,
            `  process.stderr.write("missing utf-8 env\\n");`,
            `  process.exit(2);`,
            `}`,
            `const args = process.argv.slice(2);`,
            `const fixture = ${JSON.stringify(taskFixture)};`,
            `if (args[0] === "list") {`,
            `  process.stdout.write(JSON.stringify([fixture]));`,
            `} else if (args[0] === "show") {`,
            `  process.stdout.write(JSON.stringify(fixture));`,
            `} else {`,
            `  process.exit(1);`,
            `}`,
          ].join("\n"),
        );

        const wrapperPath =
          platform === "win32"
            ? pathService.join(binDir, "anytask.cmd")
            : pathService.join(binDir, "anytask");
        if (platform === "win32") {
          yield* fs.writeFileString(wrapperPath, `@echo off\r\n"${execPath}" "${scriptJs}" %*\r\n`);
        } else {
          yield* fs.writeFileString(
            wrapperPath,
            `#!/bin/sh\nexec "${execPath}" "${scriptJs}" "$@"\n`,
          );
          yield* fs.chmod(wrapperPath, 0o755);
        }

        // Mutable env simulates post-startup PATH refresh without recreating the runner.
        const dynamicEnv: NodeJS.ProcessEnv = { HOME: root, PATH: "" };
        const runner = yield* makeCliRunner();

        yield* Effect.gen(function* () {
          const board = yield* AnytaskBoard;
          const beforeRefresh = yield* board.getBoard;
          expect(beforeRefresh.status).toBe("unavailable");

          dynamicEnv.PATH = binDir;
          const afterRefresh = yield* board.getBoard;
          expect(afterRefresh.status).toBe("ready");
          expect(afterRefresh.tasks).toHaveLength(1);
          expect(afterRefresh.tasks[0]?.title).toBe("Verify Unicode 🚀 摘要");
          expect(afterRefresh.tasks[0]?.hasBody).toBe(true);

          const detail = yield* board.readTask("t-1");
          expect(detail.status).toBe("ok");
          expect(detail.detail?.body).toBe("Read `/tmp/example.txt` — café.");
        }).pipe(
          Effect.provide(layerFromRunner(runner)),
          Effect.provideService(HostProcess.Environment, dynamicEnv),
        );
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
