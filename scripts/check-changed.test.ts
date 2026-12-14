// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import * as NodeWorkerThreads from "node:worker_threads";
import { beforeEach, expect, onTestFinished, vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Option from "effect/Option";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { probeProcess } from "@t3tools/shared/processProbe";
import { attachWindowsJob, type WindowsJob } from "@t3tools/shared/windowsJob";
import { markWindowsJobSpawner } from "@t3tools/shared/windowsJobSpawner";
import * as Clock from "effect/Clock";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import { isLinuxHost, isWindowsHost } from "@t3tools/shared/testing/hostPlatform";

import {
  argumentBatches,
  adjacentTests,
  changedPaths,
  changedWhileCheckingMessage,
  checkoutState,
  comparisonBase,
  defaultConcurrency,
  dependencyChangeFiles,
  directTests,
  docReaderTests,
  extractSlowPassingTests,
  formatErasedTypeOnlyMessage,
  formatSlowPassingTestsSummary,
  GIT_TIMEOUT,
  gitLines,
  ignoredInputs,
  isMountExecutable,
  hostBudgetPath,
  isTestInput,
  keepModuleCache,
  makeScopedTempDir,
  movesRenderBudget,
  runSpawner,
  runSteps,
  noticingSleep,
  nodeTestSteps,
  runTestGroups,
  selectTestTempBase,
  SLOW_TEST_MARKER,
  spawnVp,
  spawnVpIsolated,
  splitTests,
  suiteSteps,
  tempDirEnv,
  testStepTimeoutSeconds,
  type Step,
  invalidUncachedTests,
  parseTreeEntries,
  testsReaching,
  uncachedTests,
} from "./check-changed.ts";
import { localVitePlusCommand } from "./check-changed-command.ts";
import { cachedTestTasks, changedTestRequestEnv, hostUncachedTests } from "./lib/cached-tests.ts";
import { stageTestCache, testCachePartition } from "./lib/staged-test-cache.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { workingTree } from "../.github/scripts/check-changed-receipt.cjs";

vi.mock("node:fs/promises", { spy: true });

const GiB = 1024 ** 3;

const cacheDb = (cache: string) => NodePath.join(cache, "v18", "cache.db");
function storePass(cache: string, key: string, value = "pass") {
  const file = cacheDb(cache);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  using database = new NodeSqlite.DatabaseSync(file);
  database.exec("CREATE TABLE IF NOT EXISTS passes (key BLOB PRIMARY KEY, value BLOB)");
  database
    .prepare("INSERT OR REPLACE INTO passes VALUES (?, ?)")
    .run(Buffer.from(key), Buffer.from(value));
}

function storedPasses(cache: string) {
  using database = new NodeSqlite.DatabaseSync(cacheDb(cache), { readOnly: true });
  return database
    .prepare("SELECT CAST(key AS TEXT) AS key FROM passes ORDER BY key")
    .all()
    .map((row) => row.key);
}

// A fixture's whole check:changed run starts node, git and Vite+ several times over and can take 30 s on a
// loaded machine. Each run is killed past the project's test timeout, and since a run blocks the worker,
// which checks a test's timeout only after it returns, the file's timeout covers the most runs a case makes.
const CHECK_RUN_MS = isWindowsHost ? 180_000 : 60_000;
const MAX_CHECK_RUNS = 4;
// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Cases run whole check:changed processes to completion one after another, not a hidden wait.
vi.setConfig({ testTimeout: MAX_CHECK_RUNS * CHECK_RUN_MS });
let caseTimeoutMs = 0;
let caseRuns = 0;
beforeEach(({ task }) => {
  caseTimeoutMs = task.timeout ?? 0;
  caseRuns = 0;
});
const spawnCheckRun = (
  command: string,
  args: ReadonlyArray<string>,
  options: NodeChildProcess.SpawnSyncOptionsWithStringEncoding,
) => {
  const result = NodeChildProcess.spawnSync(command, args, { ...options, timeout: CHECK_RUN_MS });
  if (result.error && "code" in result.error && result.error.code === "ETIMEDOUT") {
    throw new Error(
      `A whole check run did not finish within ${CHECK_RUN_MS} ms:\n${result.stdout}${result.stderr}`,
      { cause: result.error },
    );
  }
  if (result.error) throw result.error;
  return result;
};
const countCheckRun = () => {
  caseRuns += 1;
  if (caseRuns * CHECK_RUN_MS > caseTimeoutMs) {
    throw new Error(
      `This case makes ${caseRuns} whole check runs, more than its timeout covers at ${CHECK_RUN_MS} ms each; split it or raise MAX_CHECK_RUNS.`,
    );
  }
};

it("countCheckRun_moreRunsThanTheTimeoutCovers_failsBeforeTheRun", () => {
  for (let run = 0; run < MAX_CHECK_RUNS; run++) countCheckRun();
  expect(countCheckRun).toThrow(`makes ${MAX_CHECK_RUNS + 1} whole check runs`);
});

// oxlint-disable-next-line t3code/no-test-timeout-or-unreasoned-skip -- Restores the project's limit for the cases here, which make no whole check run.
describe("check:changed", { timeout: CHECK_RUN_MS }, () => {
  it.each([
    ["apps/web/src/components/chat/TimelineWorkGroupRows.tsx", true],
    ["apps/web/src/components/sidebar/SidebarThreadRow.tsx", true],
    ["apps/web/test/appScenarios.renders.tsx", true],
    ["apps/web/vite.config.ts", true],
    ["packages/client-runtime/src/state/threads.ts", true],
    ["scripts/render-metrics.ts", true],
    ["packages/contracts/src/orchestration.ts", true],
    ["pnpm-lock.yaml", true],
    ["apps/web/src/components/ChatMarkdown.browser.test.tsx", false],
    ["scripts/render-metrics.test.ts", false],
    ["apps/server/src/ws.ts", false],
  ])("runs the render budget when %s changes: %s", (file, runs) => {
    expect(movesRenderBudget(file)).toBe(runs);
  });

  it("bounds the default concurrency by the scarcer of cores and available memory", () => {
    assert.strictEqual(defaultConcurrency(32, 128 * GiB), 16);
    assert.strictEqual(defaultConcurrency(32, 20 * GiB), 3);
    assert.strictEqual(defaultConcurrency(4, 15 * GiB), 2);
    assert.strictEqual(defaultConcurrency(4, 2 * GiB), 1);
    assert.strictEqual(defaultConcurrency(1, 64 * GiB), 1);
  });

  it("budgets each full suite as a serial slowTest step, one worker for the server", () => {
    const steps = suiteSteps(["apps/web", "apps/server"], 6, () =>
      Effect.succeed({ ok: true, output: "" }),
    );
    assert.deepStrictEqual(
      steps.map(({ name, workers, serial, slowTest }) => [name, workers, serial, slowTest]),
      [
        ["suite apps/web", 6, true, true],
        ["suite apps/server", 1, true, true],
      ],
    );
  });

  it("runs the server tests for the one guide they read and leaves other docs inert", () => {
    const packages = readWorkspace();
    assert.isTrue(
      decide(["docs/user/t3-connect-troubleshooting.md"], packages, false).outputs.test_server,
    );
    assert.deepStrictEqual(docReaderTests(["docs/user/t3-connect-troubleshooting.md"]), [
      "apps/server/src/cloud/ConnectReachability.test.ts",
    ]);
    assert.deepStrictEqual(decide(["docs/user/install.md"], packages, false).affected, []);
    // Every landing adds a release note: affecting the web app would typecheck it each time.
    assert.deepStrictEqual(
      decide(
        ["docs/release-notes.md", "docs/release-notes.d/2026-11-30-change.md"],
        packages,
        false,
      ).affected,
      [],
    );
  });

  it("keeps every test that starts bash with bash's own flags out of the file tracker", () => {
    const root = NodePath.join(import.meta.dirname, "..");
    const tests = NodeChildProcess.execFileSync(
      "git",
      ["ls-files", "-z", "--", "*.test.ts", "*.test.tsx", "*.test.mjs", ":(exclude).repos"],
      { cwd: root, encoding: "utf8" },
    )
      .split("\0")
      .filter(
        (file) =>
          file !== "" &&
          /--no(?:profile|rc)\b/.test(NodeFS.readFileSync(NodePath.join(root, file), "utf8")),
      );
    expect(tests).toContain("apps/server/src/project/ProjectSetupScriptRunner.test.ts");
    expect(tests.filter((file) => !uncachedTests.includes(file))).toEqual([]);
  });

  it("parses git ls-tree modes and rejects symlinks, gitlinks, missing paths, and non-regular files in uncached lists", () => {
    const { files, regularFiles } = parseTreeEntries([
      "100644 blob 1111111111111111111111111111111111111111\tapps/a.test.ts",
      "100755 blob 2222222222222222222222222222222222222222\tscripts/b.test.ts",
      "120000 blob 3333333333333333333333333333333333333333\tapps/link.test.ts",
      "160000 commit 4444444444444444444444444444444444444444\tapps/sub.test.ts",
      "100644 blob 5555555555555555555555555555555555555555\tapps/dir.test.ts/child.ts",
    ]);
    expect([...files]).toEqual([
      "apps/a.test.ts",
      "scripts/b.test.ts",
      "apps/link.test.ts",
      "apps/sub.test.ts",
      "apps/dir.test.ts/child.ts",
    ]);
    expect([...regularFiles]).toEqual([
      "apps/a.test.ts",
      "scripts/b.test.ts",
      "apps/dir.test.ts/child.ts",
    ]);
    expect(
      invalidUncachedTests(
        [
          "apps/a.test.ts",
          "scripts/b.test.ts",
          "apps/link.test.ts",
          "apps/sub.test.ts",
          "apps/dir.test.ts",
          "apps/missing.test.ts",
        ],
        regularFiles,
        (file) => file !== "scripts/b.test.ts",
      ),
    ).toEqual([
      "scripts/b.test.ts",
      "apps/link.test.ts",
      "apps/sub.test.ts",
      "apps/dir.test.ts",
      "apps/missing.test.ts",
    ]);
  });

  const slotDirectory = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.makeTempDirectoryScoped({ prefix: "check-changed-slots-" });
  }).pipe(Effect.provide(NodeServices.layer));

  it.effect(
    "takes the free slots a step can use, in order, and runs serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        const slotsGiven: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          seconds: number,
          options: { workers?: number; serial?: boolean } = {},
        ): Step<never> => ({
          name,
          ...options,
          run: (slots) =>
            Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              slotsGiven[name] = slots;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep(`${seconds} seconds`);
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
        });
        const fiber = yield* runSteps(
          [
            step("light 1", 1),
            // Wants more than the budget, so it starts on what is free instead of waiting for all of it.
            step("heavy", 3, { workers: 5 }),
            step("pair", 1, { workers: 2 }),
            step("light 2", 1),
            step("test 1", 1, { serial: true }),
            step("test 2", 1, { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60, slotDirectory: yield* slotDirectory },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        assert.deepStrictEqual(slotsGiven, {
          "light 1": 1,
          heavy: 2,
          pair: 1,
          "light 2": 1,
          "test 1": 1,
          "test 2": 1,
        });
        // A step waiting for a slot is never overtaken by one later in the list.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 0,
          pair: 1,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  type Task = { task_name: string; result: unknown };
  const failed = (task: string, code: number): Task => ({
    task_name: task,
    result: { Spawned: { outcome: { Failed: { exit_code: code } } } },
  });
  const hit = (task: string): Task => ({
    task_name: task,
    result: { CacheHit: { source: "Local" } },
  });
  type Keys = [string, string, string, string];
  const report = (attempt: { tasks: ReadonlyArray<Task> }) =>
    `${attempt.tasks.at(-1)!.task_name} failed\n`;
  // Unix reports a group Vite+ killed as 137; Windows can report it as an ordinary failure.
  it.effect.each([
    {
      platform: "linux" as const,
      attempts: ([first, middle, last, independent]: Keys) => [
        {
          limit: 2,
          completed: [],
          tasks: [hit(first), failed(middle, 1), failed(independent, 137)],
        },
        { limit: 2, completed: [first, middle], tasks: [failed(last, 1)] },
        { limit: 2, completed: [first, middle, last], tasks: [failed(independent, 1)] },
      ],
    },
    {
      platform: "linux" as const,
      landing: true,
      attempts: ([first, middle, , independent]: Keys) => [
        { limit: 2, completed: [], tasks: [hit(first), failed(middle, 1), failed(independent, 1)] },
      ],
    },
    {
      platform: "win32" as const,
      attempts: ([first, middle, last, independent]: Keys) => [
        { limit: 2, completed: [], tasks: [hit(first), failed(middle, 1), failed(independent, 1)] },
        { limit: 1, completed: [first], tasks: [failed(middle, 1)] },
        { limit: 1, completed: [first, middle], tasks: [failed(last, 1)] },
        { limit: 1, completed: [first, middle, last], tasks: [failed(independent, 1)] },
      ],
    },
  ])(
    "resumes after a middle server failure and an interrupted independent group on $platform (landing: $landing)",
    ({ platform, landing = false, attempts: plan }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* slotDirectory;
        const cache = NodePath.join(directory, "cache");
        const version = NodePath.join(cache, "v18");
        const requestFile = NodePath.join(directory, "request.json");
        const summaryFile = NodePath.join(version, "last-summary.json");
        yield* fs.makeDirectory(version, { recursive: true });

        const request = {
          files: [
            "apps/server/a.test.ts",
            "apps/server/b.test.ts",
            "apps/server/c.test.ts",
            "packages/client-runtime/d.test.ts",
          ],
          groupSize: 1,
          uncached: [],
        };
        const attempts = plan(
          cachedTestTasks(JSON.stringify(request), undefined, "linux")["test-cache"]!
            .dependsOn! as Keys,
        );
        const expected =
          attempts.map(report).join("") +
          (landing
            ? "\ncheck:changed: a test group failed under the landing turn; the remaining groups were not run.\n"
            : "");
        const result = yield* runTestGroups(
          cache,
          requestFile,
          request,
          2,
          platform,
          (limit) =>
            Effect.gen(function* () {
              const attempt = attempts.shift()!;
              assert.strictEqual(limit, attempt.limit);
              const requested = JSON.parse(yield* fs.readFileString(requestFile));
              assert.deepStrictEqual(requested.completed, attempt.completed);
              yield* fs.writeFileString(summaryFile, JSON.stringify({ tasks: attempt.tasks }));
              return { ok: false, output: report(attempt) };
            }).pipe(Effect.orDie),
          { landing },
        );
        assert.deepStrictEqual(attempts, []);
        assert.deepStrictEqual(result, { ok: false, output: expected });
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([true, false])(
    "retries a sleep-affected group once and uses the retry's result (%s)",
    (passes) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* slotDirectory;
        const cache = NodePath.join(directory, "cache");
        const version = NodePath.join(cache, "v18");
        const requestFile = NodePath.join(directory, "request.json");
        yield* fs.makeDirectory(version, { recursive: true });
        const request = {
          files: ["packages/shared/a.test.ts", "packages/shared/b.test.ts"],
          groupSize: 1,
          uncached: ["packages/shared/a.test.ts"],
        };
        const [first, second] = cachedTestTasks(JSON.stringify(request))["test-cache"]!.dependsOn!;
        let runs = 0;
        const result = yield* runTestGroups(cache, requestFile, request, 1, "darwin", () =>
          Effect.gen(function* () {
            const retry = runs++ > 0;
            const requested = JSON.parse(yield* fs.readFileString(requestFile));
            assert.deepStrictEqual(requested.completed, retry ? [first] : []);
            const ok = retry && passes;
            const tasks = retry ? [failed(second!, 1)] : [hit(first!), failed(second!, 1)];
            yield* fs.writeFileString(
              NodePath.join(version, "last-summary.json"),
              JSON.stringify({ tasks }),
            );
            return { ok, output: "", slept: !ok };
          }).pipe(Effect.orDie),
        );
        assert.deepStrictEqual([runs, result.ok], [2, passes]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("fails a test group that failed while the machine stayed awake at once", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* slotDirectory;
      const cache = NodePath.join(directory, "cache");
      yield* fs.makeDirectory(NodePath.join(cache, "v18"), { recursive: true });
      let runs = 0;
      const result = yield* runTestGroups(
        cache,
        NodePath.join(directory, "request.json"),
        { files: ["packages/shared/a.test.ts"], groupSize: 1, uncached: [] },
        1,
        "linux",
        () => Effect.sync(() => (runs++, { ok: false, output: "hung\n", slept: false })),
      );
      assert.strictEqual(runs, 1);
      assert.isFalse(result.ok);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "stops remaining test groups at the first real failure when failFast is enabled without a landing turn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* slotDirectory;
        const cache = NodePath.join(directory, "cache");
        const version = NodePath.join(cache, "v18");
        const requestFile = NodePath.join(directory, "request.json");
        const summaryFile = NodePath.join(version, "last-summary.json");
        yield* fs.makeDirectory(version, { recursive: true });

        const request = {
          files: [
            "apps/server/a.test.ts",
            "apps/server/b.test.ts",
            "apps/server/c.test.ts",
            "packages/client-runtime/d.test.ts",
          ],
          groupSize: 1,
          uncached: [],
        };
        const [first, middle, , independent] = cachedTestTasks(
          JSON.stringify(request),
          undefined,
          "linux",
        )["test-cache"]!.dependsOn! as Keys;
        let attempts = 0;
        const result = yield* runTestGroups(
          cache,
          requestFile,
          request,
          2,
          "linux",
          () =>
            Effect.gen(function* () {
              attempts += 1;
              yield* fs.writeFileString(
                summaryFile,
                JSON.stringify({
                  tasks: [hit(first), failed(middle, 1), failed(independent, 137)],
                }),
              );
              return { ok: false, output: `${middle} failed\n` };
            }).pipe(Effect.orDie),
          { failFast: true },
        );
        assert.strictEqual(attempts, 1);
        assert.deepStrictEqual(result, {
          ok: false,
          output: `${middle} failed\n\ncheck:changed: a test group failed in fail-fast mode; the remaining groups were not run.\n`,
        });

        // A sleep-affected group still gets its one retry before failFast stops remaining groups.
        let sleepRuns = 0;
        const retried = yield* runTestGroups(
          cache,
          requestFile,
          {
            files: ["packages/shared/a.test.ts", "packages/shared/b.test.ts"],
            groupSize: 1,
            uncached: [],
          },
          1,
          "darwin",
          () =>
            Effect.sync(() => {
              sleepRuns += 1;
              return { ok: sleepRuns > 1, output: "", slept: sleepRuns === 1 };
            }),
          { failFast: true },
        );
        assert.deepStrictEqual([sleepRuns, retried.ok], [2, true]);
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { name: "a sleep", elapsedMs: 900_000, awakeElapsed: 1000, slept: true },
    { name: "an awake stall", elapsedMs: 900_000, awakeElapsed: 900_000, slept: false },
    // NTP or the Windows time service can step the wall clock by minutes while the tests run.
    {
      name: "a stepped wall clock",
      elapsedMs: 5000,
      awakeElapsed: 5000,
      wallStep: 600_000,
      slept: false,
    },
  ])("distinguishes $name at test exit", ({ elapsedMs, awakeElapsed, wallStep = 0, slept }) =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      let monotonicMs = 0;
      let wall = 0;
      let awake = 0;
      const result = yield* noticingSleep(
        Effect.sync(() => {
          monotonicMs += elapsedMs;
          wall += elapsedMs + wallStep;
          awake += awakeElapsed;
          return { ok: false };
        }),
        () => awake,
      ).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.sync(() => wall),
          monotonicTimeNanos: Effect.sync(() => BigInt(monotonicMs) * 1_000_000n),
        }),
      );
      assert.deepStrictEqual(result, { ok: false, slept });
    }),
  );

  it.effect("seeds committed rows and publishes passes after success or interruption", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      const interrupted = NodePath.join(directory, "interrupted");
      storePass(shared, "earlier");
      using writer = new NodeSqlite.DatabaseSync(cacheDb(shared));
      writer.exec("PRAGMA journal_mode = WAL");
      writer.exec("BEGIN IMMEDIATE");
      writer
        .prepare("INSERT INTO passes VALUES (?, ?)")
        .run(Buffer.from("uncommitted"), Buffer.from("pass"));
      for (const name of ["last-summary.json", "db_open.lock"]) {
        NodeFS.writeFileSync(NodePath.join(shared, "v18", name), "");
      }

      const stable = Effect.succeed([]);
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, stable);
          assert.deepStrictEqual(storedPasses(cache), ["earlier"]);
          assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(cache, "v18")), ["cache.db"]);
          storePass(cache, "success");
          assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
          writer.exec("ROLLBACK");
        }),
      );
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "success"]);

      const started = yield* Deferred.make<void>();
      const fiber = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, interrupted, stable);
          assert.deepStrictEqual(storedPasses(interrupted), ["earlier", "success"]);
          storePass(interrupted, "interrupted");
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "success"]);
      yield* Fiber.interrupt(fiber);
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "interrupted", "success"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("leaves previously published passes intact when the guard changes", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "earlier");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, Effect.succeed(["guard"]));
          storePass(cache, "unvalidated");
        }),
      );
      assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("merges passes from concurrent runs with private snapshots", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const firstReady = yield* Deferred.make<void>();
      const secondReady = yield* Deferred.make<void>();
      const run = (key: string, ready: typeof firstReady, otherReady: typeof firstReady) =>
        Effect.scoped(
          Effect.gen(function* () {
            const cache = NodePath.join(directory, key);
            yield* stageTestCache(shared, cache, Effect.succeed([]));
            assert.isFalse(NodeFS.existsSync(cacheDb(cache)));
            storePass(cache, key);
            yield* Deferred.succeed(ready, undefined);
            yield* Deferred.await(otherReady);
          }),
        );
      yield* Effect.all(
        [run("first", firstReady, secondReady), run("second", secondReady, firstReady)],
        { concurrency: 2 },
      );
      assert.deepStrictEqual(storedPasses(shared), ["first", "second"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("publishes only rows changed since seeding", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "untouched");
      storePass(shared, "updated");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, Effect.succeed([]));
          storePass(shared, "untouched", "newer");
          storePass(cache, "updated", "changed");
        }),
      );
      using db = new NodeSqlite.DatabaseSync(cacheDb(shared));
      assert.deepStrictEqual(
        db
          .prepare("SELECT CAST(value AS TEXT) AS value FROM passes ORDER BY key")
          .all()
          .map((row) => row.value),
        ["newer", "changed"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts with an empty private cache when the seed is busy", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "earlier");
      using writer = new NodeSqlite.DatabaseSync(cacheDb(shared));
      writer.exec("BEGIN EXCLUSIVE");
      let seedTimeout: number | undefined;
      const prepare = NodeSqlite.DatabaseSync.prototype.prepare;
      using _observe = vi
        .spyOn(NodeSqlite.DatabaseSync.prototype, "prepare")
        .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql) {
          if (sql.startsWith("VACUUM INTO")) {
            seedTimeout = Number(prepare.call(this, "PRAGMA busy_timeout").get()?.timeout);
            this.exec("PRAGMA busy_timeout = 0");
          }
          return prepare.call(this, sql);
        });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, Effect.succeed([]));
          assert.isFalse(NodeFS.existsSync(cacheDb(cache)));
          writer.exec("ROLLBACK");
          expect(seedTimeout).toBe(10_000);
          storePass(cache, "new");
        }),
      );
      assert.deepStrictEqual(storedPasses(shared), ["earlier", "new"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rolls back a version when a published table has a different schema", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const shared = NodePath.join(directory, "shared");
      const cache = NodePath.join(directory, "private");
      storePass(shared, "earlier");
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* stageTestCache(shared, cache, Effect.succeed([]));
          storePass(cache, "new");
          using source = new NodeSqlite.DatabaseSync(cacheDb(cache));
          using destination = new NodeSqlite.DatabaseSync(cacheDb(shared));
          source.exec("CREATE TABLE other (key BLOB PRIMARY KEY, value BLOB)");
          destination.exec("CREATE TABLE other (key BLOB PRIMARY KEY, value TEXT)");
        }),
      );
      assert.deepStrictEqual(storedPasses(shared), ["earlier"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps only the current install's module cache", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const caches = NodePath.join(yield* slotDirectory, "check-changed");
      const current = NodePath.join(caches, "current");
      yield* keepModuleCache(current);
      for (const install of ["earlier", "current"]) {
        yield* fs.makeDirectory(NodePath.join(caches, install, "modules"), { recursive: true });
      }
      yield* keepModuleCache(current);
      assert.deepStrictEqual(yield* fs.readDirectory(caches), ["current"]);
      assert.deepStrictEqual(yield* fs.readDirectory(current), ["modules"]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks the install's test cache used and removes those unused for three days", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      const day = 24 * 60 * 60 * 1000;
      const now = Date.UTC(2026, 0, 10);
      yield* TestClock.setTime(now);
      for (const [entry, age] of [
        ["install.0", 5 * day],
        ["recent", 2 * day],
        ["unused", 4 * day],
      ] as const) {
        NodeFS.mkdirSync(NodePath.join(partitions, entry, "v18"), { recursive: true });
        const used = (now - age) / 1000;
        NodeFS.utimesSync(NodePath.join(partitions, entry), used, used);
      }
      const current = yield* testCachePartition(partitions, "install");
      assert.strictEqual(current, NodePath.join(partitions, "install.0"));
      assert.deepStrictEqual(NodeFS.readdirSync(partitions).toSorted(), ["install.0", "recent"]);
      assert.strictEqual(NodeFS.statSync(current!).mtimeMs, now);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts the install's next test cache once its newest reaches the size limit", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      for (const [entry, bytes] of [
        ["install.0", 64],
        ["install.1", 24],
        ["other.7", 0],
      ] as const) {
        NodeFS.mkdirSync(NodePath.join(partitions, entry, "v18"), { recursive: true });
        NodeFS.writeFileSync(
          NodePath.join(partitions, entry, "v18", "cache.db"),
          "x".repeat(bytes),
        );
      }
      const below = yield* testCachePartition(partitions, "install", 32);
      const full = yield* testCachePartition(partitions, "install", 24);
      assert.deepStrictEqual(
        [below, full],
        [NodePath.join(partitions, "install.1"), NodePath.join(partitions, "install.2")],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks its install's test cache used only after another run's removal of it ends", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      const partition = NodePath.join(partitions, "install.0");
      const now = Date.UTC(2026, 0, 10);
      yield* TestClock.setTime(now);
      NodeFS.mkdirSync(NodePath.join(partition, "v18"), { recursive: true });
      const unused = (now - 4 * 24 * 60 * 60 * 1000) / 1000;
      NodeFS.utimesSync(partition, unused, unused);
      // Another run's cleanup holds the lock and has found the partition unused.
      using cleanup = new NodeSqlite.DatabaseSync(`${partitions}.sqlite`);
      cleanup.exec("BEGIN EXCLUSIVE");
      const run = yield* testCachePartition(partitions, "install").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      NodeFS.rmSync(partition, { recursive: true });
      cleanup.exec("ROLLBACK");
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Fiber.join(run), partition);
      assert.isTrue(NodeFS.existsSync(partition));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a run's test cache private when a stalled run holds the lock", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      NodeFS.mkdirSync(partitions, { recursive: true });
      using stalled = new NodeSqlite.DatabaseSync(`${partitions}.sqlite`);
      stalled.exec("BEGIN EXCLUSIVE");
      const run = yield* testCachePartition(partitions, "install").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 minute");
      assert.isUndefined(yield* Fiber.join(run));
      stalled.exec("ROLLBACK");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a run's test cache private when it cannot mark its partition used", () =>
    Effect.gen(function* () {
      const partitions = NodePath.join(yield* slotDirectory, "tests");
      NodeFS.mkdirSync(partitions, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(partitions, "install.0"), "");
      assert.isUndefined(yield* testCachePartition(partitions, "install"));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("shares one budget between runs that use the same slot directory", () =>
    Effect.gen(function* () {
      let active = 0;
      let maxActive = 0;
      const step = (name: string): Step<never> => ({
        name,
        run: () =>
          Effect.gen(function* () {
            maxActive = Math.max(maxActive, ++active);
            yield* Effect.sleep("1 second");
            active--;
            return { ok: true, output: "" };
          }),
      });
      const options = { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory };
      const first = yield* runSteps([step("a 1"), step("a 2")], options).pipe(Effect.forkChild);
      const second = yield* runSteps([step("b 1"), step("b 2")], options).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      const results = [...(yield* Fiber.join(first)), ...(yield* Fiber.join(second))];

      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["pass", "pass", "pass", "pass"],
      );
      assert.strictEqual(maxActive, 2);
    }),
  );

  it("hostBudgetPath_twoClonesOneHost_sharesOneBudgetDirectory", () => {
    const tmp = NodePath.join(NodePath.sep, "tmp", "host");
    const first = hostBudgetPath({}, tmp, "dev");
    const second = hostBudgetPath({}, tmp, "dev");
    assert.strictEqual(first, second);
    assert.strictEqual(first.startsWith(tmp), true);
  });

  it("hostBudgetPath_overrideSet_usesOverride", () => {
    const override = NodePath.resolve("budget-override");
    assert.strictEqual(
      hostBudgetPath({ CHECK_CHANGED_BUDGET_DIR: override }, "/tmp", "dev"),
      override,
    );
  });

  it.effect("two runs in two clones on one host never exceed the host budget combined", () =>
    Effect.gen(function* () {
      const host = yield* slotDirectory;
      let active = 0;
      let maxActive = 0;
      const step = (name: string): Step<never> => ({
        name,
        run: () =>
          Effect.gen(function* () {
            maxActive = Math.max(maxActive, ++active);
            yield* Effect.sleep("1 second");
            active--;
            return { ok: true, output: "" };
          }),
      });
      const clone = (prefix: string) =>
        runSteps([step(`${prefix} 1`), step(`${prefix} 2`)], {
          concurrency: 2,
          timeoutSeconds: 60,
          slotDirectory: hostBudgetPath({ CHECK_CHANGED_BUDGET_DIR: host }, "/unused", "dev"),
        }).pipe(Effect.forkChild);
      const first = yield* clone("clone-a");
      const second = yield* clone("clone-b");
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      assert.strictEqual(maxActive, 2);
    }),
  );

  it.effect("caps workers per run while preserving the shared budget", () =>
    Effect.gen(function* () {
      let active = 0;
      let peak = 0;
      const allocations: number[] = [];
      const step = (name: string, workers: number): Step<never> => ({
        name,
        workers,
        run: (slots) =>
          Effect.gen(function* () {
            allocations.push(slots);
            active += slots;
            peak = Math.max(peak, active);
            yield* Effect.sleep("1 second");
            active -= slots;
            return { ok: true, output: "" };
          }),
      });
      const run = yield* runSteps([step("a", 3), step("b", 1)], {
        concurrency: 4,
        maxWorkers: 2,
        timeoutSeconds: 60,
        slotDirectory: yield* slotDirectory,
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      assert.deepStrictEqual(
        (yield* Fiber.join(run)).map((result) => result.outcome),
        ["pass", "pass"],
      );
      assert.deepStrictEqual(allocations, [2, 1]);
      assert.strictEqual(peak, 2);
    }),
  );

  it.effect(
    "gives the next free slot to the run holding the landing turn ahead of an earlier waiter",
    () =>
      Effect.gen(function* () {
        const started: Array<string> = [];
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              started.push(name);
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const directory = yield* slotDirectory;
        // A marker's journal with no database before it in the listing: no run may open it.
        NodeFS.writeFileSync(
          NodePath.join(directory, "landing-wait-0.sqlite-journal"),
          Buffer.alloc(512, 0xff),
        );
        const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory };
        const holder = yield* runSteps([step("holder", 3)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const earlier = yield* runSteps([step("earlier", 1)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const landing = yield* runSteps([step("landing", 1)], { ...options, landing: true }).pipe(
          Effect.forkChild,
        );
        for (let second = 0; second < 10; second++) yield* TestClock.adjust("1 second");
        yield* Effect.all([Fiber.join(holder), Fiber.join(earlier), Fiber.join(landing)]);

        assert.deepStrictEqual(started, ["holder", "landing", "earlier"]);
      }),
  );

  it.effect("starts no other run's step until the run holding the landing turn ends", () =>
    Effect.gen(function* () {
      const landingStarted = yield* Deferred.make<void>();
      const finishLanding = yield* Deferred.make<void>();
      const started: Array<string> = [];
      const options = { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory };
      const landing = yield* runSteps(
        [
          {
            name: "landing",
            run: () =>
              Deferred.succeed(landingStarted, undefined).pipe(
                Effect.andThen(Deferred.await(finishLanding)),
                Effect.as({ ok: true, output: "" }),
              ),
          },
        ],
        { ...options, landing: true },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(landingStarted);
      const other = yield* runSteps(
        [
          {
            name: "other",
            run: () =>
              Effect.sync(() => started.push("other")).pipe(Effect.as({ ok: true, output: "" })),
          },
        ],
        options,
      ).pipe(Effect.forkChild);
      // A slot is free all along; the landing's marker alone keeps the other run waiting.
      for (let second = 0; second < 5; second++) yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(started, []);

      yield* Deferred.succeed(finishLanding, undefined);
      yield* Fiber.join(landing);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(other);
      assert.deepStrictEqual(started, ["other"]);
    }),
  );

  it.effect("starts a landing's step only once it holds its marker", () =>
    Effect.gen(function* () {
      const directory = yield* slotDirectory;
      const file = NodePath.join(directory, `landing-wait-${process.pid}.sqlite`);
      // Another run's stale-marker check, holding the marker as the landing first takes a slot.
      const checker = yield* Effect.acquireRelease(
        Effect.sync(() => new NodeSqlite.DatabaseSync(file)),
        (db) => Effect.sync(() => db.isOpen && db.close()),
      );
      checker.exec("BEGIN EXCLUSIVE;");
      const marked: Array<boolean> = [];
      const reported: Array<number> = [];
      const landing = yield* runSteps(
        [
          {
            name: "landing",
            run: () =>
              Effect.sync(() => {
                const probe = new NodeSqlite.DatabaseSync(file);
                try {
                  probe.exec("PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE;");
                  marked.push(false);
                } catch (cause) {
                  marked.push(String(cause).includes("database is locked"));
                } finally {
                  probe.close();
                }
                return { ok: true, output: "" };
              }),
          },
        ],
        {
          concurrency: 1,
          timeoutSeconds: 60,
          slotDirectory: directory,
          landing: true,
          onSlotWaitMs: (ms) => reported.push(ms),
        },
      ).pipe(Effect.forkChild);
      // A slot is free all along; only the missing marker holds the step back.
      for (let second = 0; second < 3; second++) yield* TestClock.adjust("1 second");
      assert.deepStrictEqual(marked, []);

      checker.close();
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(landing);
      assert.deepStrictEqual(marked, [true]);
      assert.deepStrictEqual(reported, [4000]);
    }),
  );

  it.effect(
    "finishes unmarking a landing run when another run still holds the marker file open",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const options = { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir };
        const holder = yield* runSteps([step("holder", 2)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("100 millis");
        const landing = yield* runSteps([step("landing", 1)], { ...options, landing: true }).pipe(
          Effect.forkChild,
        );
        yield* TestClock.adjust("100 millis");
        const markerPath = NodePath.join(dir, `landing-wait-${process.pid}.sqlite`);
        assert.isTrue(NodeFS.existsSync(markerPath));
        // Hold the marker file open while the landing run takes the freed slot and unmarks itself.
        const probe = new NodeSqlite.DatabaseSync(markerPath);
        try {
          for (let second = 0; second < 4; second++) yield* TestClock.adjust("1 second");
          const [holderResults, landingResults] = yield* Effect.all([
            Fiber.join(holder),
            Fiber.join(landing),
          ]);
          assert.strictEqual(holderResults[0]?.outcome, "pass");
          assert.strictEqual(landingResults[0]?.outcome, "pass");
        } finally {
          probe.close();
        }
        // Once the probe closes, a later non-landing run takes a slot and removes any leftover marker.
        const after = yield* runSteps([step("after", 0)], options).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const afterResults = yield* Fiber.join(after);
        assert.strictEqual(afterResults[0]?.outcome, "pass");
        assert.isFalse(NodeFS.existsSync(markerPath));
      }),
  );

  // Windows refuses to remove a file another run has open. macOS gets the same refusal (EPERM) from
  // its immutable flag.
  it.effect.skipIf(!["darwin", "win32"].includes(HostProcess.Platform.defaultValue()))(
    "passes a landing that Windows keeps from removing its marker",
    () =>
      Effect.gen(function* () {
        const directory = yield* slotDirectory;
        const file = NodePath.join(directory, `landing-wait-${process.pid}.sqlite`);
        let refuseRemoval = () => {};
        let allowRemoval = () => {};
        if (HostProcess.Platform.defaultValue() === "win32") {
          let checker: NodeSqlite.DatabaseSync | undefined;
          refuseRemoval = () => (checker = new NodeSqlite.DatabaseSync(file));
          allowRemoval = () => checker?.close();
        } else {
          const flag = (value: string) => NodeChildProcess.execFileSync("chflags", [value, file]);
          refuseRemoval = () => flag("uchg");
          allowRemoval = () => NodeFS.existsSync(file) && flag("nouchg");
        }
        yield* Effect.addFinalizer(() => Effect.sync(() => void allowRemoval()));
        const results = yield* runSteps(
          [
            {
              name: "landing",
              run: () =>
                Effect.sync(() => {
                  refuseRemoval();
                  return { ok: true, output: "" };
                }),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: directory, landing: true },
        ).pipe(Effect.provideService(HostProcess.Platform, "win32"));
        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass"],
        );
        assert.isTrue(NodeFS.existsSync(file), "the removal was refused");
      }),
  );

  it.effect("interrupts a step at its timeout and reports TIMEOUT, apart from FAIL", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: () =>
              Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => (interrupted = true)))),
          },
          { name: "fails", run: () => Effect.succeed({ ok: false, output: "error" }) },
          { name: "passes", run: () => Effect.succeed({ ok: true, output: "" }) },
          { name: "allowed longer", run: () => Effect.never, timeoutSeconds: 20 },
        ],
        { concurrency: 4, timeoutSeconds: 10, slotDirectory: yield* slotDirectory },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      assert.isTrue(interrupted);
      yield* TestClock.adjust("10 seconds");
      const results = yield* Fiber.join(fiber);

      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["fails", "FAIL", "0.0s"],
          ["passes", "pass", "0.0s"],
          ["allowed longer", "TIMEOUT", "killed after 20s"],
        ],
      );
    }),
  );

  it.effect.each([true, false])(
    "stops every other step at the first failure only under the landing turn (%s)",
    (landing) =>
      Effect.gen(function* () {
        const interrupted = yield* Deferred.make<void>();
        const failing = yield* Deferred.make<void>();
        const fiber = yield* runSteps(
          [
            {
              name: "long",
              run: () =>
                Deferred.succeed(failing, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
                ),
            },
            {
              name: "fails",
              run: () =>
                Deferred.await(failing).pipe(Effect.as({ ok: false, output: "lint error" })),
            },
            { name: "waits for a slot", run: () => Effect.succeed({ ok: true, output: "" }) },
          ],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory, landing },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 minute");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome }) => [name, outcome]),
          landing
            ? [
                ["long", "STOPPED"],
                ["fails", "FAIL"],
                ["waits for a slot", "STOPPED"],
              ]
            : [
                ["long", "TIMEOUT"],
                ["fails", "FAIL"],
                ["waits for a slot", "pass"],
              ],
        );
        assert.isTrue(yield* Deferred.isDone(interrupted));
      }),
  );

  it.effect(
    "stops in-flight and waiting slowTest steps when a static check fails or times out while sibling static checks finish",
    () =>
      Effect.gen(function* () {
        const testStarted = yield* Deferred.make<void>();
        const testInterrupted = yield* Deferred.make<void>();
        const finishSiblingStatic = yield* Deferred.make<void>();
        const waitingTestStarted = yield* Deferred.make<void>();
        const fiber = yield* runSteps(
          [
            {
              name: "lint",
              run: () =>
                Deferred.await(testStarted).pipe(Effect.as({ ok: false, output: "lint error" })),
            },
            {
              name: "typecheck @t3tools/shared",
              run: () =>
                Deferred.await(finishSiblingStatic).pipe(Effect.as({ ok: true, output: "" })),
            },
            {
              name: "test (12 files)",
              serial: true,
              slowTest: true,
              run: () =>
                Deferred.succeed(testStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(testInterrupted, undefined)),
                ),
            },
            {
              name: "suite apps/server",
              serial: true,
              slowTest: true,
              run: () =>
                Deferred.succeed(waitingTestStarted, undefined).pipe(
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 3, timeoutSeconds: 60, slotDirectory: yield* slotDirectory },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(testInterrupted);
        yield* Deferred.succeed(finishSiblingStatic, undefined);
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome, note }) => [name, outcome, note]),
          [
            ["lint", "FAIL", []],
            ["typecheck @t3tools/shared", "pass", []],
            ["test (12 files)", "STOPPED", ["stopped after lint ended FAIL"]],
            ["suite apps/server", "STOPPED", ["stopped after lint ended FAIL"]],
          ],
        );
        assert.isFalse(yield* Deferred.isDone(waitingTestStarted));

        // A static check TIMEOUT also stops slowTest steps while sibling static checks finish.
        const timeoutInterrupted = yield* Deferred.make<void>();
        const finishAfterTimeout = yield* Deferred.make<void>();
        const timeoutFiber = yield* runSteps(
          [
            { name: "knip 1/1", timeoutSeconds: 5, run: () => Effect.never },
            {
              name: "format",
              run: () =>
                Deferred.await(finishAfterTimeout).pipe(Effect.as({ ok: true, output: "" })),
            },
            {
              name: "test (3 files)",
              slowTest: true,
              run: () =>
                Effect.never.pipe(
                  Effect.onInterrupt(() => Deferred.succeed(timeoutInterrupted, undefined)),
                ),
            },
          ],
          { concurrency: 3, timeoutSeconds: 60, slotDirectory: yield* slotDirectory },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        yield* Deferred.await(timeoutInterrupted);
        yield* Deferred.succeed(finishAfterTimeout, undefined);
        const timeoutResults = yield* Fiber.join(timeoutFiber);
        assert.deepStrictEqual(
          timeoutResults.map(({ name, outcome, note }) => [name, outcome, note]),
          [
            ["knip 1/1", "TIMEOUT", []],
            ["format", "pass", []],
            ["test (3 files)", "STOPPED", ["stopped after knip 1/1 ended TIMEOUT"]],
          ],
        );
      }),
  );

  it.effect.each([false, true])(
    "slowTest failure leaves sibling static checks running outside landing but stops them under landing (%s)",
    (landing) =>
      Effect.gen(function* () {
        const staticStarted = yield* Deferred.make<void>();
        const staticInterrupted = yield* Deferred.make<void>();
        const releaseStatic = yield* Deferred.make<void>();
        const fiber = yield* runSteps(
          [
            {
              name: "test (2 files)",
              slowTest: true,
              run: () =>
                Deferred.await(staticStarted).pipe(Effect.as({ ok: false, output: "test failed" })),
            },
            {
              name: "typecheck @t3tools/web",
              run: () =>
                Deferred.succeed(staticStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStatic)),
                  Effect.as({ ok: true, output: "" }),
                  Effect.onInterrupt(() => Deferred.succeed(staticInterrupted, undefined)),
                ),
            },
          ],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: yield* slotDirectory, landing },
        ).pipe(Effect.forkChild);

        if (landing) {
          yield* Deferred.await(staticInterrupted);
        } else {
          yield* Deferred.await(staticStarted);
          yield* Deferred.succeed(releaseStatic, undefined);
        }
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome, note }) => [name, outcome, note]),
          landing
            ? [
                ["test (2 files)", "FAIL", []],
                ["typecheck @t3tools/web", "STOPPED", []],
              ]
            : [
                ["test (2 files)", "FAIL", []],
                ["typecheck @t3tools/web", "pass", []],
              ],
        );
        assert.strictEqual(yield* Deferred.isDone(staticInterrupted), landing);
      }),
  );

  it.effect(
    "failFast without a landing turn stops remaining slowTest steps on slowTest failure while static checks finish and keeps normal slot priority",
    () =>
      Effect.gen(function* () {
        const otherSlowStarted = yield* Deferred.make<void>();
        const otherSlowInterrupted = yield* Deferred.make<void>();
        const queuedSlowStarted = yield* Deferred.make<void>();
        const staticStarted = yield* Deferred.make<void>();
        const staticInterrupted = yield* Deferred.make<void>();
        const releaseStatic = yield* Deferred.make<void>();
        const fiber = yield* runSteps(
          [
            {
              name: "typecheck @t3tools/web",
              run: () =>
                Deferred.succeed(staticStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStatic)),
                  Effect.as({ ok: true, output: "" }),
                  Effect.onInterrupt(() => Deferred.succeed(staticInterrupted, undefined)),
                ),
            },
            {
              name: "node --test (2 files)",
              slowTest: true,
              run: () =>
                Deferred.await(otherSlowStarted).pipe(
                  Effect.andThen(Deferred.await(staticStarted)),
                  Effect.as({ ok: false, output: "node test failed" }),
                ),
            },
            {
              name: "test (8 files)",
              slowTest: true,
              run: () =>
                Deferred.succeed(otherSlowStarted, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(otherSlowInterrupted, undefined)),
                ),
            },
            {
              name: "render budget",
              serial: true,
              slowTest: true,
              run: () =>
                Deferred.succeed(queuedSlowStarted, undefined).pipe(
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          {
            concurrency: 3,
            timeoutSeconds: 60,
            slotDirectory: yield* slotDirectory,
            landing: false,
            failFast: true,
          },
        ).pipe(Effect.forkChild);

        yield* Deferred.await(otherSlowInterrupted);
        yield* Deferred.succeed(releaseStatic, undefined);
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map(({ name, outcome, note }) => [name, outcome, note]),
          [
            ["typecheck @t3tools/web", "pass", []],
            ["node --test (2 files)", "FAIL", []],
            ["test (8 files)", "STOPPED", ["stopped after node --test (2 files) ended FAIL"]],
            ["render budget", "STOPPED", ["stopped after node --test (2 files) ended FAIL"]],
          ],
        );
        assert.isFalse(yield* Deferred.isDone(staticInterrupted));
        assert.isFalse(yield* Deferred.isDone(queuedSlowStarted));

        // Slot priority stays with landing: true; failFast without landing waits behind earlier runs.
        const priorityDir = yield* slotDirectory;
        const started: Array<string> = [];
        const step = (name: string, seconds: number): Step<never> => ({
          name,
          run: () =>
            Effect.gen(function* () {
              started.push(name);
              yield* Effect.sleep(`${seconds} seconds`);
              return { ok: true, output: "" };
            }),
        });
        const baseOptions = { concurrency: 1, timeoutSeconds: 60, slotDirectory: priorityDir };
        const holder = yield* runSteps([step("holder", 3)], baseOptions).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const earlier = yield* runSteps([step("earlier", 1)], baseOptions).pipe(Effect.forkChild);
        yield* TestClock.adjust("1 second");
        const failFastOnly = yield* runSteps([step("fail-fast", 1)], {
          ...baseOptions,
          failFast: true,
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        yield* Effect.all([Fiber.join(holder), Fiber.join(earlier), Fiber.join(failFastOnly)]);
        assert.deepStrictEqual(started, ["holder", "earlier", "fail-fast"]);
      }),
  );

  it("extracts slow passing test markers from ANSI-prefixed output and formats a summary", () => {
    assert.strictEqual(SLOW_TEST_MARKER, "__T3_SLOW_TEST__=");
    const ansi = `${String.fromCharCode(0x1b)}[36m@t3tools/server#test-cache:${String.fromCharCode(0x1b)}[0m `;
    const slower = {
      file: "apps/server/src/slow.test.ts",
      name: "handles heavy integration",
      durationMs: 7_500,
      timeoutMs: 10_000,
    };
    const moderate = {
      file: "apps/web/src/medium.test.ts",
      name: "renders table",
      durationMs: 400,
      timeoutMs: 1_000,
    };
    const output = [
      " ✓ apps/web/src/medium.test.ts (1 test) 400ms",
      `${ansi}${SLOW_TEST_MARKER}${JSON.stringify(moderate)}`,
      `${ansi}${SLOW_TEST_MARKER}${JSON.stringify({ ...moderate, durationMs: 450 })}`,
      `${SLOW_TEST_MARKER}${JSON.stringify(slower)}`,
      `${SLOW_TEST_MARKER}{not valid json`,
      "Test Files  2 passed (2)",
    ].join("\n");

    const extracted = extractSlowPassingTests(output);
    assert.deepStrictEqual(extracted.tests, [slower, { ...moderate, durationMs: 450 }]);
    assert.strictEqual(
      extracted.cleanedOutput,
      [
        " ✓ apps/web/src/medium.test.ts (1 test) 400ms",
        `${SLOW_TEST_MARKER}{not valid json`,
        "Test Files  2 passed (2)",
      ].join("\n"),
    );

    assert.deepStrictEqual(formatSlowPassingTestsSummary([]), []);
    assert.deepStrictEqual(formatSlowPassingTestsSummary(extracted.tests), [
      "  slow passing tests (>25% of timeout; test at a lower layer or make the case cheaper):",
      "    apps/server/src/slow.test.ts :: handles heavy integration (7.50s / 10.00s, 75%)",
      "    apps/web/src/medium.test.ts :: renders table (450ms / 1.00s, 45%)",
    ]);
  });

  it.effect("does not count a Mac's sleep against a step's timeout", () =>
    Effect.gen(function* () {
      // A timer of a Mac that sleeps: it fires once, however long past its time the Mac woke.
      const timers = yield* Queue.unbounded<Deferred.Deferred<void>>();
      const clock = yield* Clock.Clock;
      let asleepMillis = 0;
      const fiber = yield* runSteps([{ name: "hangs", run: () => Effect.never }], {
        concurrency: 1,
        timeoutSeconds: 10,
        slotDirectory: yield* slotDirectory,
      }).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.sync(() => asleepMillis),
          sleep: () =>
            Effect.suspend(() => {
              const wake = Deferred.makeUnsafe<void>();
              return Queue.offer(timers, wake).pipe(Effect.andThen(Deferred.await(wake)));
            }),
        }),
        Effect.forkChild,
      );
      const nextTimer = Effect.raceFirst(
        Queue.take(timers),
        Fiber.join(fiber).pipe(Effect.andThen(Effect.die("the step was killed"))),
      );
      const first = yield* nextTimer;
      asleepMillis = 900_000;
      yield* Deferred.succeed(first, undefined);
      // Nine of its ten seconds awake are left.
      for (let second = 1; second < 10; second++) {
        yield* Deferred.succeed(yield* nextTimer, undefined);
      }
      const [result] = yield* Fiber.join(fiber);

      assert.deepStrictEqual([result?.outcome, result?.time], ["TIMEOUT", "killed after 10s"]);
    }),
  );

  it.effect("prints what a step wrote before its timeout killed it", () =>
    Effect.gen(function* () {
      const logs: Array<string> = [];
      const fiber = yield* runSteps(
        [
          {
            name: "hangs after writing",
            run: (_slots, collect) =>
              Effect.sync(() => collect("FAIL apps/server/x.test.ts\n")).pipe(
                Effect.andThen(Effect.never),
              ),
          },
        ],
        { concurrency: 1, timeoutSeconds: 10, slotDirectory: yield* slotDirectory },
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => void logs.push(args.join(" ")),
        } as Console.Console),
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(fiber);
      assert.isTrue(logs.some((line) => line.includes("FAIL apps/server/x.test.ts")));
    }),
  );

  it.effect("records exact slotWaitMs when another run holds every budget slot", () =>
    Effect.gen(function* () {
      const dir = yield* slotDirectory;
      const holderStarted = yield* Deferred.make<void>();
      const releaseHolder = yield* Deferred.make<void>();
      const waitingEntered = yield* Deferred.make<void>();
      const reported: Array<number> = [];
      const holder = yield* runSteps(
        [
          {
            name: "holder",
            run: () =>
              Deferred.succeed(holderStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseHolder)),
                Effect.as({ ok: true, output: "" }),
              ),
          },
        ],
        { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(holderStarted);

      const waiter = yield* runSteps(
        [{ name: "waiter", run: () => Effect.succeed({ ok: true, output: "" }) }],
        {
          concurrency: 1,
          timeoutSeconds: 60,
          slotDirectory: dir,
          onSlotWaitMs: (ms) => reported.push(ms),
        },
      ).pipe(
        Effect.provideService(Console.Console, {
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            if (args.join(" ").includes("hold every slot")) {
              Deferred.doneUnsafe(waitingEntered, Exit.void);
            }
          },
        } as Console.Console),
        Effect.forkChild,
      );
      yield* Deferred.await(waitingEntered);
      yield* TestClock.adjust("1 second");
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(releaseHolder, undefined);
      yield* Fiber.join(holder);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(waiter);

      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["pass"],
      );
      assert.deepStrictEqual(reported, [3000]);
    }),
  );

  it.effect("keeps slotWaitMs at 0 when this run's own steps occupy every slot", () =>
    Effect.gen(function* () {
      const dir = yield* slotDirectory;
      const firstStarted = yield* Deferred.make<void>();
      const reported: Array<number> = [];
      const run = yield* runSteps(
        [
          {
            name: "first",
            run: () =>
              Deferred.succeed(firstStarted, undefined).pipe(
                Effect.andThen(Effect.sleep("3 seconds")),
                Effect.as({ ok: true, output: "" }),
              ),
          },
          { name: "second", run: () => Effect.succeed({ ok: true, output: "" }) },
        ],
        {
          concurrency: 1,
          timeoutSeconds: 60,
          slotDirectory: dir,
          onSlotWaitMs: (ms) => reported.push(ms),
        },
      ).pipe(Effect.forkChild);
      yield* Deferred.await(firstStarted);
      for (let second = 0; second < 4; second++) yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(run);

      assert.deepStrictEqual(
        results.map((result) => result.outcome),
        ["pass", "pass"],
      );
      assert.deepStrictEqual(reported, [0]);
    }),
  );

  it.effect(
    "records elapsed slotWaitMs when a waiting run is interrupted before acquiring a slot",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const holderStarted = yield* Deferred.make<void>();
        const releaseHolder = yield* Deferred.make<void>();
        const waitingEntered = yield* Deferred.make<void>();
        const reported: Array<number> = [];
        const holder = yield* runSteps(
          [
            {
              name: "holder",
              run: () =>
                Deferred.succeed(holderStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseHolder)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(holderStarted);

        const waiter = yield* runSteps(
          [{ name: "waiter", run: () => Effect.succeed({ ok: true, output: "" }) }],
          {
            concurrency: 1,
            timeoutSeconds: 60,
            slotDirectory: dir,
            onSlotWaitMs: (ms) => reported.push(ms),
          },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("hold every slot")) {
                Deferred.doneUnsafe(waitingEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(waitingEntered);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");
        yield* Fiber.interrupt(waiter);
        yield* Deferred.succeed(releaseHolder, undefined);
        yield* Fiber.join(holder);

        assert.deepStrictEqual(reported, [2000]);
      }),
  );

  it.effect(
    "counts only the holding === 0 interval when holding drops from > 0 to 0 across take() iterations",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        // External run holds slot 0.
        const externalSlot = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(NodePath.join(dir, "slot-0.sqlite"))),
          (db) => Effect.sync(() => db.isOpen && db.close()),
        );
        externalSlot.exec("BEGIN EXCLUSIVE;");

        const step1Started = yield* Deferred.make<void>();
        const releaseStep1 = yield* Deferred.make<void>();
        const waitingEntered = yield* Deferred.make<void>();
        const reported: Array<number> = [];

        const run = yield* runSteps(
          [
            {
              name: "step1",
              workers: 1,
              run: () =>
                Deferred.succeed(step1Started, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseStep1)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
            {
              name: "step2",
              workers: 1,
              run: () => Effect.succeed({ ok: true, output: "" }),
            },
          ],
          {
            concurrency: 2,
            timeoutSeconds: 60,
            slotDirectory: dir,
            onSlotWaitMs: (ms) => reported.push(ms),
          },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("hold every slot")) {
                Deferred.doneUnsafe(waitingEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.forkChild,
        );

        // step1 holds slot 1 (holding === 1) while externalSlot holds slot 0; step2 waits internally.
        yield* Deferred.await(step1Started);
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");

        // Block slot acquisition externally right before step1 finishes so holding drops 1 -> 0
        // and step2 transitions to waiting externally with holding === 0.
        const markerPath = NodePath.join(dir, "landing-wait-external.sqlite");
        const externalMarker = yield* Effect.acquireRelease(
          Effect.sync(() => new NodeSqlite.DatabaseSync(markerPath)),
          (db) =>
            Effect.sync(() => {
              if (db.isOpen) db.close();
              NodeFS.rmSync(markerPath, { force: true });
            }),
        );
        externalMarker.exec("BEGIN EXCLUSIVE;");

        yield* Deferred.succeed(releaseStep1, undefined);
        yield* Deferred.await(waitingEntered);

        // Advance 3 seconds while holding === 0: only this interval must be counted in slotWaitMs.
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");
        externalMarker.close();
        NodeFS.rmSync(markerPath, { force: true });
        yield* TestClock.adjust("1 second");

        const results = yield* Fiber.join(run);
        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass"],
        );
        assert.deepStrictEqual(reported, [3000]);
      }),
  );

  it.effect(
    "treats SQLITE_NOTADB on budget slots, landing markers, and partition locks as contended, handles ensureSqliteHeader BUSY races, initializes headers, warns once with recovery hint, and fails on non-transient errors",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const slot0 = NodePath.join(dir, "slot-0.sqlite");
        // Seed a 0-byte slot file (the exact macOS state when another holder has an unsynced journal).
        NodeFS.writeFileSync(slot0, "");
        const realSlot0 = NodeFS.realpathSync(slot0);
        const notADbError = () =>
          Object.assign(new Error("file is not a database"), { errcode: 26 });
        const busyError = () => Object.assign(new Error("database is locked"), { errcode: 5 });

        let remainingNotADb = 4;
        const warnings: Array<string> = [];
        const origExec = NodeSqlite.DatabaseSync.prototype.exec;
        const origClose = NodeSqlite.DatabaseSync.prototype.close;
        using execSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (
              remainingNotADb > 0 &&
              sql.includes("BEGIN EXCLUSIVE") &&
              (this.location() === slot0 || this.location() === realSlot0)
            ) {
              remainingNotADb -= 1;
              throw notADbError();
            }
            return origExec.call(this, sql);
          });

        const waitingEntered = yield* Deferred.make<void>();
        const run = yield* runSteps(
          [{ name: "step", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("hold every slot")) {
                Deferred.doneUnsafe(waitingEntered, Exit.void);
              }
            },
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          } as Console.Console),
          Effect.onExit(() => Deferred.succeed(waitingEntered, undefined)),
          Effect.forkChild,
        );

        yield* Deferred.await(waitingEntered);
        for (let tick = 0; tick < 5; tick++) yield* TestClock.adjust("1 second");
        const results = yield* Fiber.join(run);
        execSpy.mockRestore();

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass"],
        );
        // Never unlinked, and initialized with a real SQLite header page on first acquisition.
        assert.isTrue(NodeFS.existsSync(slot0));
        assert.isAtLeast(NodeFS.statSync(slot0).size, 4096);
        assert.strictEqual(
          NodeFS.readFileSync(slot0).subarray(0, 16).toString("utf8"),
          "SQLite format 3\0",
        );
        // Persistent NOTADB warns once with a recovery hint rather than spamming every poll.
        const notADbWarnings = warnings.filter(
          (line) => line.includes("slot-0.sqlite") && line.includes("SQLITE_NOTADB"),
        );
        assert.strictEqual(notADbWarnings.length, 1);
        assert.include(notADbWarnings[0]!, `remove ${slot0}`);

        // With 2 slots, a NOTADB slot-0 (including errcode-less message fallback) falls through
        // immediately to slot-1 without waiting.
        let slot0Fails = true;
        using fallthroughSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (slot0Fails && sql.includes("BEGIN EXCLUSIVE")) {
              slot0Fails = false;
              throw new Error("file is encrypted or is not a database");
            }
            return origExec.call(this, sql);
          });
        const fallthrough = yield* runSteps(
          [{ name: "step", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: dir },
        );
        fallthroughSpy.mockRestore();
        assert.deepStrictEqual(
          fallthrough.map((result) => result.outcome),
          ["pass"],
        );

        // Losing the COMMIT -> BEGIN EXCLUSIVE race inside ensureSqliteHeader closes the handle
        // cleanly and retries (concurrency 1) or falls through (concurrency 2) without handle leaks.
        const raceDir = yield* slotDirectory;
        const raceSlot0 = NodePath.join(raceDir, "slot-0.sqlite");
        NodeFS.writeFileSync(raceSlot0, "");
        let retryRaceOnce = true;
        let failedRetryHandle: NodeSqlite.DatabaseSync | undefined;
        let closedFailedRetryHandle = false;
        using retryCloseSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "close")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync) {
            if (this === failedRetryHandle) closedFailedRetryHandle = true;
            return origClose.call(this);
          });
        using retryRaceSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (retryRaceOnce && sql.includes("PRAGMA user_version = 1")) {
              retryRaceOnce = false;
              failedRetryHandle = this;
              origExec.call(this, "PRAGMA user_version = 1; COMMIT;");
              throw busyError();
            }
            return origExec.call(this, sql);
          });
        const raceWaitEntered = yield* Deferred.make<void>();
        const raceRun = yield* runSteps(
          [{ name: "after-header-race", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: raceDir },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("hold every slot")) {
                Deferred.doneUnsafe(raceWaitEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.onExit(() => Deferred.succeed(raceWaitEntered, undefined)),
          Effect.forkChild,
        );
        yield* Deferred.await(raceWaitEntered);
        assert.isTrue(closedFailedRetryHandle);
        yield* TestClock.adjust("1 second");
        const raceResults = yield* Fiber.join(raceRun);
        retryRaceSpy.mockRestore();
        retryCloseSpy.mockRestore();
        assert.deepStrictEqual(
          raceResults.map((result) => result.outcome),
          ["pass"],
        );
        assert.isAtLeast(NodeFS.statSync(raceSlot0).size, 4096);

        const fallthroughRaceDir = yield* slotDirectory;
        NodeFS.writeFileSync(NodePath.join(fallthroughRaceDir, "slot-0.sqlite"), "");
        let fallthroughRaceOnce = true;
        let failedFallthroughHandle: NodeSqlite.DatabaseSync | undefined;
        let closedFailedFallthroughHandle = false;
        using fallthroughCloseSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "close")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync) {
            if (this === failedFallthroughHandle) closedFailedFallthroughHandle = true;
            return origClose.call(this);
          });
        using fallthroughRaceSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (fallthroughRaceOnce && sql.includes("PRAGMA user_version = 1")) {
              fallthroughRaceOnce = false;
              failedFallthroughHandle = this;
              origExec.call(this, "PRAGMA user_version = 1; COMMIT;");
              throw busyError();
            }
            return origExec.call(this, sql);
          });
        const fallthroughRaceResults = yield* runSteps(
          [
            {
              name: "fallthrough-header-race",
              run: () => Effect.succeed({ ok: true, output: "" }),
            },
          ],
          { concurrency: 2, timeoutSeconds: 60, slotDirectory: fallthroughRaceDir },
        );
        fallthroughRaceSpy.mockRestore();
        fallthroughCloseSpy.mockRestore();
        assert.isTrue(closedFailedFallthroughHandle);
        assert.deepStrictEqual(
          fallthroughRaceResults.map((result) => result.outcome),
          ["pass"],
        );

        // Partition locks (testCachePartition / tryLockPartitions) treat SQLITE_NOTADB (including
        // errstr-only errors) as contended and initialize `${partitions}.sqlite` via ensureSqliteHeader.
        const partitions = NodePath.join(dir, "tests");
        const partitionLockFile = `${partitions}.sqlite`;
        NodeFS.writeFileSync(partitionLockFile, "");
        let partitionNotADb = true;
        const partitionContended = yield* Deferred.make<void>();
        using partitionSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (partitionNotADb && sql.includes("BEGIN EXCLUSIVE")) {
              partitionNotADb = false;
              Deferred.doneUnsafe(partitionContended, Exit.void);
              throw Object.assign(new Error("sqlite failure"), {
                errstr: "file is not a database",
              });
            }
            return origExec.call(this, sql);
          });
        const partitionRun = yield* testCachePartition(partitions, "install").pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(partitionContended);
        yield* TestClock.adjust("1 second");
        const partitionResult = yield* Fiber.join(partitionRun);
        partitionSpy.mockRestore();
        assert.isFalse(partitionNotADb);
        assert.strictEqual(partitionResult, NodePath.join(partitions, "install.0"));
        assert.isTrue(NodeFS.existsSync(partitionLockFile));
        assert.isAtLeast(NodeFS.statSync(partitionLockFile).size, 4096);
        assert.strictEqual(
          NodeFS.readFileSync(partitionLockFile).subarray(0, 16).toString("utf8"),
          "SQLite format 3\0",
        );

        // Landing markers returning SQLITE_NOTADB are treated as held (not unlinked or fatal).
        const markerPath = NodePath.join(dir, "landing-wait-999999.sqlite");
        NodeFS.writeFileSync(markerPath, "");
        let markerNotADb = true;
        using markerSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(function (this: NodeSqlite.DatabaseSync, sql: string) {
            if (markerNotADb && sql.includes("BEGIN EXCLUSIVE")) {
              markerNotADb = false;
              throw notADbError();
            }
            return origExec.call(this, sql);
          });
        const markerWaitEntered = yield* Deferred.make<void>();
        const markerRun = yield* runSteps(
          [{ name: "after-marker", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, {
            ...globalThis.console,
            log: (...args: ReadonlyArray<unknown>) => {
              if (args.join(" ").includes("hold every slot")) {
                Deferred.doneUnsafe(markerWaitEntered, Exit.void);
              }
            },
          } as Console.Console),
          Effect.onExit(() => Deferred.succeed(markerWaitEntered, undefined)),
          Effect.forkChild,
        );
        yield* Deferred.await(markerWaitEntered);
        assert.isTrue(NodeFS.existsSync(markerPath));
        yield* TestClock.adjust("1 second");
        const markerResults = yield* Fiber.join(markerRun);
        markerSpy.mockRestore();
        assert.deepStrictEqual(
          markerResults.map((result) => result.outcome),
          ["pass"],
        );

        // Non-transient SQLite errors still fail immediately.
        using ioErrSpy = vi
          .spyOn(NodeSqlite.DatabaseSync.prototype, "exec")
          .mockImplementation(() => {
            throw Object.assign(new Error("disk I/O error"), { errcode: 10 });
          });
        const failure = yield* runSteps(
          [{ name: "fail", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(Effect.flip);
        ioErrSpy.mockRestore();
        assert.include(String(failure), "cannot take a budget slot");
        assert.include(String(failure), "disk I/O error");
      }),
  );

  it.effect(
    "grants budget slots in FIFO order across waiting runs, preserves landing priority, and cleans up waiter markers",
    () =>
      Effect.gen(function* () {
        const dir = yield* slotDirectory;
        const staleWaiter = NodePath.join(dir, "waiter-0000000000000001-0000000001-000001.sqlite");
        NodeFS.writeFileSync(staleWaiter, "");
        const waiterFiles = () =>
          NodeFS.readdirSync(dir).filter(
            (name) => name.startsWith("waiter-") && name.endsWith(".sqlite"),
          );

        const order: Array<string> = [];
        const watchWait = (entered: Deferred.Deferred<void>) => ({
          ...globalThis.console,
          log: (...args: ReadonlyArray<unknown>) => {
            if (args.join(" ").includes("hold every slot")) {
              Deferred.doneUnsafe(entered, Exit.void);
            }
          },
        });

        const holder1Started = yield* Deferred.make<void>();
        const releaseHolder1 = yield* Deferred.make<void>();
        const holder2Waiting = yield* Deferred.make<void>();
        const holder2Started = yield* Deferred.make<void>();
        const releaseHolder2 = yield* Deferred.make<void>();
        const holderRun = yield* runSteps(
          [
            {
              name: "holder-1",
              run: () =>
                Deferred.succeed(holder1Started, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseHolder1)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
            {
              name: "holder-2",
              run: () =>
                Effect.sync(() => {
                  order.push("holder-2");
                }).pipe(
                  Effect.andThen(Deferred.succeed(holder2Started, undefined)),
                  Effect.andThen(Deferred.await(releaseHolder2)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(holder2Waiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(holder1Started);

        const waiter1Waiting = yield* Deferred.make<void>();
        const waiter1Started = yield* Deferred.make<void>();
        const releaseWaiter1 = yield* Deferred.make<void>();
        const waiter1Run = yield* runSteps(
          [
            {
              name: "waiter-1",
              run: () =>
                Effect.sync(() => {
                  order.push("waiter-1");
                }).pipe(
                  Effect.andThen(Deferred.succeed(waiter1Started, undefined)),
                  Effect.andThen(Deferred.await(releaseWaiter1)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(waiter1Waiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(waiter1Waiting);

        // Stale waiter marker was cleaned up and the live waiter marker has a valid SQLite header.
        assert.isFalse(NodeFS.existsSync(staleWaiter));
        const activeWaiters = waiterFiles();
        assert.strictEqual(activeWaiters.length, 1);
        const waiter1File = NodePath.join(dir, activeWaiters[0]!);
        assert.isAtLeast(NodeFS.statSync(waiter1File).size, 4096);
        assert.strictEqual(
          NodeFS.readFileSync(waiter1File).subarray(0, 16).toString("utf8"),
          "SQLite format 3\0",
        );

        // Waiter 2 arrives strictly later while the slot is still held.
        yield* TestClock.adjust("100 millis");
        const waiter2Waiting = yield* Deferred.make<void>();
        const waiter2Started = yield* Deferred.make<void>();
        const releaseWaiter2 = yield* Deferred.make<void>();
        const waiter2Run = yield* runSteps(
          [
            {
              name: "waiter-2",
              run: () =>
                Effect.sync(() => {
                  order.push("waiter-2");
                }).pipe(
                  Effect.andThen(Deferred.succeed(waiter2Started, undefined)),
                  Effect.andThen(Deferred.await(releaseWaiter2)),
                  Effect.as({ ok: true, output: "" }),
                ),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(waiter2Waiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(waiter2Waiting);

        // Interrupting a waiting run cleans up its waiter marker cleanly.
        const cancelledWaiting = yield* Deferred.make<void>();
        const cancelledRun = yield* runSteps(
          [{ name: "cancelled", run: () => Effect.succeed({ ok: true, output: "" }) }],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(cancelledWaiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(cancelledWaiting);
        assert.strictEqual(waiterFiles().length, 3);
        yield* Fiber.interrupt(cancelledRun);
        assert.strictEqual(waiterFiles().length, 2);

        // Releasing holder-1 must NOT let holder-2 jump ahead of waiter-1 and waiter-2.
        yield* Deferred.succeed(releaseHolder1, undefined);
        yield* Deferred.await(holder2Waiting);

        // A latecomer arriving while slot-0 is free still yields to older live waiters.
        const latecomerWaiting = yield* Deferred.make<void>();
        const latecomerRun = yield* runSteps(
          [
            {
              name: "latecomer",
              run: () =>
                Effect.sync(() => {
                  order.push("latecomer");
                  return { ok: true, output: "" };
                }),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(latecomerWaiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(latecomerWaiting);

        // Waiter 1 takes the free slot first and removes its waiter marker.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(waiter1Started);
        assert.deepStrictEqual(order, ["waiter-1"]);
        assert.isFalse(NodeFS.existsSync(waiter1File));

        // A landing-turn run arriving now still outranks all waiting normal runs.
        const landingWaiting = yield* Deferred.make<void>();
        const landingRun = yield* runSteps(
          [
            {
              name: "landing",
              run: () =>
                Effect.sync(() => {
                  order.push("landing");
                  return { ok: true, output: "" };
                }),
            },
          ],
          { concurrency: 1, timeoutSeconds: 60, slotDirectory: dir, landing: true },
        ).pipe(
          Effect.provideService(Console.Console, watchWait(landingWaiting) as Console.Console),
          Effect.forkChild,
        );
        yield* Deferred.await(landingWaiting);

        yield* Deferred.succeed(releaseWaiter1, undefined);
        yield* Fiber.join(waiter1Run);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(landingRun);
        assert.deepStrictEqual(order, ["waiter-1", "landing"]);

        // Normal waiters resume in strict FIFO order: waiter-2 -> holder-2 -> latecomer.
        yield* TestClock.adjust("1 second");
        yield* Deferred.await(waiter2Started);
        assert.deepStrictEqual(order, ["waiter-1", "landing", "waiter-2"]);
        yield* Deferred.succeed(releaseWaiter2, undefined);
        yield* Fiber.join(waiter2Run);

        yield* TestClock.adjust("1 second");
        yield* Deferred.await(holder2Started);
        assert.deepStrictEqual(order, ["waiter-1", "landing", "waiter-2", "holder-2"]);
        yield* Deferred.succeed(releaseHolder2, undefined);
        yield* Fiber.join(holderRun);

        yield* TestClock.adjust("1 second");
        yield* Fiber.join(latecomerRun);
        assert.deepStrictEqual(order, ["waiter-1", "landing", "waiter-2", "holder-2", "latecomer"]);
        assert.deepStrictEqual(waiterFiles(), []);
      }),
  );

  it("bounds the test step by an explicit timeout and caps its per-file growth otherwise", () => {
    assert.strictEqual(testStepTimeoutSeconds(3, 900, false), 900);
    assert.strictEqual(testStepTimeoutSeconds(20, 900, false), 2400);
    assert.strictEqual(testStepTimeoutSeconds(34, 900, false), 3600);
    assert.strictEqual(testStepTimeoutSeconds(5000, 900, false), 3600);
    assert.strictEqual(testStepTimeoutSeconds(5000, 600, true), 600);
  });

  it("gives a landing's test steps its whole budget, before its turn as under it", () => {
    // What a landing passes before its turn: CHECK_CHANGED_TEST_STEP_MAX, no timeout, no T3_LANDING_TURN.
    const preTurn = Option.some(10_800);
    assert.strictEqual(testStepTimeoutSeconds(4, 900, false, preTurn), 10_800);
    assert.strictEqual(testStepTimeoutSeconds(34, 900, false, preTurn), 10_800);
    assert.strictEqual(testStepTimeoutSeconds(4, 900, false, Option.some(1200)), 1200);
    assert.strictEqual(testStepTimeoutSeconds(4, 600, true, preTurn), 600);
    // The React Compiler step: no per-file growth, so 900 s outside a landing and the budget inside one.
    assert.strictEqual(testStepTimeoutSeconds(0, 900, false), 900);
    assert.strictEqual(testStepTimeoutSeconds(0, 900, false, preTurn), 10_800);
  });

  it("gives each node --test batch the test step's time limit for its file count", () => {
    const files = Array.from(
      { length: 36 },
      (_, index) => `.github/scripts/case-${index}.test.cjs`,
    );
    const steps = nodeTestSteps(
      files,
      (count) => testStepTimeoutSeconds(count, 900, false),
      () => () => Effect.never,
    );
    assert.deepStrictEqual(
      steps.map(({ name, workers, serial, timeoutSeconds }) => ({
        name,
        workers,
        serial,
        timeoutSeconds,
      })),
      [{ name: "node --test (36 files)", workers: 36, serial: true, timeoutSeconds: 3600 }],
    );
  });

  it("splits a path list into steps whose arguments fit a Windows command line", () => {
    assert.deepStrictEqual(argumentBatches([], 10), []);
    assert.deepStrictEqual(argumentBatches(["aaaa", "bbbb", "cc", "dddddddddddd", "e"], 10), [
      ["aaaa", "bbbb"],
      ["cc"],
      ["dddddddddddd"],
      ["e"],
    ]);
  });

  it("names each changed file once, by the tree or, where the tree hides it, by its bytes", () => {
    const before = new Map([
      ["crlf.ts", "lf digest"],
      ["new.ts", ""],
    ]);
    const after = new Map([
      ["crlf.ts", "crlf digest"],
      ["new.ts", "new digest"],
    ]);
    const paths = changedPaths([{ status: "A", path: "new.ts" }], before, after);
    assert.deepStrictEqual(paths, [
      "A\tnew.ts",
      "M\tcrlf.ts (bytes on disk only, such as line endings)",
    ]);
    const many = Array.from({ length: 22 }, (_, index) => `A\tfile-${index}.ts`);
    const message = changedWhileCheckingMessage(many);
    assert.include(message, "A\tfile-19.ts");
    assert.notInclude(message, "A\tfile-20.ts");
    assert.include(message, "and 2 more");
  });

  it("runs the .github/scripts node:test files with node --test, not vitest", () => {
    assert.deepStrictEqual(
      splitTests([
        "apps/server/src/ws.test.ts",
        ".github/scripts/ci-changes.test.cjs",
        ".github\\scripts\\thread-transfer-report.test.cjs",
        "scripts/check-changed.test.ts",
      ]),
      {
        vitestTests: ["apps/server/src/ws.test.ts", "scripts/check-changed.test.ts"],
        nodeTests: [
          ".github/scripts/ci-changes.test.cjs",
          ".github\\scripts\\thread-transfer-report.test.cjs",
        ],
      },
    );
  });

  type GitReply = {
    readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode>;
    readonly stdout?: string;
    readonly stderr?: string;
  };
  const fakeGit = (reply: (args: ReadonlyArray<string>) => GitReply) =>
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        const literalArgs = args.map((arg) => {
          if (typeof arg !== "string")
            throw new Error("The Git test double expects literal arguments");
          return arg;
        });
        const { exitCode, stdout = "", stderr = "" } = reply(literalArgs);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode,
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: Sink.drain,
          stdout: Stream.encodeText(Stream.make(stdout)),
          stderr: Stream.encodeText(Stream.make(stderr)),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
        });
      }),
    );
  const exited = (code: number) => Effect.succeed(ChildProcessSpawner.ExitCode(code));

  it.effect("fails instead of returning an empty file list when git exits nonzero", () =>
    Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeGit(() => ({ exitCode: exited(0), stdout: "a.ts\nb.ts\n" })),
        ),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeGit(() => ({ exitCode: exited(128), stderr: "fatal: index file corrupt" })),
        ),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    }),
  );

  it.effect("fails a git call that runs past its time limit", () =>
    Effect.gen(function* () {
      const listing = yield* gitLines("/repo", ["ls-files", "--others"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          fakeGit(() => ({ exitCode: Effect.never })),
        ),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust(GIT_TIMEOUT);
      assert.strictEqual(
        yield* Fiber.join(listing),
        `check:changed: git ls-files --others did not finish within ${GIT_TIMEOUT}`,
      );
    }),
  );

  // Each walk of a Windows process tree spawns the Windows job host, which adds overhead on a loaded machine, and
  // a run makes many git calls, one after another.
  it.effect("walks the tree of each step on Windows, and of no git call that exited", () =>
    Effect.gen(function* () {
      const spawned: Array<string> = [];
      const fake = fakeGit(() => ({ exitCode: exited(0), stdout: "a.ts\n" }));
      const job: WindowsJob = {
        host: "job-host.exe",
        name: "Global\\CodeShip.Job.fake",
        child: { pid: 1, created: "134395200001234567" },
      };
      const spawner = runSpawner(
        markWindowsJobSpawner(
          ChildProcessSpawner.make((command) => {
            const name = ChildProcess.isStandardCommand(command) ? command.command : undefined;
            if (name !== undefined) spawned.push(name);
            return fake.spawn(command).pipe(
              Effect.tap((handle) =>
                Effect.sync(() => {
                  if (name !== job.host) attachWindowsJob(handle, job);
                }),
              ),
            );
          }),
        ),
        "win32",
      );
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepStrictEqual(listed, ["a.ts"]);
      assert.deepStrictEqual(spawned, ["git"]);
      yield* spawnVp(spawner, "win32", ["lint"], "/repo", {}, () => {});
      assert.deepStrictEqual(spawned, ["git", process.execPath, job.host]);
    }),
  );

  it("sets TMPDIR, TEMP, TMP and overwrites existing case variants", () => {
    assert.deepStrictEqual(
      tempDirEnv("/isolated/tmp", { PATH: "/bin", Temp: "C:\\Temp", tmp: "/old" }),
      {
        TMPDIR: "/isolated/tmp",
        TEMP: "/isolated/tmp",
        TMP: "/isolated/tmp",
        Temp: "/isolated/tmp",
        tmp: "/isolated/tmp",
      },
    );
  });

  it.effect(
    "silences expected teardown codes and warns on unexpected ones when releasing a scoped temp dir",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cases: ReadonlyArray<{
          readonly code: string;
          readonly platform: NodeJS.Platform;
          readonly expectWarning: boolean;
        }> = [
          { code: "EBUSY", platform: "linux", expectWarning: false },
          { code: "ENOTEMPTY", platform: "linux", expectWarning: false },
          { code: "EPERM", platform: "win32", expectWarning: false },
          { code: "EPERM", platform: "linux", expectWarning: true },
          { code: "EACCES", platform: "linux", expectWarning: true },
        ];
        for (const { code, platform, expectWarning } of cases) {
          let created = "";
          const warnings: Array<string> = [];
          const realRm = NodeFSP.rm;
          try {
            using rmSpy = vi.spyOn(NodeFSP, "rm").mockImplementation(async (target, options) => {
              if (target === created) {
                throw Object.assign(new Error(`simulated ${code}`), { code });
              }
              return realRm(target, options);
            });
            const value = yield* Effect.scoped(
              Effect.gen(function* () {
                created = yield* makeScopedTempDir(fs, "t3-ccs-", platform);
                return "ok";
              }),
            ).pipe(
              Effect.provideService(Console.Console, {
                ...globalThis.console,
                warn: (...args: ReadonlyArray<unknown>) => void warnings.push(args.join(" ")),
              } as Console.Console),
            );
            assert.strictEqual(value, "ok");
            assert.isTrue(rmSpy.mock.calls.some(([target]) => target === created));
            assert.strictEqual(
              warnings.some((line) => line.includes(`simulated ${code}`)),
              expectWarning,
            );
          } finally {
            if (created) NodeFS.rmSync(created, { recursive: true, force: true });
          }
        }
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([0, 1])(
    "isolates TMPDIR/TEMP/TMP for a step and removes leaked files after exit code %s",
    (exitCode) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let seenEnv: NonNullable<ChildProcess.StandardCommand["options"]["env"]> = {};
        let seenTmpDir = "";
        let existedDuringChild = false;
        const fakeSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (!ChildProcess.isStandardCommand(command)) {
              assert.fail("expected standard command");
            }
            seenEnv = command.options.env ?? {};
            const dir = seenEnv.TMPDIR;
            if (typeof dir !== "string") {
              assert.fail("expected TMPDIR string");
            }
            seenTmpDir = dir;
            existedDuringChild = NodeFS.existsSync(dir);
            NodeFS.mkdirSync(NodePath.join(dir, "leaked-subdir"), { recursive: true });
            NodeFS.writeFileSync(NodePath.join(dir, "leaked-subdir", "artifact.tmp"), "leaked");
            return yield* fakeGit(() => ({ exitCode: exited(exitCode), stdout: "done\n" })).spawn(
              command,
            );
          }),
        );
        const result = yield* spawnVpIsolated(
          fs,
          fakeSpawner,
          "linux",
          ["exec", "node", "--test"],
          "/repo",
          {},
          () => {},
        );
        assert.strictEqual(result.ok, exitCode === 0);
        assert.isTrue(existedDuringChild);
        assert.strictEqual(seenEnv.TMPDIR, seenEnv.TEMP);
        assert.strictEqual(seenEnv.TMPDIR, seenEnv.TMP);
        assert.include(NodePath.basename(seenTmpDir), "t3-ccs-");
        assert.isFalse(NodeFS.existsSync(seenTmpDir));
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "asks the tools for plain output, dropping an inherited FORCE_COLOR, when output is piped",
    () =>
      Effect.gen(function* () {
        const envs: Array<ChildProcess.CommandOptions["env"]> = [];
        const fake = fakeGit(() => ({ exitCode: exited(0) }));
        const spawner = ChildProcessSpawner.make((command) => {
          if (ChildProcess.isStandardCommand(command)) envs.push(command.options.env);
          return fake.spawn(command);
        });
        // A terminal's stdout takes isTTY from its prototype; a pipe has none.
        const own = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (own) Object.defineProperty(process.stdout, "isTTY", own);
            else Reflect.deleteProperty(process.stdout, "isTTY");
          }),
        );
        for (const isTTY of [true, false]) {
          Object.defineProperty(process.stdout, "isTTY", { value: isTTY, configurable: true });
          yield* spawnVp(spawner, "linux", ["lint"], "/repo", { STEP: "lint" }, () => {});
        }
        const withoutControlEnv = envs.map((env) =>
          Object.fromEntries(
            Object.entries(env ?? {}).filter(
              ([key]) =>
                ![
                  "CHECK_CHANGED_METRICS_FILE",
                  "CHECK_CHANGED_FAIL_FAST",
                  "T3_WINDOWS_CHECK_PART",
                ].includes(key.toUpperCase()),
            ),
          ),
        );
        assert.deepStrictEqual(withoutControlEnv, [
          { FORCE_COLOR: "1", STEP: "lint" },
          { NO_COLOR: "1", FORCE_COLOR: undefined, STEP: "lint" },
        ]);
      }),
  );

  // A git that exits while a process it started holds its output never reaches the end of that
  // output, so the call fails at its time limit. Its pipes then stop holding the event loop, or they
  // would keep check:changed from exiting until that process ends (the patch of
  // @effect/platform-node-shared).
  it.effect("lets the run exit while a process git started still holds its output", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-held-git-"));
    const fakeGitScript = writeHolderStarter(dir, "setInterval(() => {}, 1 << 30)");
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const gitExited = yield* Deferred.make<void>();
      const pipesBefore = openPipes();
      const listing = yield* gitLines(dir, ["ls-files"]).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            spawner
              .spawn(
                ChildProcess.make(process.execPath, [fakeGitScript], {
                  ...(ChildProcess.isStandardCommand(command) ? command.options : {}),
                  stdin: "ignore",
                }),
              )
              .pipe(
                Effect.tap((handle) =>
                  Effect.forkScoped(
                    handle.exitCode.pipe(Effect.andThen(Deferred.succeed(gitExited, undefined))),
                  ),
                ),
              ),
          ),
        ),
        Effect.flip,
        Effect.forkChild,
      );
      // The fake git has started the holder once it has exited.
      yield* Deferred.await(gitExited);
      yield* TestClock.adjust(GIT_TIMEOUT);
      assert.strictEqual(
        yield* Fiber.join(listing),
        `check:changed: git ls-files did not finish within ${GIT_TIMEOUT}`,
      );
      // Still open, since the holder keeps their other ends, but no longer holding the event loop.
      assert.strictEqual(openPipes(), pipesBefore);
    }).pipe(Effect.provide(NodeServices.layer), Effect.ensuring(Effect.sync(() => removeDir(dir))));
  });

  // A process a caller unrefs may outlive its scope, and its pipes then stop holding the event loop
  // as well, or they would keep this process from exiting until that one ends.
  it.effect("lets the run exit while a process it unrefs outlives its scope", () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-unrefed-"));
    const hold = NodePath.join(dir, "hold");
    NodeFS.writeFileSync(hold, "");
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const pipesBefore = openPipes();
      const pid = yield* Effect.scoped(
        spawner
          .spawn(
            ChildProcess.make(
              process.execPath,
              ["-e", whileHeld(hold, "setInterval(() => {}, 1 << 30)")],
              { stdin: "ignore" },
            ),
          )
          .pipe(
            Effect.tap((handle) => handle.unref),
            Effect.map((handle) => handle.pid),
          ),
      );
      // The scope closed while the process still runs, and left it running.
      assert.deepStrictEqual(probeProcess(pid), { state: "alive" });
      assert.strictEqual(openPipes(), pipesBefore);
    }).pipe(Effect.provide(NodeServices.layer), Effect.ensuring(Effect.sync(() => removeDir(dir))));
  });

  // An ACP terminal reads its process's output after the scope that owns the process has closed,
  // until the output ends, so the patch must not cut off what a process it started writes later.
  // The reader runs in a process of its own: in this one the test runner keeps the event loop
  // running, which would hide a pipe that lets the reader's process exit before the output ends.
  it("keeps a process's output for its reader after the process's scope closes", async () => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-late-output-"));
    const go = NodePath.join(dir, "go");
    // The holder writes once the reader's process creates go, and then ends, which ends the output.
    const starter = writeHolderStarter(
      dir,
      `const fs = require("node:fs"); const poll = setInterval(() => { if (fs.existsSync(${JSON.stringify(go)})) { clearInterval(poll); process.stdout.write("late"); } }, 20);`,
      "early ",
    );
    const reader = [
      'import * as NodeFS from "node:fs";',
      'import * as NodeServices from "@effect/platform-node/NodeServices";',
      'import * as Effect from "effect/Effect";',
      'import * as Exit from "effect/Exit";',
      'import * as Fiber from "effect/Fiber";',
      'import * as Scope from "effect/Scope";',
      'import * as Stream from "effect/Stream";',
      'import { ChildProcess, ChildProcessSpawner } from "effect/process";',
      "const output = await Effect.gen(function* () {",
      "  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;",
      "  const scope = yield* Scope.make();",
      `  const handle = yield* spawner.spawn(ChildProcess.make(process.execPath, [${JSON.stringify(starter)}])).pipe(Effect.provideService(Scope.Scope, scope));`,
      "  const reading = yield* handle.stdout.pipe(Stream.decodeText(), Stream.mkString, Effect.forkDetach);",
      "  yield* handle.exitCode;",
      "  yield* Scope.close(scope, Exit.void);",
      `  NodeFS.writeFileSync(${JSON.stringify(go)}, "");`,
      "  return yield* Fiber.join(reading);",
      "}).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);",
      "process.stdout.write(output);",
    ].join("\n");
    try {
      // From this folder, whose node_modules the reader's imports resolve in. A pipe that let the
      // reader's process exit first ends it with its await unsettled, exit code 13, which rejects.
      const { stdout } = await NodeUtil.promisify(NodeChildProcess.execFile)(
        process.execPath,
        ["--input-type=module", "-e", reader],
        { cwd: import.meta.dirname, windowsHide: true },
      );
      assert.strictEqual(stdout, "early late");
    } finally {
      removeDir(dir);
    }
  });

  // The git subcommand a fake git was asked for, and the revision it names last.
  const gitCall = (args: ReadonlyArray<string>) =>
    `${args.find((arg) => /^[a-z][a-z-]*$/.test(arg))} ${args.at(-1)}`;
  const ORIGIN = "refs/remotes/origin/main";
  const UPSTREAM = "refs/remotes/upstream/main";
  // comparisonBase resolves HEAD once, and compares every candidate with that commit.
  const HEAD_COMMIT = "decade";
  const withHead = (reply: (args: ReadonlyArray<string>) => GitReply) =>
    fakeGit((args) =>
      args.at(-1) === "HEAD^{commit}"
        ? { exitCode: exited(0), stdout: `${HEAD_COMMIT}\n` }
        : reply(args),
    );

  // A ref that does not exist (rev-parse exits 1) or shares no history with HEAD (merge-base exits
  // 1) rules a candidate out, and the comparison goes no further with it.
  it.effect.each([
    {
      call: "rev-parse",
      upstream: 0,
      outcome: "compares against upstream/main",
      calls: [`rev-parse ${ORIGIN}`, `rev-parse ${UPSTREAM}`, `merge-base ${UPSTREAM}`],
    },
    {
      call: "merge-base",
      upstream: 0,
      outcome: "compares against upstream/main",
      calls: [
        `rev-parse ${ORIGIN}`,
        `merge-base ${ORIGIN}`,
        `rev-parse ${UPSTREAM}`,
        `merge-base ${UPSTREAM}`,
      ],
    },
    {
      call: "merge-base",
      upstream: 1,
      outcome: "fails once no candidate is left",
      calls: [
        `rev-parse ${ORIGIN}`,
        `merge-base ${ORIGIN}`,
        `rev-parse ${UPSTREAM}`,
        `merge-base ${UPSTREAM}`,
      ],
    },
  ])("$call exit 1 rules origin/main out and $outcome", ({ call, upstream, calls }) =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const comparing = comparisonBase("/repo", Option.none()).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          withHead((args) => {
            if (args.includes("remote")) {
              return { exitCode: exited(0), stdout: "origin\nupstream\n" };
            }
            asked.push(gitCall(args));
            if (args.includes("rev-list")) return { exitCode: exited(0), stdout: "2\n" };
            // Only the call under test fails: for origin/main, and for upstream/main as `upstream` says.
            const code = !args.includes(call) ? 0 : args.at(-1) === ORIGIN ? 1 : upstream;
            return { exitCode: exited(code), stdout: code === 0 ? "c0ffee\n" : "" };
          }),
        ),
      );
      if (upstream === 0) {
        assert.deepStrictEqual(yield* comparing, {
          ref: "upstream/main",
          base: "c0ffee",
          ahead: 2,
        });
        assert.deepStrictEqual(asked, [...calls, `rev-list c0ffee..${HEAD_COMMIT}`]);
      } else {
        assert.strictEqual(
          yield* Effect.flip(comparing),
          "check:changed: no merge base with origin/main, upstream/main. Run git fetch or pass a ref.",
        );
        assert.deepStrictEqual(asked, calls);
      }
    }),
  );

  // A ref to a commit this clone lacks exists for rev-parse, but merge-base cannot read it, which
  // `git fetch` repairs; skipping it would compare against another main without a word.
  it.effect("fails with git's message when merge-base cannot read a ref that exists", () =>
    Effect.gen(function* () {
      const error = yield* comparisonBase("/repo", Option.none()).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          withHead((args) => {
            if (args.includes("remote")) {
              return { exitCode: exited(0), stdout: "origin\nupstream\n" };
            }
            if (args.includes("merge-base") && args.at(-1) === ORIGIN) {
              return {
                exitCode: exited(128),
                stderr: `fatal: Not a valid commit name ${ORIGIN}\n`,
              };
            }
            return { exitCode: exited(0), stdout: args.includes("rev-list") ? "1\n" : "c0ffee\n" };
          }),
        ),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        `check:changed: git merge-base ${HEAD_COMMIT} ${ORIGIN} exited with 128: fatal: Not a valid commit name ${ORIGIN}`,
      );
    }),
  );

  // With no ref, upstream/main merges fine, so a comparison that read the stuck call as a
  // missing ref would pass instead of failing.
  it.effect.each([
    // An explicit ref is compared as the commit it names.
    { against: "an explicit ref", ref: Option.some("origin/main"), rev: "c0ffee" },
    { against: "the closest remote main", ref: Option.none(), rev: "refs/remotes/origin/main" },
  ])("fails when merge-base against $against runs past its time limit", ({ ref, rev }) =>
    Effect.gen(function* () {
      const stuck = yield* Deferred.make<void>();
      const comparing = yield* comparisonBase("/repo", ref).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          withHead((args) => {
            if (args.includes("remote")) {
              return { exitCode: exited(0), stdout: "origin\nupstream\n" };
            }
            if (args.includes("merge-base") && args.at(-1) === rev) {
              return {
                exitCode: Deferred.succeed(stuck, undefined).pipe(Effect.andThen(Effect.never)),
              };
            }
            return { exitCode: exited(0), stdout: args.includes("rev-list") ? "1\n" : "c0ffee\n" };
          }),
        ),
        Effect.flip,
        Effect.forkChild,
      );
      // The clock moves only once the stuck call runs, so its time limit has started.
      yield* Deferred.await(stuck);
      yield* TestClock.adjust(GIT_TIMEOUT);
      assert.strictEqual(
        yield* Fiber.join(comparing),
        `check:changed: git merge-base ${HEAD_COMMIT} ${rev} did not finish within ${GIT_TIMEOUT}`,
      );
    }),
  );

  // On Windows the spawner ends the process through Node's handle, which a process cannot ignore.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "kills a git that ignores SIGTERM once its time limit has passed",
    () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-stuck-git-"));
      // The fake git writes to the FIFO once it ignores SIGTERM, so the clock moves only after that.
      const fifo = NodePath.join(dir, "started");
      NodeChildProcess.execFileSync("mkfifo", [fifo]);
      // It runs until the test removes dir, if the spawner never kills it.
      const gitScript = NodePath.join(dir, "git");
      NodeFS.writeFileSync(
        gitScript,
        `#!/bin/sh\ntrap '' TERM\nexec 3>'${fifo}'\necho >&3\nwhile [ -e '${gitScript}' ]; do sleep 1; done\n`,
        { mode: 0o755 },
      );
      // Read and write, so the open needs no writer and does not block, and the socket's destroy ends
      // the read whether or not the fake git ever opens the FIFO.
      const started = new NodeNet.Socket({
        fd: NodeFS.openSync(fifo, NodeFS.constants.O_RDWR | NodeFS.constants.O_NONBLOCK),
        readable: true,
        writable: false,
      });
      const ignoresTerm = new Promise<void>((resolve) => started.once("data", () => resolve()));
      let leader = 0;
      return Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const listing = yield* gitLines(dir, ["ls-files"]).pipe(
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            ChildProcessSpawner.make((command) =>
              spawner
                .spawn(
                  ChildProcess.setEnv(command, {
                    ...env,
                    PATH: `${dir}${NodePath.delimiter}${process.env.PATH}`,
                  }),
                )
                .pipe(Effect.tap((handle) => Effect.sync(() => (leader = handle.pid)))),
            ),
          ),
          Effect.flip,
          Effect.forkChild,
        );
        // A fake git that fails before it opens the FIFO, such as one a noexec temp folder keeps from
        // running, ends the listing instead.
        yield* Effect.raceFirst(
          Effect.promise(() => ignoresTerm),
          Fiber.join(listing).pipe(
            Effect.flatMap((error) =>
              Effect.die(`the fake git ended before it ignored SIGTERM: ${String(error)}`),
            ),
          ),
        );
        yield* TestClock.adjust(GIT_TIMEOUT);
        assert.strictEqual(
          yield* Fiber.join(listing),
          `check:changed: git ls-files did not finish within ${GIT_TIMEOUT}`,
        );
        assert.deepStrictEqual(probeProcess(leader), { state: "gone", code: "ESRCH" });
      }).pipe(
        Effect.provide(NodeServices.layer),
        Effect.ensuring(
          Effect.sync(() => {
            started.destroy();
            removeDir(dir);
          }),
        ),
      );
    },
  );

  // A provider's replay suite reaches its adapter through the adapter's testkit
  // and the fixture index, which is how 40b1b72673 broke one unseen. A service's
  // own tests reach it through the service.
  const reachSources: Record<string, string> = {
    "server/Adapter.ts": "export const run = 1;\n",
    "server/Adapter.testkit.ts": 'import { run } from "./Adapter.ts";\n',
    "server/testkit/fixtures/index.ts": [
      'import "../../Adapter.testkit.ts";',
      'export const transcript = new URL("./case/transcript.ndjson", import.meta.url);',
    ].join("\n"),
    "server/testkit/fixtures/case/transcript.ndjson": "{}\n",
    "server/testkit/Replay.integration.test.ts":
      'import { transcript } from "./fixtures/index.ts";\n',
    "server/Service.ts": 'import { run } from "./Adapter.ts";\n',
    "server/Service.test.ts": 'import { service } from "./Service.ts";\n',
    "core/src/failure.ts": "export const code = 1;\n",
    "core/src/index.ts":
      '// Public API.\nexport * from "./failure.ts";\nexport { type A } from "./a.ts";\n',
    "server/Failure.test.ts": 'import { code } from "@t3/core/failure";\n',
    "server/Barrel.test.ts": 'import { code } from "@t3/core";\n',
    "server/Token.ts": "export const token = 1;\n",
    "server/caf\u00e9.ts": 'import { token } from "./Token.ts";\n',
    "server/cafe\u0301.test.ts": "",
    "server/R\u00e9sum\u00e9.ts": "export const resume = 1;\n",
    "server/Reader.test.ts": 'import { resume } from "./Re\u0301sume\u0301.ts";\n',
    "server/FOO.js": "export const foo = 1;\n",
    "server/foo.ts": "export const foo = 2;\n",
    "server/Loader.test.ts": 'import { foo } from "./foo.js";\n',
    "server/caf\u00e9-\u0131.ts": "export const dotless = 1;\n",
    "server/caf\u00e9-i.ts": "export const dotted = 1;\n",
    "server/Menu.test.ts": 'import { dotted } from "./cafe\u0301-i.ts";\n',
    "server/Clock.ts": "export const clock = 1;\n",
    "server/Lib/timer.ts": 'import { clock } from "../Clock.ts";\n',
    "server/lib/timer.test.ts": "",
  };
  it.each([
    ["server/Adapter.ts", ["server/Service.test.ts", "server/testkit/Replay.integration.test.ts"]],
    [
      "server/testkit/fixtures/case/transcript.ndjson",
      ["server/testkit/Replay.integration.test.ts"],
    ],
    ["core/src/failure.ts", ["server/Failure.test.ts"]],
    ["core/src/index.ts", []],
    // Git and the disk can spell an importer and its sibling test in different Unicode forms.
    ["server/Token.ts", ["server/cafe\u0301.test.ts"]],
    // A disk that ignores Unicode form resolves an import Git spells in another.
    ["server/R\u00e9sum\u00e9.ts", ["server/Reader.test.ts"]],
    // A disk that ignores case opens FOO.js for ./foo.js before Vite tries foo.ts.
    ["server/FOO.js", ["server/Loader.test.ts"]],
    ["server/foo.ts", ["server/Loader.test.ts"]],
    // Every file the import's key holds, not the first.
    ["server/caf\u00e9-i.ts", ["server/Menu.test.ts"]],
    ["server/Clock.ts", ["server/lib/timer.test.ts"]],
  ])("selects the tests that reach %s", (changed, expected) => {
    assert.deepStrictEqual(
      testsReaching({
        changed: [changed],
        files: new Set(Object.keys(reachSources)),
        packages: [
          {
            name: "@t3/core",
            dir: "core",
            exports: { ".": "./src/index.ts", "./failure": { import: "./src/failure.ts" } },
          },
        ],
        read: (file) => reachSources[file] ?? "",
      }),
      expected,
    );
  });

  it("opens the built desktop app only for startup, settlement, and sidebar changes", () => {
    const packages = readWorkspace();
    const launches = (file: string) => decide([file], packages, false).outputs.desktop_launch;
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.ts",
      "apps/server/src/persistence/Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts",
      "apps/web/src/components/sidebar/SidebarThreadRow.tsx",
      "apps/desktop/src/backend/DesktopBackendManager.ts",
      "apps/desktop/src/electron/ElectronProtocol.ts",
      "packages/contracts/src/settings.ts",
      "scripts/fixtures/desktop-launch/statev2.sqlite",
    ]) {
      assert.isTrue(launches(file), file);
    }
    for (const file of [
      "apps/server/src/orchestration-v2/ThreadSettlementService.test.ts",
      "apps/web/src/components/chat/ChatView.tsx",
      "apps/desktop/src/updates/DesktopRemoteUpdates.ts",
      "packages/contracts/src/orchestration.ts",
    ]) {
      assert.isFalse(launches(file), file);
    }
    // A script-only change still builds the app it opens.
    assert.isTrue(decide(["scripts/smoke-desktop-app.ts"], packages, false).outputs.build);
  });

  it("skips runtime importer fan-out for provably erased edits while retaining source readers, type tests, and runtime changes", () => {
    const sources: Record<string, string> = {
      "server/Types.ts":
        "export interface Msg { demandId?: string | null }\nexport const tag = 1;\n",
      "server/Runtime.ts": "export const run = () => 1;\n",
      "server/Consumer.ts": 'import { tag } from "./Types.ts";\nexport const c = tag;\n',
      "server/Consumer.test.ts": 'import { c } from "./Consumer.ts";\n',
      "server/RuntimeConsumer.ts": 'import { run } from "./Runtime.ts";\nexport const r = run();\n',
      "server/RuntimeConsumer.test.ts": 'import { r } from "./RuntimeConsumer.ts";\n',
      "server/DirectImport.test.ts": 'import { tag } from "./Types.ts";\n',
      "server/testkit/typesHelper.ts":
        'import { tag } from "../Types.ts";\nexport const h = tag;\n',
      "server/ViaHelper.test.ts": 'import { h } from "./testkit/typesHelper.ts";\n',
      // Non-import relative path reference (reads source text directly).
      "server/SourceReader.test.ts":
        'const raw = readFileSync(new URL("./Types.ts", import.meta.url), "utf8");\n',
      // Source-reading helper via require.resolve.
      "server/testkit/sourceHelper.ts": 'export const path = require.resolve("../Types.ts");\n',
      "server/ViaSourceHelper.test.ts": 'import { path } from "./testkit/sourceHelper.ts";\n',
      // Production file reading source text directly -> keeps its sibling test.
      "server/Codegen.ts":
        'export const src = readFileSync(new URL("./Types.ts", import.meta.url), "utf8");\n',
      "server/Codegen.test.ts": 'import { src } from "./Codegen.ts";\n',
      // Explicit @test-input glob.
      "scripts/CheckTypes.test.ts": "// @test-input ../server/*.ts\nexport const ok = true;\n",
      // Repo-relative quoted path reference.
      "scripts/QuotedPath.test.ts":
        'const src = readFileSync(join(root, "server/Types.ts"), "utf8");\n',
      // Type-assertion tests (*.test-d.ts and expectTypeOf / assertType).
      "server/TypesContract.test-d.ts": 'import type { Msg } from "./Types.ts";\n',
      "server/AssertTypes.test.ts":
        'import type { Msg } from "./Types.ts";\nexpectTypeOf<Msg>().toBeObject();\n',
      "server/ViaHelperTypes.test.ts":
        'import { h } from "./testkit/typesHelper.ts";\nassertType<number>(h);\n',
    };
    const files = new Set(Object.keys(sources));
    const read = (file: string) => sources[file] ?? "";

    assert.deepStrictEqual(
      testsReaching({
        changed: ["server/Types.ts"],
        files,
        packages: [],
        read,
        erased: new Set(["server/Types.ts"]),
      }),
      [
        "scripts/CheckTypes.test.ts",
        "scripts/QuotedPath.test.ts",
        "server/AssertTypes.test.ts",
        "server/Codegen.test.ts",
        "server/SourceReader.test.ts",
        "server/TypesContract.test-d.ts",
        "server/ViaHelperTypes.test.ts",
        "server/ViaSourceHelper.test.ts",
      ],
    );

    // Runtime-changing sibling file in the same change still gets full runtime importer fan-out.
    assert.deepStrictEqual(
      testsReaching({
        changed: ["server/Types.ts", "server/Runtime.ts"],
        files,
        packages: [],
        read,
        erased: new Set(["server/Types.ts"]),
      }),
      [
        "scripts/CheckTypes.test.ts",
        "scripts/QuotedPath.test.ts",
        "server/AssertTypes.test.ts",
        "server/Codegen.test.ts",
        "server/RuntimeConsumer.test.ts",
        "server/SourceReader.test.ts",
        "server/TypesContract.test-d.ts",
        "server/ViaHelperTypes.test.ts",
        "server/ViaSourceHelper.test.ts",
      ],
    );

    // Without erased proof, full runtime importer fan-out applies.
    assert.includeMembers(
      testsReaching({
        changed: ["server/Types.ts"],
        files,
        packages: [],
        read,
      }),
      ["server/Consumer.test.ts", "server/DirectImport.test.ts", "server/ViaHelper.test.ts"],
    );
  });

  it("formats a concise diagnostic line for provably erased type-only edits", () => {
    assert.isUndefined(formatErasedTypeOnlyMessage([]));
    assert.strictEqual(
      formatErasedTypeOnlyMessage(["b.ts", "a.ts"]),
      "check:changed: skipping runtime importer fan-out for 2 provably erased type-only edits (typecheck, colocated, and source-reading tests kept): a.ts, b.ts",
    );
    assert.strictEqual(
      formatErasedTypeOnlyMessage(["only.ts"]),
      "check:changed: skipping runtime importer fan-out for 1 provably erased type-only edit (typecheck, colocated, and source-reading tests kept): only.ts",
    );
  });

  describe("dependencyChangeFiles", () => {
    const workspace = (patch: string) => `patchedDependencies:\n  dep-a@1.0.0: patches/${patch}\n`;
    const lock = (version: string) =>
      [
        "snapshots:",
        "",
        `  dep-a@${version}:`,
        "    dependencies:",
        "      leaf: 1.0.0",
        "",
        "  dep-b@1.0.0:",
        "    dependencies:",
        "      dep-a: " + version,
        "",
      ].join("\n");
    const sources: Record<string, string> = {
      "app/use.ts": 'import { b } from "dep-b/sub";\n',
      "app/use.test.ts": 'import { x } from "./use.ts";\n',
      "app/other.ts": 'import { y } from "unrelated";\n',
      ".REPOS/vendor/use.ts": 'import { b } from "dep-b/sub";\n',
    };
    const run = (
      changed: Array<string>,
      before: Record<string, string>,
      after: Record<string, string>,
    ) =>
      dependencyChangeFiles({
        changed,
        before: (file) => before[file] ?? "",
        after: (file) => after[file] ?? "",
        files: new Set(Object.keys(sources)),
        read: (file) => sources[file] ?? "",
      });

    it("selects files that import a patched package's dependents when only the patch changes", () => {
      const same = {
        "pnpm-workspace.yaml": workspace("dep-a@1.0.0.patch"),
        "pnpm-lock.yaml": lock("1.0.0"),
      };
      assert.deepStrictEqual(run(["patches/dep-a@1.0.0.patch"], same, same), ["app/use.ts"]);
    });

    it("selects them when a lockfile version changes, and nothing for an unrelated lockfile change", () => {
      const before = { "pnpm-lock.yaml": lock("1.0.0") };
      assert.deepStrictEqual(run(["pnpm-lock.yaml"], before, { "pnpm-lock.yaml": lock("1.0.1") }), [
        "app/use.ts",
      ]);
      assert.deepStrictEqual(run(["pnpm-lock.yaml"], before, before), []);
    });
  });

  it("directTests selects edited tests, adjacent tests, non-module relative path readers, and @test-input guards without module-import fan-out", () => {
    const sources: Record<string, string> = {
      "AGENTS.md": "# guide\n",
      "apps/server/src/auth/SessionStore.ts": "export const store = 1;\n",
      "apps/server/src/auth/SessionStore.test.ts": 'import { store } from "./SessionStore.ts";\n',
      "apps/server/src/auth/OtherEdited.test.ts": "export const edited = 1;\n",
      "apps/server/src/environment/ServerEnvironment.ts": "export const env = 1;\n",
      "apps/server/src/environment/ServerEnvironment.test.ts":
        'import { env } from "./ServerEnvironment.ts";\n',
      "apps/server/src/provider/agentContextBudget.json": '{"agentsMdBytes": 1}\n',
      "apps/server/src/provider/AgentContextBudget.test.ts": [
        'import { ServerEnvironment } from "../environment/ServerEnvironment.ts";',
        'import budget from "./agentContextBudget.json" with { type: "json" };',
        'const p = new URL("../../../../AGENTS.md", import.meta.url);',
      ].join("\n"),
      "apps/server/src/mcp/McpHttpServer.test.ts":
        'import { ServerEnvironment } from "../environment/ServerEnvironment.ts";\n',
      "apps/server/src/docs/GlobGuard.test.ts":
        "// @test-input ../../../../docs/*.md\nexport const guard = 1;\n",
      "docs/guide.md": "# guide\n",
    };
    const files = new Set(Object.keys(sources));
    const read = (file: string) => sources[file] ?? "";

    assert.deepStrictEqual(
      directTests({
        changed: [
          "AGENTS.md",
          "apps/server/src/auth/SessionStore.ts",
          "apps/server/src/auth/OtherEdited.test.ts",
          "apps/server/src/environment/ServerEnvironment.ts",
          "docs/guide.md",
        ],
        files,
        packages: [],
        read,
      }),
      [
        "apps/server/src/auth/OtherEdited.test.ts",
        "apps/server/src/auth/SessionStore.test.ts",
        "apps/server/src/docs/GlobGuard.test.ts",
        "apps/server/src/environment/ServerEnvironment.test.ts",
        "apps/server/src/provider/AgentContextBudget.test.ts",
      ],
    );

    // Editing a non-code JSON fixture imported relatively prioritizes its test, while editing only
    // ServerEnvironment.ts does not mark unrelated module importers (including AgentContextBudget).
    assert.deepStrictEqual(
      directTests({
        changed: ["apps/server/src/provider/agentContextBudget.json"],
        files,
        packages: [],
        read,
      }),
      ["apps/server/src/provider/AgentContextBudget.test.ts"],
    );
    assert.deepStrictEqual(
      directTests({
        changed: ["apps/server/src/environment/ServerEnvironment.ts"],
        files,
        packages: [],
        read,
      }),
      ["apps/server/src/environment/ServerEnvironment.test.ts"],
    );
  });

  it.each([
    "infra/task-cache/scripts/install.ts",
    "infra/tool/scripts/added.mts",
    ".github/scripts/added.cjs",
    "tools/added.ts",
    "removed.ts",
    "package.json",
    "apps/server/package.json",
    "apps/mobile/package.json",
    "infra/task-cache/package.json",
    "packages/source-control-github/package.json",
  ])("selects the repository command guard when %s changes", (changed) => {
    const test = "scripts/command-arguments.test.ts";
    const sources = new Map([
      [test, NodeFS.readFileSync(new URL("./command-arguments.test.ts", import.meta.url), "utf8")],
      ...(changed === "removed.ts" ? [] : [[changed, "export const command = 1;"] as const]),
    ]);
    assert.deepStrictEqual(
      testsReaching({
        changed: [changed],
        files: new Set(sources.keys()),
        packages: [],
        read: (file) => sources.get(file) ?? "",
      }),
      [test],
    );
  });

  it.each([
    "apps/mobile/src/fixtures/package.json",
    ".repos/vendor/package.json",
    ".REPOS/vendor/package.json",
  ])("does not select the repository command guard for %s", (changed) => {
    const guard = "scripts/command-arguments.test.ts";
    assert.deepStrictEqual(
      testsReaching({
        changed: [changed],
        files: new Set([changed, guard]),
        packages: [],
        read: () => "",
      }),
      [],
    );
  });

  // Read from the test configs and from what those files import, so a setup file a config gains, or a module a
  // setup file comes to import, that RUNS_EVERYTHING lacks fails here.
  const repoRoot = NodePath.join(import.meta.dirname, "..");
  const setupFilesIn = (config: string) =>
    Array.from(
      config.matchAll(/shared\/src\/testing\/([^"'`\s/]+\.ts)/g),
      ([, name]) => `packages/shared/src/testing/${name}`,
    );
  const relativeImportsOf = (file: string) =>
    Array.from(
      NodeFS.readFileSync(NodePath.join(repoRoot, file), "utf8").matchAll(
        /(?:from|import)\s+["'](\.{1,2}\/[^"']+\.ts)["']/g,
      ),
      ([, specifier]) => NodePath.posix.join(NodePath.posix.dirname(file), specifier!),
    );
  const sharedSetupFiles = new Set(
    [".", ...readWorkspace().map((pkg) => pkg.dir)].flatMap((dir) => {
      const config = NodePath.join(repoRoot, dir, "vite.config.ts");
      return NodeFS.existsSync(config) ? setupFilesIn(NodeFS.readFileSync(config, "utf8")) : [];
    }),
  );
  for (const file of sharedSetupFiles) {
    for (const imported of relativeImportsOf(file)) sharedSetupFiles.add(imported);
  }

  it("reads whole setup file names from a test config", () => {
    assert.deepStrictEqual(
      setupFilesIn(
        'setupFiles: ["../../packages/shared/src/testing/language-setup.ts", "../shared/src/testing/language.setup.ts"]',
      ),
      [
        "packages/shared/src/testing/language-setup.ts",
        "packages/shared/src/testing/language.setup.ts",
      ],
    );
  });

  it("finds the shared test setup files and the modules they import", () => {
    assert.includeMembers(
      [...sharedSetupFiles],
      [
        "packages/shared/src/testing/locale.ts",
        "packages/shared/src/i18n.ts",
        "packages/shared/src/testing/longTempDir.ts",
        "packages/shared/src/HostProcess.ts",
        "packages/shared/src/testing/providerEnv.ts",
        "packages/shared/src/testing/gitEnv.ts",
      ],
    );
  });

  it.each([...sharedSetupFiles].sort())(
    "tests every package when the shared test setup file %s changes",
    (file) => {
      assert.deepInclude(decide([file], readWorkspace(), false).outputs, {
        test: true,
        test_packages: "",
        test_web: true,
        test_server: true,
      });
    },
  );
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files. Git for Windows maps /dev/null to its
// null device but cannot open NodeOS.devNull (\\.\nul).
const fixtureConfig = {
  "core.excludesFile": "/dev/null",
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
// The run under test reads none of the settings of the check:changed run or landing turn running
// these tests, such as a landing's test step limit, so its steps run the same for whoever runs
// them. Windows reads environment names in any case, so they are left out whatever their case.
const CALLER_SETTINGS = /^(?:CHECK_CHANGED_|T3_LANDING_TURN)/iu;
const withoutCallerSettings = (from: Readonly<Record<string, string>>) =>
  Object.fromEntries(Object.entries(from).filter(([name]) => !CALLER_SETTINGS.test(name)));

const env: Record<string, string> = {
  ...withoutCallerSettings(
    Object.fromEntries(
      Object.entries(process.env).filter(
        (entry): entry is [string, string] =>
          entry[1] !== undefined && !entry[0].startsWith("GIT_"),
      ),
    ),
  ),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

// Code for node -e that runs `code` until the file `hold` is gone, or this test process is (a run cut
// short never removes it), then exits whatever `code` still waits for. A test ends it by removing
// its folder, never by signalling an id the system may have given an unrelated process since.
const whileHeld = (hold: string, code: string) => {
  // A worker thread shares its pid with the runner, which outlives a worker cut short.
  assert.isTrue(NodeWorkerThreads.isMainThread, "a holder needs its test in a process of its own");
  return `{ const tester = ${process.pid}; const testing = () => { try { process.kill(tester, 0); return true; } catch (error) { return error.code === "EPERM"; } }; setInterval(() => { if (!require("node:fs").existsSync(${JSON.stringify(hold)}) || !testing()) process.exit(); }, 50).unref(); } ${code}`;
};

// The stdio pipes that keep this process's event loop running. A stdin pipe, which Node destroys
// once its process exits, counts until it has closed on a later turn of the loop, so a test that
// counts them starts its processes without one.
const openPipes = () =>
  process.getActiveResourcesInfo().filter((kind) => kind === "PipeWrap").length;

// Writes dir/starter.mjs: it starts `holder`, code for node -e, as a process that inherits its
// stdio and outlives it, writes `output` and exits. The holder runs until dir is removed.
const writeHolderStarter = (dir: string, holder: string, output = "") => {
  const hold = NodePath.join(dir, "hold");
  NodeFS.writeFileSync(hold, "");
  const starter = NodePath.join(dir, "starter.mjs");
  NodeFS.writeFileSync(
    starter,
    [
      'import { spawn } from "node:child_process";',
      'import { tmpdir } from "node:os";',
      // Outside dir, which Windows cannot delete while a running process works in it.
      `const holder = spawn(process.execPath, ["-e", ${JSON.stringify(whileHeld(hold, holder))}], { cwd: tmpdir(), stdio: "inherit", detached: true, windowsHide: true });`,
      "holder.unref();",
      `process.stdout.write(${JSON.stringify(output)});`,
    ].join("\n"),
  );
  return starter;
};

const removeDir = (dir: string) => NodeFS.rmSync(dir, { recursive: true, force: true });

const writeUnder = (root: string, file: string, content = "input") => {
  const path = NodePath.join(root, file);
  NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
  NodeFS.writeFileSync(path, content);
};

// Remove a file, symlink, Windows junction, or directory tree without traversing symlinks/junctions
// into a shared package store, and without throwing EISDIR on Windows directory junctions.
const removePathWithoutFollowingLinks = (
  targetPath: string,
  fsOps: Pick<typeof NodeFS, "lstatSync" | "readdirSync" | "rmdirSync" | "unlinkSync"> = NodeFS,
): void => {
  let stat: NodeFS.Stats;
  try {
    stat = fsOps.lstatSync(targetPath);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return;
    throw cause;
  }
  if (stat.isSymbolicLink()) {
    try {
      fsOps.unlinkSync(targetPath);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException).code;
      if (code === "EPERM" || code === "EISDIR") {
        fsOps.rmdirSync(targetPath);
        return;
      }
      throw cause;
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const entry of fsOps.readdirSync(targetPath)) {
      removePathWithoutFollowingLinks(NodePath.join(targetPath, entry), fsOps);
    }
    fsOps.rmdirSync(targetPath);
    return;
  }
  fsOps.unlinkSync(targetPath);
};

// On Windows cpSync copies a junction inside a folder as the folder it points to, verbatimSymlinks or not.
const copyKeepingLinks = (
  from: string,
  to: string,
  hardlinkFiles = false,
  skip?: (srcPath: string) => boolean,
): void => {
  if (skip?.(from)) return;
  NodeFS.mkdirSync(NodePath.dirname(to), { recursive: true });
  const stat = NodeFS.lstatSync(from);
  if (stat.isSymbolicLink()) {
    NodeFS.symlinkSync(NodeFS.readlinkSync(from), to, "junction");
  } else if (stat.isDirectory()) {
    NodeFS.mkdirSync(to, { recursive: true });
    for (const entry of NodeFS.readdirSync(from)) {
      copyKeepingLinks(NodePath.join(from, entry), NodePath.join(to, entry), hardlinkFiles, skip);
    }
  } else if (hardlinkFiles) {
    try {
      NodeFS.linkSync(from, to);
    } catch {
      NodeFS.copyFileSync(from, to, NodeFS.constants.COPYFILE_FICLONE);
    }
  } else {
    NodeFS.copyFileSync(from, to, NodeFS.constants.COPYFILE_FICLONE);
  }
};

// History A -> B -> C, with HEAD at C. Each remote's main points at A or B.
function fixture(remotes: Record<string, "A" | "B">) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-changed-")),
  );
  const commits: Record<string, string> = {};
  const write = (file: string, content: string) => writeUnder(root, file, content);
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", env }).trim();
  try {
    git("init");
    for (const name of ["A", "B", "C"]) {
      write(`${name}.txt`, name);
      git("add", ".");
      git("commit", "-m", name);
      commits[name] = git("rev-parse", "HEAD");
    }
    for (const [remote, commit] of Object.entries(remotes)) {
      git("remote", "add", remote, NodePath.join(root, "missing"));
      git("update-ref", `refs/remotes/${remote}/main`, commits[commit]!);
    }
  } catch (error) {
    NodeFS.rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    commits,
    root,
    git,
    write,
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

const inFixture = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* effect.pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => spawner.spawn(ChildProcess.setEnv(command, env))),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));
const comparing = (root: string, ref: Option.Option<string>) =>
  inFixture(comparisonBase(root, ref));
const compare = (root: string, ref: Option.Option<string>) =>
  comparing(root, ref).pipe(Effect.runPromise);

it("fingerprints ignored inputs without entering dependency trees or directory links", async () => {
  using project = fixture({});
  const write = (file: string, content?: string) => writeUnder(project.root, file, content);
  write(".gitignore", "ignored/\n.generated/\n.astro/\n*.d.ts\n.env*\nnode_modules/\n");
  const expected = [
    ".env",
    ".env.local",
    "root.d.ts",
    "target/leaked.d.ts",
    ".generated/code.ts",
    "ignored/deep/.generated/code.js",
    "ignored/deep/types.d.ts",
    "ignored/deep/.env.test",
    "ignored/space & дослід.d.ts",
    // Nested repositories, with a .git folder and with a .git file, are listed by their folder.
    ".generated/nested/",
    "ignored/deep/.generated/linked-repo/",
  ].sort();
  const gitInit = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", ["init", "-q", "-b", "main", ...args], {
      cwd: project.root,
      env,
    });
  gitInit(".generated/nested");
  // Git does not create the parent of a separate Git directory.
  const modules = NodePath.join(project.root, ".git", "modules");
  NodeFS.mkdirSync(modules);
  gitInit(
    `--separate-git-dir=${NodePath.join(modules, "linked-repo")}`,
    "ignored/deep/.generated/linked-repo",
  );
  for (const file of [
    ...expected.filter((file) => !file.endsWith("/")),
    ".astro/types.ts",
    ".astro/types.d.ts",
    "ignored/deep/.astro/data.json",
    "ignored/deep/.astro/content.d.ts",
    ".generated/nested/code.ts",
    "ignored/deep/.generated/linked-repo/code.ts",
    "ignored/plain.ts",
    "unignored.ts",
    "node_modules/pkg/index.d.ts",
    "ignored/node_modules/pkg/.env",
    "target/leaked.d.ts",
    ".generated/node_modules/pkg/data.ts",
  ])
    write(file);
  NodeFS.symlinkSync(
    NodePath.join(project.root, "target"),
    NodePath.join(project.root, "ignored", "linked"),
    "junction",
  );
  NodeFS.symlinkSync(
    NodePath.join(project.root, "target"),
    NodePath.join(project.root, "node_modules", "linked"),
    "junction",
  );
  const actual = await Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* ignoredInputs(project.root).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          assert.isTrue(ChildProcess.isStandardCommand(command));
          if (ChildProcess.isStandardCommand(command) && command.args.includes("ls-files")) {
            assert.include(command.args, "--directory");
            assert.notInclude(command.args, "--");
          }
          return spawner.spawn(ChildProcess.setEnv(command, env));
        }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);
  assert.deepStrictEqual(actual, expected);
});

// The inputs `ignoredInputs` finds in `root` when Git's listing is `entries`. Git answers its other
// calls.
const ignoredInputsListed = (root: string, entries: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return yield* ignoredInputs(root).pipe(
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) =>
          spawner.spawn(
            ChildProcess.isStandardCommand(command) && command.args.includes("ls-files")
              ? ChildProcess.make(process.execPath, [
                  "-e",
                  `process.stdout.write(${JSON.stringify(entries.map((entry) => `${entry}\0`).join(""))})`,
                ])
              : ChildProcess.setEnv(command, env),
          ),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise);

it("keys the test cache on ignored env files and generated sources, never a declaration", () => {
  const listed = [
    "apps/docs/.astro/content.json",
    "apps/web/.env.local",
    "packages/client/.generated/routes.d.ts",
    "packages/client/.generated/routes.ts",
    "packages/client/types.d.ts",
  ];
  assert.deepStrictEqual(listed.filter(isTestInput), [
    "apps/web/.env.local",
    "packages/client/.generated/routes.ts",
  ]);
});

it("leaves out an ignored input removed after Git listed it", async () => {
  using project = fixture({});
  // Git's listing names a folder that is gone by the time it is read.
  assert.deepStrictEqual(
    await ignoredInputsListed(project.root, ["removed/.generated/", "removed.d.ts"]),
    [],
  );
});

it("reads each ignored folder once when Git lists it beside folders inside it", async () => {
  using project = fixture({});
  const inputs = ["outer/a.d.ts", "outer/inner/b.d.ts", "outer/inner/deeper/c.d.ts"];
  for (const file of inputs) writeUnder(project.root, file);
  const reads = vi.mocked(NodeFSP.readdir);
  reads.mockClear();
  const actual = await ignoredInputsListed(project.root, [
    "outer/",
    "outer/inner/",
    "outer/inner/deeper/",
    ...inputs,
  ]);
  assert.deepStrictEqual(actual, inputs);
  assert.deepStrictEqual(
    reads.mock.calls.map(([folder]) =>
      NodePath.relative(project.root, String(folder)).replaceAll("\\", "/"),
    ),
    ["outer", "outer/inner", "outer/inner/deeper"],
  );
});

// Git for Windows lists the folders inside one a junction leads to, as `linked/dist/`; Git elsewhere
// lists the link itself. Either way the link's target is no input of this checkout.
it("leaves out what Git lists under a link", async () => {
  using project = fixture({});
  writeUnder(project.root, "target/dist/x.d.ts");
  NodeFS.symlinkSync(
    NodePath.join(project.root, "target"),
    NodePath.join(project.root, "linked"),
    "junction",
  );
  assert.deepStrictEqual(
    await ignoredInputsListed(project.root, ["linked/", "linked/dist/", "linked/dist/x.d.ts"]),
    [],
  );
});

// Git takes a folder for a nested repository only when its .git is a git directory or a file naming
// one, a linked worktree's with the commondir that holds its objects and refs. A .git that is
// neither, such as a tool's marker file, leaves what is beside it listed; a .git entry never is.
it("walks past a .git that is no repository and stops at one that is", async () => {
  using project = fixture({});
  const write = (file: string, content?: string) => writeUnder(project.root, file, content);
  const store = NodePath.join(project.root, "store");
  write("store/HEAD", "ref: refs/heads/main\n");
  NodeFS.mkdirSync(NodePath.join(store, "objects"));
  NodeFS.mkdirSync(NodePath.join(store, "refs"));
  write("store/worktrees/wt/HEAD", `${"1".repeat(40)}\n`);
  write("store/worktrees/wt/commondir", "../..\n");
  write("ignored/marked/.git", "not a repository\n");
  write("ignored/dangling/.git", "gitdir: ../nowhere\n");
  write("ignored/hollow/.git/inside.d.ts");
  write("ignored/.generated/linked/.git", "gitdir: ../../../store\r\n");
  write("ignored/.generated/worktree/.git", `gitdir: ${NodePath.join(store, "worktrees", "wt")}\n`);
  for (const file of [
    "ignored/marked/legit.d.ts",
    "ignored/dangling/a.d.ts",
    "ignored/hollow/b.d.ts",
    "ignored/.generated/linked/code.ts",
    "ignored/.generated/worktree/code.ts",
  ])
    write(file);
  assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
    "ignored/.generated/linked/",
    "ignored/.generated/worktree/",
    "ignored/dangling/a.d.ts",
    "ignored/hollow/b.d.ts",
    "ignored/marked/legit.d.ts",
  ]);
});

// Git passes over an entry named .git in another case when core.ignorecase is set, and takes a .GIT
// for a nested repository's .git where the file system folds case. Node resolves node_modules there
// in any case, whatever the setting says, so a NODE_MODULES folder holds dependencies.
it.each([true, false])(
  "matches .git and node_modules in any case with core.ignorecase %s",
  async (fold) => {
    using project = fixture({});
    NodeChildProcess.execFileSync("git", ["config", "core.ignorecase", String(fold)], {
      cwd: project.root,
      env,
    });
    const write = (file: string, content?: string) => writeUnder(project.root, file, content);
    write("ignored/.generated/upper/.GIT/HEAD", "ref: refs/heads/main\n");
    NodeFS.mkdirSync(NodePath.join(project.root, "ignored/.generated/upper/.GIT/objects"));
    NodeFS.mkdirSync(NodePath.join(project.root, "ignored/.generated/upper/.GIT/refs"));
    for (const file of [
      "ignored/.generated/upper/code.ts",
      "ignored/NODE_MODULES/pkg/x.d.ts",
      "ignored/other/.GIT/inside.d.ts",
      "ignored/other/b.d.ts",
    ])
      write(file);
    const foldsCase = NodeFS.existsSync(
      NodePath.join(project.root, "ignored/.generated/upper/.git"),
    );
    const unlessFolding = (file: string) => (fold ? [] : [file]);
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      ...(foldsCase
        ? ["ignored/.generated/upper/"]
        : [
            ...unlessFolding("ignored/.generated/upper/.GIT/HEAD"),
            "ignored/.generated/upper/code.ts",
          ]),
      ...(foldsCase ? [] : ["ignored/NODE_MODULES/pkg/x.d.ts"]),
      ...unlessFolding("ignored/other/.GIT/inside.d.ts"),
      "ignored/other/b.d.ts",
    ]);
  },
);

// Node reads dependencies from the folder a lowercase node_modules link leads to, so where the file
// system keeps case a NODE_MODULES folder that link reaches holds them too. Where it folds case, the
// two names are one folder, which holds them as well.
it("passes over the folder a node_modules link leads to, whatever its case", async () => {
  using project = fixture({});
  writeUnder(project.root, "ignored/NODE_MODULES/pkg/x.d.ts");
  const link = NodePath.join(project.root, "ignored/node_modules");
  const target = NodePath.join(project.root, "ignored/NODE_MODULES");
  if (!NodeFS.existsSync(link)) NodeFS.symlinkSync(target, link, "junction");
  assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), []);
});

// A HEAD that is a FIFO would hold a read until something writes to it. Git lists the ignored folder
// that holds it without looking inside, so check:changed must not wait on it either.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "walks past a .git whose HEAD is a FIFO",
  async () => {
    using project = fixture({});
    const dotGit = NodePath.join(project.root, "ignored/.generated/piped/.git");
    for (const folder of ["objects", "refs"])
      NodeFS.mkdirSync(NodePath.join(dotGit, folder), { recursive: true });
    NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dotGit, "HEAD")]);
    writeUnder(project.root, "ignored/.generated/piped/code.ts");
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      "ignored/.generated/piped/code.ts",
    ]);
  },
);

// A .git link that leads back to itself is no repository Git can read, so Git lists what is beside it.
// Windows skips it: making a link there needs a privilege.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "walks past a .git that is a link to itself",
  async () => {
    using project = fixture({});
    const looped = NodePath.join(project.root, "ignored/.generated/looped");
    NodeFS.mkdirSync(looped, { recursive: true });
    NodeFS.symlinkSync(".git", NodePath.join(looped, ".git"));
    writeUnder(project.root, "ignored/.generated/looped/code.ts");
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      "ignored/.generated/looped/code.ts",
    ]);
  },
);

// Git takes a HEAD that links under refs/ without following it, so a repository whose branch has no
// commit yet is one, and takes a HEAD that links anywhere else for none, whatever the link reaches.
// Windows skips it: making a link there needs a privilege.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "reads a HEAD that is a link as Git does",
  async () => {
    using project = fixture({});
    writeUnder(project.root, "ignored/head.txt", "ref: refs/heads/main\n");
    for (const [name, target] of [
      ["unborn", "refs/heads/main"],
      ["elsewhere", "../../../head.txt"],
    ] as const) {
      const dotGit = NodePath.join(project.root, "ignored/.generated", name, ".git");
      for (const folder of ["objects", "refs"])
        NodeFS.mkdirSync(NodePath.join(dotGit, folder), { recursive: true });
      NodeFS.symlinkSync(target, NodePath.join(dotGit, "HEAD"));
      writeUnder(project.root, `ignored/.generated/${name}/code.ts`);
    }
    assert.deepStrictEqual(await ignoredInputsListed(project.root, ["ignored/"]), [
      "ignored/.generated/elsewhere/code.ts",
      "ignored/.generated/unborn/",
    ]);
  },
);

it.each(["upstream", "team/upstream"])(
  "compares against %s/main when the fork's origin/main lags it",
  async (remote) => {
    using project = fixture({ origin: "A", [remote]: "B" });
    const result = await compare(project.root, Option.none());
    assert.strictEqual(result.base, project.commits.B);
    assert.strictEqual(result.ref, remote + "/main");
  },
);

it("skips a remote without a main and fails on a main whose commit this clone lacks", async () => {
  using project = fixture({ origin: "A" });
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, env });
  git("remote", "add", "fresh", NodePath.join(project.root, "missing"));
  assert.strictEqual((await compare(project.root, Option.none())).ref, "origin/main");
  git("remote", "add", "upstream", NodePath.join(project.root, "missing"));
  // A loose ref names a commit no object holds, as after a fetch cut short.
  writeUnder(project.root, ".git/refs/remotes/upstream/main", `${"1".repeat(40)}\n`);
  const error = await comparing(project.root, Option.none()).pipe(Effect.flip, Effect.runPromise);
  assert.isTrue(
    String(error).startsWith(
      `check:changed: git merge-base ${project.commits.C} refs/remotes/upstream/main exited with 128: fatal: `,
    ),
    String(error),
  );
});

it("compares against an explicit ref instead of the closest remote main", async () => {
  using project = fixture({ origin: "A", upstream: "B" });
  const result = await compare(project.root, Option.some("origin/main"));
  assert.strictEqual(result.base, project.commits.A);
  assert.strictEqual(result.ref, "origin/main");
});

it("lists the ignored inputs that main's pathspecs list, without entering node_modules", async () => {
  using project = fixture({});
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: project.root, encoding: "utf8", env });
  const write = (file: string, content = "") => {
    NodeFS.mkdirSync(NodePath.dirname(NodePath.join(project.root, file)), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(project.root, file), content);
  };
  write(".gitignore", "node_modules/\ndist/\n.generated/\n.env*\n*.gen.d.ts\nreplaced/\nskipped/");
  for (const file of ["replaced", "skipped"]) write(file);
  git("add", ".");
  git("commit", "-m", "files that directories replace");
  git("update-index", "--skip-worktree", "skipped");
  for (const file of ["replaced", "skipped"]) NodeFS.rmSync(NodePath.join(project.root, file));
  for (const file of [
    ".env.local",
    "src/types.gen.d.ts",
    "src/.generated/routes.ts",
    "dist/index.d.ts",
    "dist/node_modules/pkg/index.d.ts",
    "node_modules/pkg/index.d.ts",
    // A package folder left behind by a branch switch.
    "old/dist/a.d.ts",
    "old/node_modules/pkg/index.d.ts",
    "replaced/sub/a.d.ts",
    "skipped/a.d.ts",
  ])
    write(file);
  const command =
    "ls-files -o -i --exclude-standard -- :(glob)**/.generated/** :(glob)**/.astro/** :(glob)**/*.d.ts :(glob)**/.env* :(exclude,glob)**/node_modules/**";
  const old = git(...command.split(" "))
    .split("\n")
    .filter(Boolean)
    .sort();
  assert.includeMembers(old, ["old/dist/a.d.ts", "replaced/sub/a.d.ts", "skipped/a.d.ts"]);
  assert.deepStrictEqual(await inFixture(ignoredInputs(project.root)).pipe(Effect.runPromise), old);
});

const providerEnv = NodePath.join(
  import.meta.dirname,
  "../packages/shared/src/testing/providerEnv.ts",
);

const summaryOf = (stdout: string) => stdout.slice(stdout.lastIndexOf("check:changed summary"));

// Vite+'s fspy skips tracking paths under /dev (such as Linux /dev/shm), so nested `vp run --cache`
// fixture workspaces must live outside /dev even when the outer test runner sets TMPDIR to /dev/shm.
const tracedTempDir = (): string => {
  const dir = NodeOS.tmpdir();
  if (!isLinuxHost) return dir;
  let resolved = dir;
  try {
    resolved = NodeFS.realpathSync(dir);
  } catch {
    // Keep dir as-is if realpath fails.
  }
  return resolved === "/dev" || resolved.startsWith("/dev/") ? "/tmp" : dir;
};

// Minimal git + Vite+ fixture for tests that exercise `vp run test-cache` and
// `run-cached-test-group.ts` directly without spawning full `check-changed.ts` runs.
function cachedGroupFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "t3 cached-group-")),
  );
  const host = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cached-group-host-"));
  const write = (file: string, content: string) => writeUnder(root, file, content);
  for (const file of [
    "scripts/lib/cached-tests.ts",
    "scripts/lib/windows-landing.ts",
    "scripts/lib/cached-vitest-options.ts",
    "scripts/lib/run-cached-test-group.ts",
    "scripts/lib/windows-stall.ts",
    ".github/scripts/check-test-failures.cjs",
    ".github/scripts/git-history.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  const nodeBin = NodePath.join(root, "node_modules", "fixture-node-bin");
  NodeFS.mkdirSync(NodePath.dirname(nodeBin), { recursive: true });
  NodeFS.symlinkSync(NodePath.dirname(process.execPath), nodeBin, "junction");
  write(".gitignore", "node_modules/\n");
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      engines: { node: process.versions.node },
    }),
  );
  const source = "packages/example/source.ts";
  write(source, "export const value = 1;\n");
  write(
    "vite.config.mjs",
    `
    import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
    export default {
      run: { tasks: cachedTestTasks(process.env.T3_CACHED_TESTS) },
      test: {
        include: ["**/*.test.ts"],
        pool: "threads",
        // The outer test bounds the run; vitest's 5 s default fails fixture tests that start git under load.
        testTimeout: 0,
        maxWorkers: Number(process.env.T3CODE_TEST_MAX_WORKERS) || undefined,
        setupFiles: [${JSON.stringify(providerEnv)}],
      },
    };
  `,
  );
  for (const name of ["@t3tools/shared", "vite-plus"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: "pipe", env });
  git("init", "-q", "-b", "main");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const request = NodePath.join(host, "request.json");
  const cache = NodePath.join(host, "cache");
  return {
    root,
    source,
    git,
    write,
    head: () => git("rev-parse", "HEAD").trim(),
    runCachedGroup(file: string, head: string, variables: Record<string, string> = {}) {
      countCheckRun();
      NodeFS.writeFileSync(request, JSON.stringify({ files: [file], groupSize: 1 }));
      const [command, args] = localVitePlusCommand(["run", "--remote-cache", "off", "test-cache"]);
      return spawnCheckRun(command, args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...withoutCallerSettings(env),
          TEMP: NodeOS.tmpdir(),
          [pathKey]: [
            NodePath.join(root, "node_modules/.bin"),
            NodePath.join(import.meta.dirname, "../node_modules/.bin"),
            nodeBin,
            env[pathKey] ?? "",
          ].join(NodePath.delimiter),
          ...changedTestRequestEnv(request, "fixture", 1, cache, "fixture", head),
          ...variables,
        },
      });
    },
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(host, { recursive: true, force: true });
    },
  };
}

function launcherFixture(caller: Readonly<Record<string, string>> = {}) {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => writeUnder(root, file, content);
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/lib/repository-command-source.ts",
    "scripts/lib/cached-tests.ts",
    "scripts/lib/windows-landing.ts",
    "scripts/lib/cached-vitest-options.ts",
    "scripts/lib/run-cached-test-group.ts",
    "scripts/lib/windows-stall.ts",
    "scripts/lib/staged-test-cache.ts",
    "scripts/lib/erased-type-edit.ts",
    "scripts/lib/import-targets.ts",
    ".github/scripts/ci-changes.cjs",
    ".github/scripts/check-node-runtime.cjs",
    ".github/scripts/check-changed-receipt.cjs",
    ".github/scripts/landing-turn.cjs",
    ".github/scripts/awake-clock.cjs",
    ".github/scripts/landing-record.cjs",
    ".github/scripts/check-test-failures.cjs",
    ".github/scripts/windows-check.cjs",
    ".github/scripts/desktop-package-changes.cjs",
    ".github/scripts/bounded-git.cjs",
    ".github/scripts/process-tree.cjs",
    ".github/scripts/worktree-lock.cjs",
    "packages/shared/src/windowsProcessTreeScript.ts",
    "packages/shared/src/machineCheckPolicy.ts",
    ".github/scripts/lease-queue.cjs",
    ".github/scripts/release-notes.cjs",
    ".github/scripts/git-history.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  // Resolve the test runner's Node even when the runtime check removes Vite+'s injected path.
  const nodeBin = NodePath.join(root, "node_modules", "fixture-node-bin");
  NodeFS.mkdirSync(NodePath.dirname(nodeBin), { recursive: true });
  NodeFS.symlinkSync(NodePath.dirname(process.execPath), nodeBin, "junction");
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  write(".gitignore", "node_modules/\nrecords/\n.generated/\n.astro/\n.env*\n");
  write("pnpm-workspace.yaml", "packages:\n  - packages/*\n");
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      engines: { node: process.versions.node },
      scripts: { "knip:check": "vp run knip:check:files && vp run knip:check:exports" },
    }),
  );
  write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", scripts: { test: "vp test run" } }),
  );
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write(
    "scripts/check-changed-command.ts",
    NodeFS.readFileSync(
      NodePath.join(import.meta.dirname, "check-changed-command.ts"),
      "utf8",
    ).replace('import.meta.resolve("vite-plus/bin")', 'import.meta.resolve("fixture-vp/bin")'),
  );
  write(
    "node_modules/fixture-vp/package.json",
    JSON.stringify({ type: "module", exports: { "./bin": "./cli.js" } }),
  );
  write(
    "node_modules/fixture-vp/cli.js",
    `
    import { randomUUID } from 'node:crypto';
    import { execFileSync, spawnSync } from 'node:child_process';
    import fs from 'node:fs';
    import path from 'node:path';
    import { fileURLToPath, pathToFileURL } from 'node:url';
    const args = process.argv.slice(2);
    // Windows gives a finished step's pid to the next process at once, so a pid-named record could be replaced.
    const settings = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(?:CHECK_CHANGED_|T3_LANDING_TURN)/i.test(name)));
    fs.writeFileSync(path.join(process.env.RECORDS, randomUUID() + '.json'), JSON.stringify({ args, cwd: process.cwd(), settings, workers: process.env.T3CODE_TEST_MAX_WORKERS }), { flag: 'wx' });
    const edit = args[0] === process.env.EDIT_STEP || args.includes(process.env.EDIT_STEP);
    if (edit && !args.includes('test-cache')) {
      fs.mkdirSync(path.dirname(process.env.EDIT_FILE), { recursive: true });
      fs.appendFileSync(process.env.EDIT_FILE, "// edited\\n");
    }
    if (args[0] === 'test' || args.includes('test-cache')) {
      // As knip and the tests load a config while the test step runs.
      if (process.env.TEST_STEP_LOADS) {
        await (await import(pathToFileURL(path.resolve(process.env.TEST_STEP_LOADS)).href)).default;
      }
      if (process.env.MOVE_HEAD) {
        execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=', 'commit', '--allow-empty', '-m', 'move HEAD']);
      }
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.resolve('vite-plus/bin')), ...args], {
        stdio: 'inherit',
      });
      if (edit) fs.appendFileSync(process.env.EDIT_FILE, "// edited\\n");
      process.exit(result.status ?? 1);
    }
    if (args.slice(0, 3).join(' ') === 'exec node --test' && process.env.RUN_NODE_TESTS) {
      process.exit(spawnSync(process.execPath, args.slice(2), { stdio: 'inherit' }).status ?? 1);
    }
    console.log('fixture stdout: ' + args[0]);
    console.error('fixture stderr: ' + args[0]);
    const failing = process.env.FAIL_STEP !== '' && args.join(' ').startsWith(process.env.FAIL_STEP);
    process.exit(failing ? 23 : 0);
  `,
  );
  write(
    "vite.config.mjs",
    `
    import { cachedTestTasks } from "./scripts/lib/cached-tests.ts";
    export default {
      run: { tasks: cachedTestTasks(process.env.T3_CACHED_TESTS) },
      // As the repository's test config does through scripts/lib/test-workers.ts and its setup.
      test: {
        include: ["**/*.test.ts"],
        pool: "threads",
        // The outer test bounds the run; vitest's 5 s default fails fixture tests that start git under load.
        testTimeout: 0,
        maxWorkers: Number(process.env.T3CODE_TEST_MAX_WORKERS) || undefined,
        setupFiles: [${JSON.stringify(providerEnv)}],
      },
    };
  `,
  );
  // Select the Windows launcher without changing the Effect runtime's host platform, and read the
  // host's capabilities from a file outside the checkout that a test can change.
  const host = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-host-"));
  const capabilities = NodePath.join(host, "capabilities.json");
  NodeFS.writeFileSync(capabilities, JSON.stringify({ symlinks: true, ipv6Loopback: true }));
  write(
    "scripts/check-changed.ts",
    NodeFS.readFileSync(NodePath.join(import.meta.dirname, "check-changed.ts"), "utf8")
      .replace("vitePlusCommand(args, platform)", 'vitePlusCommand(args, "win32")')
      .replace('"@t3tools/shared/testing/hostCapabilityProbe"', '"./fixture-host.ts"'),
  );
  write(
    "scripts/fixture-host.ts",
    `import { readFileSync } from "node:fs";
    export { hostCapabilitiesEnv } from "@t3tools/shared/testing/hostCapabilityProbe";
    export const probeHostCapabilities = async () =>
      JSON.parse(readFileSync(${JSON.stringify(capabilities)}, "utf8"));`,
  );
  const linkedPackages = [
    "effect",
    "@effect/platform-node",
    "@t3tools/shared",
    "typescript-legacy",
    "vite-plus",
  ];
  const linkPackage = (modules: string, name: string) => {
    const dest = NodePath.join(modules, name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
      "junction",
    );
  };
  for (const name of linkedPackages) linkPackage(NodePath.join(root, "node_modules"), name);
  for (const file of new Set([...uncachedTests, ...hostUncachedTests])) {
    write(file, "export {};\n");
  }
  const git = (...args: Array<string>) =>
    NodeChildProcess.execFileSync("git", args, { cwd: root, stdio: "pipe", env });
  git("init");
  git("add", ".");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.hooksPath=",
    "commit",
    "-m",
    "fixture",
  );
  const records = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-records-"));
  const recorded = (): Array<{
    args: Array<string>;
    cwd: string;
    settings: Record<string, string>;
    workers?: string;
  }> =>
    NodeFS.readdirSync(records).map((file) =>
      JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
    );
  // `vp run check:changed` puts the checkout's bin folder first.
  const budgetDir = NodePath.join(host, "check-budget");
  const checkEnv = (checkout: string, extraEnv: Record<string, string> = {}) => ({
    ...withoutCallerSettings({ ...env, ...caller }),
    HOME: host,
    USERPROFILE: host,
    TEMP: NodeOS.tmpdir(),
    [pathKey]: [
      NodePath.join(checkout, "node_modules/.bin"),
      NodePath.join(import.meta.dirname, "../node_modules/.bin"),
      NodePath.join(checkout, "node_modules", "fixture-node-bin"),
      env[pathKey] ?? "",
    ].join(NodePath.delimiter),
    RECORDS: records,
    CHECK_CHANGED_BUDGET_DIR: budgetDir,
    T3CODE_TEST_MAX_WORKERS: "6",
    ...extraEnv,
  });
  const worktrees: Array<string> = [];
  return {
    root,
    budgetDir,
    source,
    capabilities,
    git,
    write,
    runCachedGroup(file: string, variables: Record<string, string>) {
      countCheckRun();
      const request = NodePath.join(host, "request.json");
      const cache = NodePath.join(host, "cache");
      NodeFS.writeFileSync(request, JSON.stringify({ files: [file], groupSize: 1 }));
      const [command, args] = localVitePlusCommand(["run", "--remote-cache", "off", "test-cache"]);
      return spawnCheckRun(command, args, {
        cwd: root,
        encoding: "utf8",
        env: checkEnv(root, {
          ...changedTestRequestEnv(request, "fixture", 1, cache, "fixture", "fixture"),
          ...variables,
        }),
      });
    },
    commit(message: string) {
      git("add", ".");
      git("commit", "-m", message);
    },
    // A linked worktree with its own install, as two checkouts each run `vp i`.
    checkout(files: Array<string>) {
      const checkout = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(tracedTempDir(), "t3 checks retry ")),
      );
      worktrees.push(checkout);
      git("worktree", "add", "--detach", checkout, "HEAD");
      const rootModules = NodePath.join(root, "node_modules");
      const skippedModules = new Set(
        linkedPackages.map((name) => NodePath.join(rootModules, name)),
      );
      const modules = NodePath.join(checkout, "node_modules");
      copyKeepingLinks(rootModules, modules, false, (src) => skippedModules.has(src));
      for (const file of files) {
        copyKeepingLinks(NodePath.join(root, file), NodePath.join(checkout, file));
      }
      // Link workspace/runtime packages directly rather than copying and deleting them, which
      // preserves sibling resolution on Windows and avoids EISDIR on copied directory junctions.
      for (const name of linkedPackages) {
        if (name === "vite-plus") continue;
        removePathWithoutFollowingLinks(NodePath.join(modules, name));
        linkPackage(modules, name);
      }
      const store = (name: string) => NodePath.join(modules, ".pnpm", name, "node_modules");
      const vitePlus = NodeFS.realpathSync(
        NodePath.join(import.meta.dirname, "node_modules/vite-plus"),
      );
      const copies = new Map([
        ["vite-plus", vitePlus],
        ["vitest", NodeFS.realpathSync(NodePath.join(NodePath.dirname(vitePlus), "vitest"))],
      ]);
      for (const [name, shared] of copies) {
        copyKeepingLinks(shared, NodePath.join(store(name), name), true);
        const dependencies = NodePath.dirname(shared);
        for (const entry of NodeFS.readdirSync(dependencies)) {
          for (const dependency of entry.startsWith("@")
            ? NodeFS.readdirSync(NodePath.join(dependencies, entry)).map(
                (scoped) => `${entry}/${scoped}`,
              )
            : [entry]) {
            if (dependency === name) continue;
            const link = NodePath.join(store(name), dependency);
            NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
            NodeFS.symlinkSync(
              copies.has(dependency)
                ? NodePath.join(store(dependency), dependency)
                : NodeFS.realpathSync(NodePath.join(dependencies, dependency)),
              link,
              "junction",
            );
          }
        }
      }
      removePathWithoutFollowingLinks(NodePath.join(modules, "vite-plus"));
      NodeFS.symlinkSync(
        NodePath.join(store("vite-plus"), "vite-plus"),
        NodePath.join(modules, "vite-plus"),
        "junction",
      );
      return checkout;
    },
    run(
      failStep = "",
      editStep = "",
      editFile = source,
      checkArgs: ReadonlyArray<string> = [],
      extraEnv?: Record<string, string>,
      checkout = root,
      base = "HEAD",
    ) {
      countCheckRun();
      return spawnCheckRun(
        process.execPath,
        [
          "scripts/check-changed.ts",
          base,
          ...(checkArgs.includes("--concurrency") ? [] : ["--concurrency", "6"]),
          ...checkArgs,
        ],
        {
          cwd: checkout,
          encoding: "utf8",
          env: checkEnv(checkout, {
            FAIL_STEP: failStep,
            EDIT_STEP: editStep,
            EDIT_FILE: NodePath.join(root, editFile),
            ...extraEnv,
          }),
        },
      );
    },
    spawn(
      checkArgs: ReadonlyArray<string> = [],
      extraEnv?: Record<string, string>,
      checkout = root,
    ) {
      countCheckRun();
      return NodeChildProcess.spawn(
        process.execPath,
        [
          "scripts/check-changed.ts",
          "HEAD",
          ...(checkArgs.includes("--concurrency") ? [] : ["--concurrency", "6"]),
          ...checkArgs,
        ],
        {
          cwd: checkout,
          stdio: ["ignore", "pipe", "pipe"],
          timeout: CHECK_RUN_MS,
          env: checkEnv(checkout, {
            FAIL_STEP: "",
            EDIT_STEP: "",
            EDIT_FILE: NodePath.join(root, source),
            ...extraEnv,
          }),
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      recorded().map(({ args, cwd }) => ({ args, cwd })),
    // The budget folder is the fixture's own, inherited on purpose so a nested check:changed shares it.
    settings: (): Array<Record<string, string>> =>
      recorded().map(({ settings: { CHECK_CHANGED_BUDGET_DIR: _own, ...settings } }) => settings),
    testWorkers: (cwd: string): Array<string | undefined> =>
      recorded()
        .filter((call) => call.cwd === cwd && call.args.includes("test-cache"))
        .map(({ workers }) => workers),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
      NodeFS.rmSync(records, { recursive: true, force: true });
      NodeFS.rmSync(host, { recursive: true, force: true });
      for (const checkout of worktrees) NodeFS.rmSync(checkout, { recursive: true, force: true });
    },
  };
}

// Its caller's check:changed and landing-turn settings, in either case, reach no step.
it("checks changed source paths through the Windows launcher with a fixed step budget", () => {
  using project = launcherFixture({
    check_changed_concurrency: "1",
    CHECK_CHANGED_BASE: "origin/main",
    t3_landing_turn: "turn",
    T3_LANDING_TURN_MAIN: "main",
  });
  project.write(project.source, "export const value = 2;\n");
  project.write(".repos/vendor/index.ts", "export const vendored = 1;\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.some(({ args }) => args.includes(".repos/vendor/index.ts"))).toBe(false);
  expect(calls.find(({ args }) => args[0] === "lint")).toEqual({
    args: ["lint", "--no-error-on-unmatched-pattern", project.source],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "run" && args.includes("typecheck"))).toBe(true);
  expect(calls.some(({ args }) => args.join(" ") === "run licenses:check")).toBe(true);
  for (const task of ["knip:check:files", "knip:check:exports"]) {
    expect(calls.some(({ args }) => args.join(" ") === `run ${task}`)).toBe(true);
  }
  expect(calls.filter(({ args }) => args[0] === "install")).toEqual([
    { args: ["install", "--frozen-lockfile", "--prefer-offline"], cwd: project.root },
  ]);
  expect(result.stdout).toContain("fixture stdout: lint");
  expect(result.stdout).toContain("fixture stderr: lint");
  for (const step of project.settings()) expect(step).toEqual({});
});

it("lints an Astro component and runs knip when only it changed", () => {
  using project = launcherFixture();
  const page = "packages/example/Page.astro";
  project.write(page, "---\nconst title = 1;\n---\n<h1>{title}</h1>\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "lint")?.args).toEqual([
    "lint",
    "--no-error-on-unmatched-pattern",
    page,
  ]);
  const commands = calls.map(({ args }) => args);
  expect(commands).toContainEqual(["run", "knip:check:files"]);
  expect(commands).toContainEqual(["run", "knip:check:exports"]);
});

it("routes a manifest-only change to the repository command guard through the launcher", () => {
  using project = launcherFixture();
  const marker = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-guard-"));
  using _marker = {
    [Symbol.dispose]: () => NodeFS.rmSync(marker, { recursive: true, force: true }),
  };
  const ran = NodePath.join(marker, "ran");
  const guard = "scripts/command-arguments.test.ts";
  project.write(
    guard,
    `import { writeFileSync } from "node:fs";\nimport { it } from "vite-plus/test";\nit("passes", () => writeFileSync(${JSON.stringify(ran)}, ""));\n`,
  );
  project.write(
    "scripts/unrelated.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  project.commit("add the guard and an unrelated test");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", scripts: { verify: "node ./verify.ts" } }),
  );

  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test (1 files)");
  expect(NodeFS.existsSync(ran)).toBe(true);
});

it("finds sibling tests once each, in any case or Unicode form Git spells them", () => {
  const directory = "packages/example";
  const test = `${directory}/related.test.ts`;
  const code = [
    `${directory}/related.ts`,
    test,
    `${directory}/caf\u00e9.ts`,
    `${directory}/stra\u00dfe.ts`,
    `${directory}/Lib/thing.ts`,
  ];
  const files = [
    ...code,
    `${directory}/cafe\u0301.test.ts`,
    `${directory}/STRA\u1e9eE.test.ts`,
    `${directory}/nested/related.test.ts`,
    `${directory}/lib/thing.test.ts`,
  ];
  assert.deepStrictEqual(
    [...adjacentTests(files, code)],
    [
      test,
      `${directory}/cafe\u0301.test.ts`,
      `${directory}/STRA\u1e9eE.test.ts`,
      `${directory}/lib/thing.test.ts`,
    ],
  );
});

it("leaves out vendored tests, changed or beside a changed file", () => {
  const directory = ".repos/effect-smol/packages/effect";
  const code = [`${directory}/Schema.ts`, `${directory}/Schema.test.ts`];
  assert.deepStrictEqual([...adjacentTests(code, code)], []);
  // A case-insensitive checkout can list a changed file in another case than the disk or its tests.
  const changed = [".REPOS/vendor/Foo.ts", ".REPOS/vendor/Bar.test.ts"];
  assert.deepStrictEqual(
    [...adjacentTests([...changed, ".repos/vendor/Foo.test.ts"], changed)],
    [],
  );
});

// Git ignores a scratch test, which a commit of the checkout leaves out.
it("leaves out a sibling test that Git ignores", () => {
  using project = launcherFixture();
  const ignore = NodePath.join(project.root, ".gitignore");
  project.write(".gitignore", `${NodeFS.readFileSync(ignore, "utf8")}scratch.test.ts\n`);
  project.write("scratch.ts", "export const value = 1;\n");
  project.git("add", ".");
  project.git("commit", "-m", "scratch");
  project.write("scratch.ts", "export const value = 2;\n");
  project.write(
    "scratch.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

// No import reaches app/use.test.ts, so only its name beside app/use.ts selects it.
it("runs the tests beside a file that a changed dependency patch affects", () => {
  using project = launcherFixture();
  project.write(
    "pnpm-workspace.yaml",
    "packages:\n  - packages/*\npatchedDependencies:\n  dep-a@1.0.0: patches/dep-a@1.0.0.patch\n",
  );
  project.write(
    "pnpm-lock.yaml",
    "snapshots:\n\n  dep-a@1.0.0: {}\n\n  dep-b@1.0.0:\n    dependencies:\n      dep-a: 1.0.0\n",
  );
  project.write("patches/dep-a@1.0.0.patch", "old\n");
  project.write("app/use.ts", 'import { b } from "dep-b/sub";\n');
  project.write(
    "app/use.test.ts",
    `import { it } from "vite-plus/test";\nit("passes", () => {});\n`,
  );
  project.write("app/other.ts", "export const other = 1;\n");
  project.write(
    "app/other.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  project.git("add", ".");
  project.git("commit", "-m", "patched dependency");
  project.write("patches/dep-a@1.0.0.patch", "new\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test");
});

// Only a disk that tells case apart holds a name other than the one Git records.
it.runIf(isLinuxHost)(
  "stops at a file the checked tree holds under a name the disk does not",
  () => {
    using project = launcherFixture();
    project.write("Src/old.ts", "export const old = 1;\n");
    project.git("add", ".");
    project.git("commit", "-m", "source");
    project.git("config", "core.ignoreCase", "true");
    project.write(
      "src/new.test.ts",
      `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
    );
    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout + result.stderr).toContain("the checked tree holds Src/new.test.ts");
  },
);

it("runs the tests the checkout holds when the index names others", () => {
  using project = launcherFixture();
  const passing = `import { it } from "vite-plus/test";\nit("passes", () => {});\n`;
  project.write("old/a.test.ts", passing);
  project.write(".github/scripts/base.cjs", "module.exports = 1;\n");
  project.write(".github/scripts/user.cjs", 'module.exports = require("./base.cjs");\n');
  project.write(".github/scripts/user.test.cjs", 'require("./user.cjs");\n');
  project.git("add", ".");
  project.git("commit", "-m", "tests");
  // A file replaces a tracked directory, and the test beside an importer is deleted.
  NodeFS.rmSync(NodePath.join(project.root, "old"), { recursive: true });
  project.write("old", "a file\n");
  NodeFS.rmSync(NodePath.join(project.root, ".github/scripts/user.test.cjs"));
  project.write(".github/scripts/base.cjs", "module.exports = 2;\n");
  project.write("fixture.test.ts", passing);
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test");
  expect(project.calls().filter(({ args }) => args.includes("--test"))).toEqual([]);
});

it("runs node:test files at most as many at once as the budget slots the step holds", () => {
  using project = launcherFixture();
  for (const name of ["a", "b", "c"]) {
    project.write(`.github/scripts/${name}.test.cjs`, "module.exports = 1;\n");
  }
  const result = project.run("", "", project.source, ["--concurrency", "1"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const nodeTest = project.calls().find(({ args }) => args.includes("--test"));
  expect(nodeTest?.args).toContain("--test-concurrency=1");
});

it("reports the failing node:test case in check metrics", () => {
  using project = launcherFixture();
  const metricsFile = NodePath.join(project.root, ".git", "test-metrics.json");
  project.write(
    ".github/scripts/example.test.cjs",
    `const { test } = require("node:test");
     test("known failure", { todo: true }, () => { throw new Error("expected todo"); });
     test("rejects invalid input", () => { throw new Error("failed assertion"); });`,
  );
  project.write(".github/scripts/broken-module.test.cjs", 'throw new Error("file setup failed");');
  const result = project.run("", "", project.source, [], {
    CHECK_CHANGED_METRICS_FILE: metricsFile,
    RUN_NODE_TESTS: "1",
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("failed assertion");
  expect(result.stdout).not.toContain("__T3_TEST_FAILURE__=");
  expect(JSON.parse(NodeFS.readFileSync(metricsFile, "utf8")).failedSteps).toEqual([
    {
      name: "node --test (2 files)",
      outcome: "FAIL",
      failedTests: [
        { file: ".github/scripts/broken-module.test.cjs", name: "(file)" },
        { file: ".github/scripts/example.test.cjs", name: "rejects invalid input" },
      ],
    },
  ]);
});

it("runs node --test before Vitest, stops remaining slow steps under CHECK_CHANGED_FAIL_FAST=1 while keeping it out of step environments and recording checkMode", () => {
  using project = launcherFixture();
  const metricsFile = NodePath.join(project.root, ".git", "fail-fast-metrics.json");
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/example.test.ts",
    `import { expect, it } from "vite-plus/test";
     it("never sees CHECK_CHANGED_FAIL_FAST", () => {
       expect(process.env.CHECK_CHANGED_FAIL_FAST).toBeUndefined();
     });`,
  );
  project.write(
    ".github/scripts/passing.test.cjs",
    `const { test } = require("node:test");
     const assert = require("node:assert/strict");
     test("strips fail-fast env", () => {
       assert.equal(process.env.CHECK_CHANGED_FAIL_FAST, undefined);
     });`,
  );

  // Under --concurrency 1, steps run and log one by one in list order: node --test before Vitest.
  const passing = project.run("", "", project.source, ["--concurrency", "1"], {
    CHECK_CHANGED_FAIL_FAST: "1",
    CHECK_CHANGED_METRICS_FILE: metricsFile,
    RUN_NODE_TESTS: "1",
  });
  expect(passing.status, passing.stdout + passing.stderr).toBe(0);
  const nodeFinishedAt = passing.stdout.indexOf("> vp node --test (1 files)");
  const vitestFinishedAt = passing.stdout.indexOf("> vp test (1 files)");
  expect(nodeFinishedAt).toBeGreaterThanOrEqual(0);
  expect(vitestFinishedAt).toBeGreaterThan(nodeFinishedAt);
  expect(project.settings().every((settings) => !("CHECK_CHANGED_FAIL_FAST" in settings))).toBe(
    true,
  );
  expect(JSON.parse(NodeFS.readFileSync(metricsFile, "utf8"))).toEqual({
    schema: 1,
    slotWaitMs: 0,
    failedSteps: [],
    checkMode: "fail-fast",
  });

  // With CHECK_CHANGED_FAIL_FAST=1 and no T3_LANDING_TURN, a failing node --test stops the Vitest
  // step while static checks (format, lint, typecheck) still finish.
  project.write(
    ".github/scripts/passing.test.cjs",
    `const { test } = require("node:test");
     test("fails early", () => { throw new Error("boom"); });`,
  );
  const failedMetrics = NodePath.join(project.root, ".git", "fail-fast-failed-metrics.json");
  const failed = project.run("", "", project.source, ["--concurrency", "1"], {
    CHECK_CHANGED_FAIL_FAST: "1",
    CHECK_CHANGED_METRICS_FILE: failedMetrics,
    RUN_NODE_TESTS: "1",
  });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).toContain("pass  lint");
  expect(failed.stdout).toContain("FAIL  node --test (1 files)");
  expect(failed.stdout).toContain("STOPPED  test (1 files)");
  expect(failed.stdout).toContain("stopped after node --test (1 files) ended FAIL");
  expect(JSON.parse(NodeFS.readFileSync(failedMetrics, "utf8"))).toEqual({
    schema: 1,
    slotWaitMs: 0,
    failedSteps: [
      {
        name: "node --test (1 files)",
        outcome: "FAIL",
        failedTests: [{ file: ".github/scripts/passing.test.cjs", name: "fails early" }],
      },
    ],
    checkMode: "fail-fast",
  });
});

it("fails a run whose files changed while its checks ran", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "lint");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("pass  lint");
  expect(result.stdout).toContain("files changed while the checks ran");
  expect(result.stdout).toContain(`M\t${project.source}`);
});

it("records no push pass for a tree that changed before a cached result", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n// edited\n");
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "install");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("files changed while the checks ran");
  expect(result.stdout).toContain(`M\t${project.source}`);
  // The second run matched the cached pass, so it ran no lint of its own.
  expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(1);
});

// Git for Windows records no executable bit for an untracked file.
it.skipIf(isWindowsHost)("checks again after an untracked file's mode changed", () => {
  using project = launcherFixture();
  const tool = "packages/example/tool.ts";
  project.write(tool, "export const tool = 1;\n");
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  NodeFS.chmodSync(NodePath.join(project.root, tool), 0o755);
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(2);
});

it("caches no pass for a file that appeared after the files were listed", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("", "install", "packages/example/added.ts");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("A\tpackages/example/added.ts");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("reruns a stable group after an empty commit", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
    import {execFileSync} from "node:child_process";
    it("reads the commit subject", () => console.log("subject=" + execFileSync("git", ["log", "-1", "--format=%s"], {encoding:"utf8"}).trim()));`,
  );
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("subject=fixture");
  project.git("commit", "--allow-empty", "-m", "different");
  const next = project.run();
  expect(next.status, next.stdout + next.stderr).toBe(0);
  expect(next.stdout).toContain("subject=different");
});

it.each(["USER", "T3_TEST_NU_PATH", "PLAYWRIGHT_CACHE_FIXTURE", "TZ"])(
  "delivers and fingerprints %s",
  (name) => {
    using project = launcherFixture();
    const [first, changed] = [NodePath.dirname(project.capabilities), NodeOS.tmpdir()];
    project.write(
      "fixture.test.ts",
      `import { it } from "vite-plus/test";
    it("reads the test environment", () => console.log("observed=" + JSON.stringify(process.env[${JSON.stringify(name)}])));`,
    );
    for (const value of [first, changed]) {
      const result = project.runCachedGroup("fixture.test.ts", { [name]: value });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout).toContain(`observed=${JSON.stringify(value)}`);
    }
  },
);

it("isolates test TMPDIR without busting cache, removes leaked files on pass and fail, and sweeps stale temp dirs", () => {
  using project = launcherFixture();
  const outerTmp1 = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3o1-")),
  );
  const outerTmp2 = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3o2-")),
  );
  onTestFinished(() => {
    NodeFS.rmSync(outerTmp1, { recursive: true, force: true });
    NodeFS.rmSync(outerTmp2, { recursive: true, force: true });
  });

  const staleEpochSec = 1_600_000_000;
  const staleDir = NodePath.join(outerTmp1, "t3-cct-stale");
  const freshDir = NodePath.join(outerTmp1, "t3-cct-fresh");
  const unrelatedDir = NodePath.join(outerTmp1, "unrelated-stale");
  NodeFS.mkdirSync(freshDir, { recursive: true });
  for (const dir of [staleDir, unrelatedDir]) {
    NodeFS.mkdirSync(dir, { recursive: true });
    NodeFS.utimesSync(dir, staleEpochSec, staleEpochSec);
  }

  project.write(
    "fixture.test.ts",
    `import { readdirSync, writeFileSync } from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { it, expect } from "vite-plus/test";
    it("runs inside an isolated per-group temp dir", () => {
      const dir = process.env.TMPDIR ?? "";
      expect(dir).toBeTruthy();
      expect(process.env.TEMP).toBe(dir);
      expect(process.env.TMP).toBe(dir);
      expect(os.tmpdir()).toBe(dir);
      expect(path.basename(dir)).toMatch(/^g-/);
      expect(path.basename(path.dirname(dir))).toMatch(/^t3-cct-/);
      expect(readdirSync(dir).filter((entry) => entry.startsWith("t3-git-trace-"))).toEqual([]);
      writeFileSync(path.join(dir, "leaked.txt"), "left behind");
      console.log("GROUP_TMP=" + dir);
    });`,
  );

  const first = project.run("", "", project.source, [], {
    TMPDIR: outerTmp1,
    TEMP: outerTmp1,
    TMP: outerTmp1,
  });
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("pass  test (1 files)");
  const matched = /GROUP_TMP=(.+)/.exec(first.stdout);
  expect(matched, first.stdout).not.toBeNull();
  const groupTmp = matched![1]!.trim();
  const stepTmp = NodePath.dirname(groupTmp);
  const hostPlatform: NodeJS.Platform = isLinuxHost ? "linux" : isWindowsHost ? "win32" : "darwin";
  const expectedBase = selectTestTempBase(hostPlatform, undefined, outerTmp1);
  expect(NodePath.dirname(stepTmp)).toBe(expectedBase);
  expect(NodeFS.existsSync(groupTmp)).toBe(false);
  expect(NodeFS.existsSync(stepTmp)).toBe(false);
  expect(NodeFS.existsSync(staleDir)).toBe(false);
  expect(NodeFS.existsSync(freshDir)).toBe(true);
  expect(NodeFS.existsSync(unrelatedDir)).toBe(true);

  const second = project.run("", "", project.source, [], {
    TMPDIR: outerTmp2,
    TEMP: outerTmp2,
    TMP: outerTmp2,
  });
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("pass  test (1 files)");
  expect(second.stdout).toContain("cache hit, replaying");
  expect(NodeFS.readdirSync(outerTmp2)).toEqual([]);

  project.write(
    "fixture.test.ts",
    `import { writeFileSync } from "node:fs";
    import path from "node:path";
    import { it } from "vite-plus/test";
    it("leaves a file behind and fails", () => {
      const dir = process.env.TMPDIR!;
      console.log("FAIL_TMP=" + dir);
      writeFileSync(path.join(dir, "leaked-on-fail.txt"), "boom");
      throw new Error("expected failure");
    });`,
  );
  const failed = project.run("", "", project.source, [], {
    TMPDIR: outerTmp2,
    TEMP: outerTmp2,
    TMP: outerTmp2,
  });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).toContain("FAIL  test (1 files)");
  const failMatched = /FAIL_TMP=(.+)/.exec(failed.stdout);
  expect(failMatched, failed.stdout).not.toBeNull();
  const failGroupTmp = failMatched![1]!.trim();
  expect(NodeFS.existsSync(failGroupTmp)).toBe(false);
  expect(NodeFS.existsSync(NodePath.dirname(failGroupTmp))).toBe(false);
  expect(NodeFS.readdirSync(outerTmp2)).toEqual([]);
});

it("isMountExecutable parses /proc/self/mountinfo longest-prefix mounts, octal escapes, and noexec options", () => {
  const baseMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "26 29 0:5 / /dev rw,nosuid,noexec,relatime shared:2 - devtmpfs udev rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,inode64",
    "32 26 0:27 / /dev/shm2 rw,nosuid,nodev,noexec shared:5 - tmpfs tmpfs rw",
    "33 29 0:28 / /mnt/my\\040shm rw,nosuid,nodev - tmpfs tmpfs rw",
  ].join("\n");

  // Deepest mount (/dev/shm) overrides /dev's noexec; sibling /dev/shm2 does not match /dev/shm.
  expect(isMountExecutable(baseMountInfo, "/dev/shm")).toBe(true);
  expect(isMountExecutable(baseMountInfo, "/dev/shm/")).toBe(true);
  expect(isMountExecutable(baseMountInfo, "/dev/shm/sub")).toBe(true);
  expect(isMountExecutable(baseMountInfo, "/dev/other")).toBe(false);
  expect(isMountExecutable(baseMountInfo, "/dev/shm2")).toBe(false);
  expect(isMountExecutable(baseMountInfo, "/mnt/my shm")).toBe(true);

  // noexec in VFS mount options (field 6, index 5) rejects the mount.
  const vfsNoexec = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev,noexec shared:4 - tmpfs tmpfs rw",
  ].join("\n");
  expect(isMountExecutable(vfsNoexec, "/dev/shm")).toBe(false);

  // noexec in superblock options (after ` - <fstype> <source> `) rejects the mount.
  const superNoexec = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,noexec,inode64",
  ].join("\n");
  expect(isMountExecutable(superNoexec, "/dev/shm")).toBe(false);

  // Later mount at the same mount point (overmount) wins.
  const overmounted = [
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw",
    "40 31 0:29 / /dev/shm rw,nosuid,nodev,noexec shared:9 - tmpfs tmpfs rw",
  ].join("\n");
  expect(isMountExecutable(overmounted, "/dev/shm")).toBe(false);

  // Empty or non-matching mountinfo fails closed.
  expect(isMountExecutable("", "/dev/shm")).toBe(false);
  expect(isMountExecutable("26 29 0:5 / /run rw,nosuid - tmpfs tmpfs rw", "/dev/shm")).toBe(false);
});

it("selectTestTempBase checks /dev/shm directory, mountinfo noexec, free space, and POSIX /tmp headroom", () => {
  const shortFallback = "/fallback/tmp";
  const longMacFallback = "/private/var/folders/ab/cdefghijklmnopqrstuvwxyz123456/T";
  const execMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,inode64",
  ].join("\n");
  const vfsNoexecMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev,noexec shared:4 - tmpfs tmpfs rw",
  ].join("\n");
  const superNoexecMountInfo = [
    "29 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw",
    "31 26 0:26 / /dev/shm rw,nosuid,nodev shared:4 - tmpfs tmpfs rw,noexec",
  ].join("\n");
  const statOf = (bytes: number) => () => ({ bsize: 4096, bavail: bytes / 4096 });
  const linuxProbes = (
    overrides: Parameters<typeof selectTestTempBase>[1] = {},
  ): Parameters<typeof selectTestTempBase>[1] => ({
    isShmDir: () => true,
    shmRealpath: () => "/dev/shm",
    readMountInfo: () => execMountInfo,
    shmStatFs: statOf(4 * GiB),
    isShortTmpWritable: () => false,
    ...overrides,
  });

  // Linux accepts /dev/shm at >= 2 GiB free when writable directory and executable mount.
  expect(
    selectTestTempBase("linux", linuxProbes({ shmStatFs: statOf(2 * GiB) }), shortFallback),
  ).toBe("/dev/shm");
  expect(
    selectTestTempBase("linux", linuxProbes({ shmStatFs: statOf(4 * GiB) }), shortFallback),
  ).toBe("/dev/shm");
  // Rejects < 2 GiB free, non-directory/unwritable, statfs errors, noexec mounts, or unreadable mountinfo.
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({ shmStatFs: () => ({ bsize: 1, bavail: 2 * GiB - 1 }) }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(selectTestTempBase("linux", linuxProbes({ isShmDir: () => false }), shortFallback)).toBe(
    shortFallback,
  );
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({ readMountInfo: () => vfsNoexecMountInfo }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({ readMountInfo: () => superNoexecMountInfo }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        readMountInfo: () => {
          throw new Error("ENOENT");
        },
      }),
      shortFallback,
    ),
  ).toBe(shortFallback);
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        shmStatFs: () => {
          throw new Error("EACCES");
        },
      }),
      shortFallback,
    ),
  ).toBe(shortFallback);

  // macOS prefers /tmp when os.tmpdir() is long to preserve Unix socket sun_path headroom,
  // and falls back to os.tmpdir() when /tmp is unavailable or fallback is already short.
  const shmProbe = vi.fn(statOf(16 * GiB));
  expect(
    selectTestTempBase(
      "darwin",
      { shmStatFs: shmProbe, isShortTmpWritable: () => true },
      longMacFallback,
    ),
  ).toBe("/tmp");
  expect(
    selectTestTempBase(
      "darwin",
      { shmStatFs: shmProbe, isShortTmpWritable: () => false },
      longMacFallback,
    ),
  ).toBe(longMacFallback);
  expect(
    selectTestTempBase(
      "darwin",
      { shmStatFs: shmProbe, isShortTmpWritable: () => true },
      shortFallback,
    ),
  ).toBe(shortFallback);

  // Linux also uses /tmp when /dev/shm is rejected, /tmp is executable, and fallback is long,
  // but keeps fallback when /tmp itself is mounted noexec.
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        readMountInfo: () => vfsNoexecMountInfo,
        isShortTmpWritable: () => true,
        shortTmpRealpath: () => "/tmp",
      }),
      longMacFallback,
    ),
  ).toBe("/tmp");
  const bothNoexecMountInfo = [
    vfsNoexecMountInfo,
    "45 20 0:46 / /tmp rw,nosuid,nodev,noexec - tmpfs tmpfs rw",
  ].join("\n");
  expect(
    selectTestTempBase(
      "linux",
      linuxProbes({
        readMountInfo: () => bothNoexecMountInfo,
        isShortTmpWritable: () => true,
        shortTmpRealpath: () => "/tmp",
      }),
      longMacFallback,
    ),
  ).toBe(longMacFallback);

  // Windows never probes /dev/shm or /tmp even for long paths.
  const shortTmpProbe = vi.fn(() => true);
  expect(
    selectTestTempBase(
      "win32",
      { shmStatFs: shmProbe, isShortTmpWritable: shortTmpProbe },
      "C:\\Users\\developer\\AppData\\Local\\Temp\\long-subdir",
    ),
  ).toBe("C:\\Users\\developer\\AppData\\Local\\Temp\\long-subdir");
  expect(shmProbe).not.toHaveBeenCalled();
  expect(shortTmpProbe).not.toHaveBeenCalled();
});

it("runs apps/server groups in parallel chains with distinct group TMPDIRs and replays cache across chain counts", () => {
  using project = launcherFixture();
  project.write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - apps/*\n");
  project.write(
    "apps/server/package.json",
    JSON.stringify({ name: "@t3tools/server", scripts: { test: "vp test run" } }) + "\n",
  );
  project.commit("add server package");

  // These three names each hash-split into their own group under CHANGED_TEST_GROUP_SIZE = 4.
  const serverFiles = [
    "apps/server/p3.test.ts",
    "apps/server/p6.test.ts",
    "apps/server/p10.test.ts",
  ];
  for (const file of serverFiles) {
    project.write(
      file,
      `import { readdirSync, writeFileSync } from "node:fs";
      import os from "node:os";
      import path from "node:path";
      import { expect, it } from "vite-plus/test";
      it("runs in its own group temp dir", () => {
        const dir = os.tmpdir();
        expect(path.basename(dir)).toMatch(/^g-/);
        expect(path.basename(path.dirname(dir))).toMatch(/^t3-cct-/);
        expect(readdirSync(dir).filter((entry) => entry.startsWith("t3-git-trace-"))).toEqual([]);
        writeFileSync(path.join(dir, "probe.txt"), ${JSON.stringify(file)});
        console.log("SERVER_GROUP_TMP=" + dir);
      });\n`,
    );
  }

  // Nine fast steps precede testStep in launcherFixture; 15 total slots leave 6 for testStep (3 chains).
  const parallel = project.run("", "", project.source, ["--concurrency", "15"]);
  expect(parallel.status, parallel.stdout + parallel.stderr).toBe(0);
  expect(parallel.stdout).toContain("pass  test (3 files)");

  const testCacheCalls = project
    .calls()
    .filter(({ args }) => args.includes("test-cache") && args.includes("--concurrency-limit"));
  expect(testCacheCalls.length).toBeGreaterThanOrEqual(1);
  const firstLimitIndex = testCacheCalls[0]!.args.indexOf("--concurrency-limit");
  expect(Number(testCacheCalls[0]!.args[firstLimitIndex + 1])).toBe(3);

  const groupTmps = [...parallel.stdout.matchAll(/SERVER_GROUP_TMP=(.+)/g)].map((match) =>
    match[1]!.trim(),
  );
  expect(groupTmps).toHaveLength(3);
  expect(new Set(groupTmps).size).toBe(3);
  const stepTmps = new Set(groupTmps.map((dir) => NodePath.dirname(dir)));
  expect(stepTmps.size).toBe(1);
  const [stepTmp] = [...stepTmps];
  const hostPlatform: NodeJS.Platform = isLinuxHost ? "linux" : isWindowsHost ? "win32" : "darwin";
  expect(NodePath.dirname(stepTmp!)).toBe(selectTestTempBase(hostPlatform));
  for (const dir of groupTmps) expect(NodeFS.existsSync(dir)).toBe(false);
  expect(NodeFS.existsSync(stepTmp!)).toBe(false);

  // Lowering concurrency changes serverChains (3 -> 1) and task dependsOn, yet every group replays from cache.
  const serial = project.run("", "", project.source, ["--concurrency", "1"]);
  expect(serial.status, serial.stdout + serial.stderr).toBe(0);
  expect(serial.stdout).toContain("pass  test (3 files)");
  expect(serial.stdout.match(/cache hit, replaying/g)).toHaveLength(3);
});

it("sizes serverGroups slots and concurrency-limit by actual apps/server group count rather than file count", () => {
  using project = launcherFixture();
  project.write("pnpm-workspace.yaml", "packages:\n  - packages/*\n  - apps/*\n");
  project.write(
    "apps/server/package.json",
    JSON.stringify({ name: "@t3tools/server", scripts: { test: "vp test run" } }) + "\n",
  );
  project.commit("add server package");

  // These four names all hash to non-zero mod CHANGED_TEST_GROUP_SIZE (4), so they form 1 group.
  for (const file of [
    "apps/server/g0.test.ts",
    "apps/server/g1.test.ts",
    "apps/server/g2.test.ts",
    "apps/server/g3.test.ts",
  ]) {
    project.write(
      file,
      `import { expect, it } from "vite-plus/test";
      it("passes", () => expect(1).toBe(1));\n`,
    );
  }

  const result = project.run("", "", project.source, ["--concurrency", "14"]);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test (4 files)");

  const testCacheCalls = project
    .calls()
    .filter(({ args }) => args.includes("test-cache") && args.includes("--concurrency-limit"));
  expect(testCacheCalls.length).toBeGreaterThanOrEqual(1);
  const limitIndex = testCacheCalls[0]!.args.indexOf("--concurrency-limit");
  expect(Number(testCacheCalls[0]!.args[limitIndex + 1])).toBe(1);
});

it("reuses passes in another worktree with the same inputs and tracked environment, at another worker count", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { execSync } from "node:child_process";
     import { readFileSync } from "node:fs";
     import { isAbsolute } from "node:path";
     import { it, expect } from "vite-plus/test";
     it("reads a fixture in a clean environment", () => {
       expect(readFileSync("input.txt", "utf8")).toBe("pass");
       expect(process.env.INVOCATION_ID).toBeUndefined();
       expect(process.env.PLAYWRIGHT_CACHE_FIXTURE).toBe("present");
       expect(isAbsolute(process.env.PWD ?? "")).toBe(true);
       expect(execSync("fixture-tool", { cwd: "packages", encoding: "utf8" }).trim()).toBe("tool");
       expect(process.env.HOME || process.env.USERPROFILE).toBeTruthy();
     });
    `,
  );
  project.write("input.txt", "pass");
  project.write("second.test.ts", `import { it } from "vite-plus/test"; it("passes", () => {});`);
  project.write("node_modules/.bin/fixture-tool", "#!/bin/sh\necho tool\n");
  NodeFS.chmodSync(NodePath.join(project.root, "node_modules/.bin/fixture-tool"), 0o755);
  project.write("node_modules/.bin/fixture-tool.cmd", "@echo tool\r\n");

  const passthrough = { INVOCATION_ID: "first", PLAYWRIGHT_CACHE_FIXTURE: "present", TZ: "UTC" };
  const files = ["fixture.test.ts", "second.test.ts", "input.txt"];
  project.write(
    "node_modules/.modules.yaml",
    JSON.stringify({ layoutVersion: 5, prunedAt: "first" }),
  );
  const firstCheckout = project.checkout(files);
  // Two workers here (7 preceding steps + 2 test slots under --concurrency 9) and one in the retry;
  // pass each checkout as PWD, which PowerShell leaves unset.
  const first = project.run(
    "",
    "",
    project.source,
    ["--concurrency", "9"],
    { ...passthrough, PWD: firstCheckout },
    firstCheckout,
  );
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("pass  test (2 files)");
  expect(project.testWorkers(firstCheckout)).toEqual(["2"]);

  project.write(
    "node_modules/.modules.yaml",
    JSON.stringify({ layoutVersion: 5, prunedAt: "second" }),
  );
  const retryCheckout = project.checkout(files);
  const repeat = project.run(
    "",
    "",
    project.source,
    ["--concurrency", "1"],
    { ...passthrough, INVOCATION_ID: "retry", PWD: retryCheckout },
    retryCheckout,
  );
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("pass  test (2 files)");
  expect(repeat.stdout).toContain("cache hit, replaying");
  expect(project.testWorkers(retryCheckout)).toEqual(["1"]);
  expect(NodeFS.readdirSync(NodePath.join(project.root, ".git/t3-check-changed/tests"))).toEqual([
    expect.stringMatching(/^[0-9a-f]{64}\.0$/),
  ]);
});

it("skips a test by the host capabilities the run probes, which key its cached result", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
    import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
    it.skipIf(!symlinksSupported)("needs symlinks", () => { throw new Error("ran with symlinks"); });`,
  );
  // The run's probe finds no symlinks. The test skips by that even where its own probe, or a value
  // an outer run passed down, would find them, so the skip is cached under the right key.
  NodeFS.writeFileSync(
    project.capabilities,
    JSON.stringify({ symlinks: false, ipv6Loopback: true }),
  );
  const first = project.run("", "", undefined, [], {
    T3_TEST_HOST_CAPABILITIES: JSON.stringify({ symlinks: true, ipv6Loopback: true }),
  });
  expect(first.status, first.stdout + first.stderr).toBe(0);
  NodeFS.writeFileSync(
    project.capabilities,
    JSON.stringify({ symlinks: true, ipv6Loopback: true }),
  );
  // A malformed value an outer run passed down never reaches the run's own probe either.
  const next = project.run("", "", undefined, [], { T3_TEST_HOST_CAPABILITIES: "invalid" });
  expect(next.status, next.stdout + next.stderr).toBe(1);
  expect(next.stdout).toContain("ran with symlinks");
});

// workingTree runs Git with this process's environment, which a hook can point at another repository.
function isolateGit() {
  for (const name of Object.keys(process.env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);
  }
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("GIT_")) vi.stubEnv(name, value);
  }
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

const stateChangesWithMode = (
  kind: string,
  mode: string,
  fileMode: boolean,
  name: string,
  from = 0o755,
) =>
  Effect.gen(function* () {
    isolateGit();
    const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
    const { git, root, write } = project;
    const tool = NodePath.join(root, name);
    const commit = (file = name) => {
      git("add", file);
      git("commit", "-m", "tool");
    };
    write(".gitignore", ".env*\n");
    commit(".gitignore");
    if (kind === "case-folded untracked") {
      write(name.toLowerCase(), "#!/bin/sh\necho other\n");
      commit(name.toLowerCase());
      git("config", "core.ignoreCase", "true");
    }
    write(name, "#!/bin/sh\necho tool\n");
    if (kind === "plain tracked") commit();
    if (kind === "symlink placeholder") {
      // Git checks a symlink out as a file holding its target where core.symlinks is false.
      git("config", "core.symlinks", "false");
      const blob = git("hash-object", "-w", name);
      git("update-index", "--add", "--cacheinfo", `120000,${blob},${name}`);
      commit();
    }
    if (kind.endsWith("embedded repository")) {
      const nested = NodePath.join(root, name.split("/")[0]!);
      for (const args of [["init"], ["add", "."], ["commit", "--allow-empty", "-m", "nested"]]) {
        git("-C", nested, ...args);
      }
    }
    NodeFS.chmodSync(tool, from);
    if (kind === "tracked") commit();
    git("config", "core.fileMode", String(fileMode));
    const objects = NodePath.join(root, ".git", "checked-objects");
    NodeFS.mkdirSync(objects);
    const state = Effect.suspend(() =>
      checkoutState({ root, objects, tree: workingTree(root, objects) }),
    ).pipe(Effect.provide(NodeServices.layer));
    const before = yield* state;
    expect(yield* state).toBe(before);
    NodeFS.chmodSync(tool, mode);
    expect(yield* state).not.toBe(before);
  });

// A rebase that leaves a group's inputs alone moves HEAD, so the state keys on the tree instead.
it.effect("keys the checkout state on the checked tree's link targets, not on its commit", () =>
  Effect.gen(function* () {
    isolateGit();
    const project = yield* Effect.acquireDisposable(Effect.sync(() => fixture({})));
    const { git, root, write } = project;
    // Git checks a symlink out as a file holding its target where core.symlinks is false.
    git("config", "core.symlinks", "false");
    write("link", "first-target");
    const blob = git("hash-object", "-w", "link");
    git("update-index", "--add", "--cacheinfo", `120000,${blob},link`);
    git("commit", "-m", "link");
    const objects = NodePath.join(root, ".git", "checked-objects");
    NodeFS.mkdirSync(objects);
    const state = Effect.suspend(() =>
      checkoutState({ root, objects, tree: workingTree(root, objects) }),
    ).pipe(Effect.provide(NodeServices.layer));
    const before = yield* state;
    git("commit", "--allow-empty", "-m", "same tree");
    expect(yield* state).toBe(before);
    write("link", "second-target");
    expect(yield* state).not.toBe(before);
  }),
);

// Git for Windows records no executable bit.
describe.skipIf(isWindowsHost)("checkoutState", () => {
  it.effect.each([
    ["tracked", "644", true, "tool.sh"],
    ["tracked", "644", false, "tool.sh"],
    ["tracked", "744", true, "tool.sh"],
    ["plain tracked", "744", false, "tool.sh"],
    ["untracked", "644", false, "tool.sh"],
    ["untracked", "644", false, 'tool"one.sh'],
    ["ignored", "644", true, ".env.tool"],
    ["ignored", "655", true, ".env.tool"],
    ["symlink placeholder", "744", true, "tool.sh"],
    ["ignored embedded repository", "744", true, ".env.nested/tool.sh"],
    ["untracked embedded repository", "744", true, "nested/tool.sh"],
    // Git never lists a file named .git, which only a walk into the repository finds.
    ["untracked embedded repository", "744", true, "nested/fixture/.git"],
  ] as const)(
    "keys the checkout state on a %s file changing from mode 755 to %s, with core.fileMode %s (%s)",
    ([kind, mode, fileMode, name]) => stateChangesWithMode(kind, mode, fileMode, name),
  );

  // A runner in the file's group may run it though its owner may not.
  it.effect(
    "keys the checkout state on a file only its group may run changing from mode 654 to 644",
    () => stateChangesWithMode("tracked", "644", true, "tool.sh", 0o654),
  );

  // Only a disk that tells case apart holds both names.
  it.effect.runIf(isLinuxHost)(
    "keys the checkout state on an untracked file whose name differs in case from a tracked one changing mode",
    () => stateChangesWithMode("case-folded untracked", "744", true, "Tool.sh"),
  );
});

// Where core.fileMode is false, Git sees no mode change, so only the checkout state reruns the test.
it.skipIf(isWindowsHost)(
  "reruns a test after a tracked file it runs changes mode where Git ignores modes",
  () => {
    using project = launcherFixture();
    const tool = NodePath.join(project.root, "tool.sh");
    project.write("tool.sh", "#!/bin/sh\necho tool\n");
    project.git("add", "tool.sh");
    project.git("commit", "-m", "tool");
    NodeFS.chmodSync(tool, 0o755);
    project.git("config", "core.fileMode", "false");
    project.write(
      "fixture.test.ts",
      `import { execFileSync } from "node:child_process";
      import { statSync } from "node:fs";
      import { it, expect } from "vite-plus/test";
      it("runs the tool", () => {
        expect(statSync("tool.sh").mode & 0o111).toBe(0o111);
        expect(execFileSync("./tool.sh", { encoding: "utf8" })).toBe("tool\\n");
      });`,
    );
    const first = project.run();
    expect(first.status, first.stdout + first.stderr).toBe(0);
    NodeFS.chmodSync(tool, 0o744);
    const next = project.run();
    expect(next.status, next.stdout + next.stderr).toBe(1);
    expect(next.stdout).toContain("FAIL  test");
  },
);

// The push gate records the tree a commit of the checkout would hold under Git's own settings.
it("checks a test that a negated ignore rule keeps where Git ignores case", () => {
  using project = launcherFixture();
  const ignore = NodePath.join(project.root, ".gitignore");
  project.write(
    ".gitignore",
    `${NodeFS.readFileSync(ignore, "utf8")}keep*.test.ts\n!Keep.test.ts\n`,
  );
  project.git("add", ".gitignore");
  project.git("commit", "-m", "ignore");
  project.git("config", "core.ignoreCase", "true");
  project.write(
    "keep.test.ts",
    `import { it } from "vite-plus/test";\nit("fails", () => {\n  throw new Error("ran");\n});\n`,
  );
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("FAIL  test");
});

it.skipIf(isWindowsHost)("replays a test after an executable it does not read changes", () => {
  using project = launcherFixture();
  for (const name of ["a.sh", "b.sh"]) {
    project.write(name, "#!/bin/sh\n");
    NodeFS.chmodSync(NodePath.join(project.root, name), 0o755);
  }
  project.git("add", "a.sh", "b.sh");
  project.git("commit", "-m", "tools");
  project.write(
    "fixture.test.ts",
    `import { it, expect } from "vite-plus/test";
    it("passes", () => expect(1).toBe(1));`,
  );
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  project.write("b.sh", "#!/bin/sh\necho changed\n");
  const next = project.run();
  expect(next.status, next.stdout + next.stderr).toBe(0);
  expect(next.stdout).toContain("cache hit, replaying");
});

it("fingerprints environment reads reported by the cooperative Vite+ client, without its cache path", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { createRequire } from "node:module";
    import { it, expect } from "vite-plus/test";
    it("reads a tool input", () => {
      expect(process.env.COOPERATIVE_FIXTURE).toBeUndefined();
      expect(process.env.VITE_CACHE_PATH).toBeUndefined();
      const runner = createRequire(import.meta.url)(process.env.VP_RUN_NODE_CLIENT_PATH).load();
      expect(runner.getEnv("COOPERATIVE_FIXTURE")).toBe("first");
    });`,
  );
  const run = (value: string) =>
    project.run("", "", project.source, [], { COOPERATIVE_FIXTURE: value });
  const first = run("first");
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const changed = run("changed");
  expect(changed.status, changed.stdout + changed.stderr).toBe(1);
  expect(changed.stdout).toContain("FAIL  test");
});

it("runs tests without the user's global Git config, as CI does", () => {
  using project = launcherFixture();
  const home = NodePath.dirname(project.capabilities);
  NodeFS.writeFileSync(NodePath.join(home, ".gitconfig"), "[user]\n\tname = Leaked\n");
  project.write(
    "fixture.test.ts",
    `import { spawnSync } from "node:child_process";
    import { it, expect } from "vite-plus/test";
    it("reads no global Git config", () => {
      const name = spawnSync("git", ["config", "--global", "user.name"], { encoding: "utf8" });
      expect(name.stdout).toBe("");
    });`,
  );
  // Vite+ keeps its Node runtimes in the XDG data folder below HOME, so an empty home downloads one.
  const run = project.run("", "", project.source, [], {
    HOME: home,
    XDG_DATA_HOME: env.XDG_DATA_HOME ?? NodePath.join(NodeOS.homedir(), ".local", "share"),
    XDG_CACHE_HOME: env.XDG_CACHE_HOME ?? NodePath.join(NodeOS.homedir(), ".cache"),
  });
  expect(run.status, run.stdout + run.stderr).toBe(0);
});

it("invalidates a replay when a file read by the test changes", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { readFileSync } from "node:fs";
    import { it, expect } from "vite-plus/test";
    it("reads a fixture", () => expect(readFileSync("input.txt", "utf8")).toBe("pass"));`,
  );
  project.write("input.txt", "pass");
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  project.write("input.txt", "changed");
  const changed = project.run();
  expect(changed.status, changed.stdout + changed.stderr).toBe(1);
  expect(changed.stdout).toContain("FAIL  test (1 files)");
  expect(changed.stdout).toContain("expected 'changed' to be 'pass'");
});

it("resumes completed test tasks after another group fails", () => {
  using project = launcherFixture();
  const testImport = `import { writeFileSync } from "node:fs"; import { it } from "vite-plus/test";`;
  const quickRan = NodePath.join(project.root, "node_modules", "quick.ran");
  const retried = NodePath.join(project.root, "node_modules", "retry.ran");
  project.write(
    "a-quick.test.ts",
    `${testImport} it("quick", () => writeFileSync(${JSON.stringify(quickRan)}, "ran"));`,
  );
  const failing = "packages/example/z-failing.test.ts";
  NodeFS.mkdirSync(NodePath.join(project.root, "packages/example/node_modules"));
  project.write(
    failing,
    `${testImport} it("fails", () => { throw new Error("fixture failure"); });`,
  );
  const args = ["--concurrency", "1"];
  const first = project.run("", "", project.source, args);
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(NodeFS.readFileSync(quickRan, "utf8")).toBe("ran");
  expect(first.stdout).toContain("fixture failure");
  expect(first.stdout).toContain("FAIL  test (2 files)");

  NodeFS.unlinkSync(quickRan);
  project.write(
    failing,
    `${testImport} it("passes", () => writeFileSync(${JSON.stringify(retried)}, "ran"));`,
  );
  const repeat = project.run("", "", project.source, args);
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toMatch(/a-quick\.test\.ts.*cache hit, replaying/);
  expect(NodeFS.existsSync(quickRan)).toBe(false);
  expect(NodeFS.readFileSync(retried, "utf8")).toBe("ran");
});

it("keeps test results when a concurrent check writes generated inputs", () => {
  using project = launcherFixture();
  const generated = "packages/example/.generated/types.d.ts";
  project.write(generated, "export {};\n");
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
     it("passes", () => {});`,
  );
  const first = project.run("", "test-cache", generated);
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(first.stdout).toContain("pass  test (1 files)");

  const repeat = project.run("");
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("cache hit, replaying");
});

it("discards test results when an ignored runtime input changes", () => {
  using project = launcherFixture();
  project.write(".env.local", "MODE=test\n");
  project.write(
    "fixture.test.ts",
    `import { readFileSync } from "node:fs";
     import { it, expect } from "vite-plus/test";
     it("reads an ignored environment file", () => {
       expect(readFileSync(".env.local", "utf8")).toContain("MODE=test");
     });`,
  );

  const first = project.run("", "test-cache", ".env.local");
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(first.stdout).toContain("FAIL  test (1 files)");
  const repeat = project.run();
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("pass  test (1 files)");
  expect(repeat.stdout).not.toContain("cache hit, replaying");
  expect(summaryOf(first.stdout)).toContain("test results discarded");
  expect(summaryOf(first.stdout)).toContain(".env.local (ignored input)");
});

// knip and a mobile test load Metro's config while the tests run, and loading it writes the generated
// modules, ignored inputs of the tests, which a new checkout does not hold yet.
it("passes the tests of a new checkout while a config that writes their inputs loads", () => {
  using project = launcherFixture();
  const config = "apps/mobile/metro.config.js";
  project.write("apps/mobile/package.json", '{ "type": "commonjs" }\n');
  project.write(
    config,
    `const fs = require("node:fs");
    const path = require("node:path");
    const file = path.join(__dirname, ".generated", "stream", "index.js");
    const contents = "module.exports = 'stream';\\n";
    module.exports = (async () => {
      if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === contents) return {};
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, contents);
      return {};
    })();`,
  );
  project.commit("mobile config");
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";\nit("passes", () => {});\n`,
  );

  const result = project.run("", "", project.source, [], { TEST_STEP_LOADS: config });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass  test (1 files)");
});

it.skipIf(isWindowsHost)(
  "discards test results when an ignored executable changes mode during the test step",
  () => {
    using project = launcherFixture();
    const tool = ".env.tool";
    project.write(tool, "#!/bin/sh\n");
    NodeFS.chmodSync(NodePath.join(project.root, tool), 0o755);
    project.write(
      "fixture.test.ts",
      `import { chmodSync } from "node:fs";
       import { it } from "vite-plus/test";
       it("changes a tool's mode", () => chmodSync(${JSON.stringify(tool)}, 0o644));`,
    );

    const result = project.run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(summaryOf(result.stdout)).toContain("the checkout's file modes or untracked names");
  },
);

it("passes kept provider variables to every test", () => {
  using project = launcherFixture();
  project.write(
    "fixture.test.ts",
    `import { it, expect } from "vite-plus/test";
     it("reads a provider variable", () => expect(process.env.ANTHROPIC_FIXTURE).toBe("kept"));`,
  );
  const result = project.run("", "", project.source, [], {
    T3CODE_TEST_KEEP_PROVIDER_ENV: "1",
    ANTHROPIC_FIXTURE: "kept",
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
});

it("discards test results recorded while HEAD moved, and replays them at a commit that leaves their inputs alone", () => {
  using project = launcherFixture();
  project.write("fixture.test.ts", `import { it } from "vite-plus/test"; it("passes", () => {});`);

  const first = project.run("", "", project.source, [], { MOVE_HEAD: "1" });
  expect(first.status, first.stdout + first.stderr).toBe(1);
  expect(first.stdout).toContain("FAIL  test (1 files)");
  expect(summaryOf(first.stdout)).toContain("HEAD, which moved from");
  const repeat = project.run();
  expect(repeat.status, repeat.stdout + repeat.stderr).toBe(0);
  expect(repeat.stdout).toContain("pass  test (1 files)");
  expect(repeat.stdout).not.toContain("cache hit, replaying");
  // As a rebase onto a commit that changed a file the test does not read.
  project.write(project.source, "export const value = 2;\n");
  project.git("add", project.source);
  project.git("commit", "-m", "unread change");
  const rebased = project.run();
  expect(rebased.status, rebased.stdout + rebased.stderr).toBe(0);
  expect(rebased.stdout).toContain("cache hit, replaying");
});

// Each case reads the checkout's Git from a test, with `root` the checkout and `other` a folder
// outside it.
it.each([
  ["opens the checkout", `git(root, "rev-parse", "HEAD")`],
  ["clones the checkout", `git(other, "clone", "-q", root, "copy")`],
  [
    "clones the checkout relatively from a deleted temp folder",
    `git(other, "clone", "-q", relative(other, root), "copy")`,
  ],
  ["aims --git-dir at the checkout", `git(other, "--git-dir=" + join(root, ".git"), "log", "-1")`],
  [
    "overwrites GIT_TRACE2_EVENT while reading the checkout",
    `execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, stdio: "pipe", env: { ...process.env, GIT_TRACE2_EVENT: join(other, "progress.jsonl") } })`,
  ],
  [
    "sets a C-quoted GIT_ALTERNATE_OBJECT_DIRECTORIES pointing at the checkout",
    `git(other, "init", "-q"); execFileSync("git", ["rev-parse", "--git-dir"], { cwd: other, stdio: "pipe", env: { ...process.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(root, ".git", "objects")) } })`,
  ],
])("reruns a test group that %s after a commit that leaves its files alone", (_, read) => {
  using project = cachedGroupFixture();
  const ran = NodePath.join(project.root, "node_modules", "git-reader.ran");
  project.write(
    "fixture.test.ts",
    `import { execFileSync } from "node:child_process";
    import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join, relative } from "node:path";
    import { it } from "vite-plus/test";
    const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
    it("reads the checkout's Git", () => {
      const root = import.meta.dirname;
      const other = realpathSync(mkdtempSync(join(tmpdir(), "reader-")));
      try {
        ${read};
        writeFileSync(${JSON.stringify(ran)}, "ran");
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });`,
  );
  const first = project.runCachedGroup("fixture.test.ts", project.head());
  expect(first.status, first.stdout + first.stderr).toBe(0);
  expect(NodeFS.readFileSync(ran, "utf8")).toBe("ran");
  NodeFS.unlinkSync(ran);
  project.write(project.source, "export const value = 2;\n");
  project.git("add", project.source);
  project.git("commit", "-m", "unread change");
  const next = project.runCachedGroup("fixture.test.ts", project.head());
  expect(next.status, next.stdout + next.stderr).toBe(0);
  expect(NodeFS.readFileSync(ran, "utf8")).toBe("ran");
  expect(next.stdout).not.toContain("cache hit, replaying");
});

it("reports failures from every selected test group", () => {
  using project = launcherFixture();
  const metricsFile = NodePath.join(project.root, ".git", "test-metrics.json");
  for (const [file, name] of [
    ["a.test.ts", "root failure"],
    ["packages/example/b.test.ts", "package failure"],
  ] as const) {
    project.write(
      file,
      `import { it } from "vite-plus/test";
       it(${JSON.stringify(name)}, () => { throw new Error(${JSON.stringify(name)}); });`,
    );
  }
  const result = project.run("", "", project.source, [], {
    CHECK_CHANGED_METRICS_FILE: metricsFile,
  });
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("FAIL  test (2 files)");
  expect(result.stdout).toContain("Error: root failure");
  expect(result.stdout).toContain("Error: package failure");
  expect(JSON.parse(NodeFS.readFileSync(metricsFile, "utf8")).failedSteps).toEqual([
    {
      name: "test (2 files)",
      outcome: "FAIL",
      failedTests: [
        { file: "a.test.ts", name: "root failure" },
        { file: "packages/example/b.test.ts", name: "package failure" },
      ],
    },
  ]);
  // Piped output, as a log gets it, carries no color codes, from cached and uncached groups alike.
  expect(result.stdout).not.toContain("\u001b[");
});

it("rejects a package support range without a development pin", () => {
  using project = launcherFixture();
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", engines: { node: `>=${process.versions.node}` } }),
  );
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain(
    `packages/example: set devEngines.runtime to node ${process.versions.node}`,
  );
  expect(project.calls()).toEqual([]);
});

it("passes uncached when a check rewrites a generated file, while caching when a check writes .astro outputs", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  // Generating Astro's derived .astro/*.d.ts during a check (as `astro check` does in a fresh
  // worktree) must not disable pass caching.
  const astroResult = project.run("", "lint", "apps/marketing/.astro/types.d.ts");
  expect(astroResult.status, astroResult.stdout + astroResult.stderr).toBe(0);
  expect(astroResult.stdout).not.toContain(
    "pass not cached: generated files changed during the run",
  );
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(true);

  NodeFS.rmSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json"), {
    force: true,
  });
  project.write("packages/example/.generated/types.d.ts", "export {};\n");
  const result = project.run("", "lint", "packages/example/.generated/types.d.ts");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("pass not cached: generated files changed during the run");
  expect(result.stdout).toContain("packages/example/.generated/types.d.ts");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("fails a reused pass when its test step rewrites a generated file", () => {
  using project = launcherFixture();
  const generated = "packages/example/.generated/types.d.ts";
  project.write(project.source, "export const value = 2;\n");
  project.write(generated, "export {};\n");
  project.write(
    "fixture.test.ts",
    `import { it, expect } from "vite-plus/test";
    it("passes", () => expect(1).toBe(1));`,
  );
  const first = project.run();
  expect(first.status, first.stdout + first.stderr).toBe(0);
  const next = project.run("", "test-cache", generated);
  expect(next.status, next.stdout + next.stderr).toBe(1);
  expect(next.stdout).toContain(
    "generated files changed while the previous run's pass was checked",
  );
  expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(1);
});

it("stops before any check when the lockfile does not install", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const result = project.run("install --frozen-lockfile");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain("check:changed could not install pnpm-lock.yaml");
  expect(project.calls().map(({ args }) => args[0])).toEqual(["install"]);
});

const webPlaywright = "apps/web/node_modules/playwright/cli.js";
const serverPlaywright = "apps/server/node_modules/playwright-core/cli.js";

it.each([
  ["web browser tests", ["apps/web/src/view.browser.test.tsx"], [webPlaywright]],
  ["the render budget", ["apps/web/src/view.tsx"], [webPlaywright]],
  ["server browser tests", ["apps/server/src/preview.browser.test.ts"], [serverPlaywright]],
  [
    "web and server browser tests",
    [
      "apps/web/src/view.browser.test.tsx",
      "apps/server/src/page.browser.test.ts",
      "apps/server/src/preview.browser.test.ts",
    ],
    [webPlaywright, serverPlaywright],
  ],
] as const)("installs Chromium before %s and runs none without it", (_, changed, installers) => {
  using project = launcherFixture();
  for (const file of changed) project.write(file, "export {};\n");
  const failingInstaller = installers.at(-1);
  const result = project.run(`exec node ${failingInstaller} install`);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain(
    `check:changed could not install Chromium with ${failingInstaller}`,
  );
  expect(
    project
      .calls()
      .map(({ args }) => args.join(" "))
      .toSorted(),
  ).toEqual(
    [
      ...installers.map((cli) => `exec node ${cli} install --only-shell chromium`),
      "install --frozen-lockfile --prefer-offline",
    ].toSorted(),
  );
});

it.each([
  ["unused patches", "install --lockfile-only"],
  ["third-party licenses", "run licenses:check"],
  ["lint", "lint"],
])("reports a failing %s step with its output", (step, failing) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(failing);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[1] === "--lockfile-only");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  const command = failing.split(" ")[0];
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${command}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${command}`);
  expect(result.stdout).toContain(`FAIL  ${step}`);
  if (step === "lint") {
    expect(result.stdout).toContain("pass  unused patches");
    expect(result.stdout).toContain("pass  third-party licenses");
  }
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("writes CHECK_CHANGED_METRICS_FILE on pass and fail, excludes slot wait from cached summary, clears child env, and cleans up temp files on error", async () => {
  using project = launcherFixture();
  const metricsRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-check-metrics-test-"));
  try {
    project.write(project.source, "export const value = 2;\n");

    // Hold the sole budget slot until check:changed announces waiting, then release it so the run
    // records a real non-zero slotWaitMs and logs `slot wait:` in live output without caching it.
    const budgetDir = project.budgetDir;
    NodeFS.mkdirSync(budgetDir, { recursive: true });
    const slotDb = new NodeSqlite.DatabaseSync(NodePath.join(budgetDir, "slot-0.sqlite"));
    slotDb.exec("BEGIN EXCLUSIVE;");
    const firstMetrics = NodePath.join(metricsRoot, "nested", "first.json");
    let firstStdout = "";
    let firstStderr = "";
    let firstStatus: number | null = null;
    try {
      const child = project.spawn(["--concurrency", "1"], {
        CHECK_CHANGED_METRICS_FILE: firstMetrics,
      });
      child.stdout.on("data", (chunk: Buffer) => {
        firstStdout += chunk.toString("utf8");
        if (slotDb.isOpen && firstStdout.includes("hold every slot")) slotDb.close();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        firstStderr += chunk.toString("utf8");
      });
      firstStatus = await new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      });
    } finally {
      if (slotDb.isOpen) slotDb.close();
    }
    expect(firstStatus, firstStdout + firstStderr).toBe(0);
    expect(firstStdout).toMatch(/^\s+slot wait: \d+\.\ds$/m);
    const firstPayload = JSON.parse(NodeFS.readFileSync(firstMetrics, "utf8")) as {
      schema: number;
      slotWaitMs: number;
    };
    expect(firstPayload.schema).toBe(1);
    expect(firstPayload.slotWaitMs).toBeGreaterThanOrEqual(50);
    expect(
      project.settings().every((settings) => !("CHECK_CHANGED_METRICS_FILE" in settings)),
    ).toBe(true);

    // Cached summary must never contain ephemeral `slot wait:` lines.
    const cached = JSON.parse(
      NodeFS.readFileSync(
        NodePath.join(project.root, "node_modules/.cache/check-changed.json"),
        "utf8",
      ),
    ) as { key: string; summary: Array<string> };
    expect(cached.summary[0]).toBe("check:changed summary");
    expect(cached.summary.some((line) => line.includes("slot wait:"))).toBe(false);

    // Varying CHECK_CHANGED_METRICS_FILE must not bust the check:changed cache, and replay prints no slot wait.
    const secondMetrics = NodePath.join(metricsRoot, "second.json");
    const second = project.run("", "", project.source, ["--concurrency", "1"], {
      CHECK_CHANGED_METRICS_FILE: secondMetrics,
    });
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain("Checks passed with the previous run's summary.");
    expect(second.stdout).not.toContain("slot wait:");
    expect(project.calls().filter(({ args }) => args[0] === "lint")).toHaveLength(1);
    expect(JSON.parse(NodeFS.readFileSync(secondMetrics, "utf8"))).toEqual({
      schema: 1,
      slotWaitMs: 0,
      failedSteps: [],
      checkMode: "full",
    });

    // Failing runs still emit metrics, naming the steps that failed for the landing turn's back-off.
    project.write(project.source, "export const value = 3;\n");
    const failedMetrics = NodePath.join(metricsRoot, "failed.json");
    const failed = project.run("lint", "", project.source, [], {
      CHECK_CHANGED_METRICS_FILE: failedMetrics,
    });
    expect(failed.status, failed.stdout + failed.stderr).toBe(1);
    expect(JSON.parse(NodeFS.readFileSync(failedMetrics, "utf8"))).toEqual({
      schema: 1,
      slotWaitMs: 0,
      failedSteps: [{ name: "lint", outcome: "FAIL" }],
      checkMode: "full",
    });

    // When rename fails (destination is an existing directory), warn without failing and remove the *.tmp file.
    const existingDir = NodePath.join(metricsRoot, "existing-dir");
    NodeFS.mkdirSync(existingDir);
    const unwritable = project.run("", "", project.source, [], {
      CHECK_CHANGED_METRICS_FILE: existingDir,
    });
    expect(unwritable.status, unwritable.stdout + unwritable.stderr).toBe(0);
    expect(unwritable.stdout + unwritable.stderr).toContain("could not write metrics");
    expect(NodeFS.readdirSync(metricsRoot).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  } finally {
    removeDir(metricsRoot);
  }
});

it("removePathWithoutFollowingLinks unlinks symlinks/junctions with Windows EISDIR fallback without touching link targets", () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-remove-link-"));
  try {
    const sharedStore = NodePath.join(root, "shared-store");
    NodeFS.mkdirSync(sharedStore, { recursive: true });
    const storeFile = NodePath.join(sharedStore, "index.js");
    NodeFS.writeFileSync(storeFile, "export {};\n");

    // Direct symlink/junction removal preserves target contents.
    const directLink = NodePath.join(root, "vite-plus");
    NodeFS.symlinkSync(sharedStore, directLink, "junction");
    removePathWithoutFollowingLinks(directLink);
    expect(NodeFS.existsSync(directLink)).toBe(false);
    expect(NodeFS.existsSync(storeFile)).toBe(true);

    // Real directory containing a nested symlink/junction removes the tree without touching the target.
    const copiedDir = NodePath.join(root, "copied-dir");
    NodeFS.mkdirSync(copiedDir, { recursive: true });
    NodeFS.writeFileSync(NodePath.join(copiedDir, "local.txt"), "local");
    NodeFS.symlinkSync(sharedStore, NodePath.join(copiedDir, "nested-link"), "junction");
    removePathWithoutFollowingLinks(copiedDir);
    expect(NodeFS.existsSync(copiedDir)).toBe(false);
    expect(NodeFS.existsSync(storeFile)).toBe(true);

    // Regular file and missing path are handled cleanly.
    const regularFile = NodePath.join(root, "plain.txt");
    NodeFS.writeFileSync(regularFile, "plain");
    removePathWithoutFollowingLinks(regularFile);
    expect(NodeFS.existsSync(regularFile)).toBe(false);
    removePathWithoutFollowingLinks(NodePath.join(root, "does-not-exist"));

    // Simulated Windows EISDIR / EPERM on unlinkSync of a directory junction falls back to rmdirSync.
    for (const code of ["EISDIR", "EPERM"] as const) {
      const removedWithRmdir: Array<string> = [];
      removePathWithoutFollowingLinks("C:\\fake\\node_modules\\vite-plus", {
        lstatSync: (() => ({
          isSymbolicLink: () => true,
          isDirectory: () => false,
        })) as unknown as typeof NodeFS.lstatSync,
        readdirSync: (() => {
          throw new Error("must not traverse symlink target");
        }) as unknown as typeof NodeFS.readdirSync,
        unlinkSync: () => {
          throw Object.assign(new Error(code), { code });
        },
        rmdirSync: (path) => {
          removedWithRmdir.push(String(path));
        },
      });
      expect(removedWithRmdir).toEqual(["C:\\fake\\node_modules\\vite-plus"]);
    }
  } finally {
    removeDir(root);
  }
});

it("surfaces slow passing tests in check:changed summary across cached runs and stops test step when a static check fails", () => {
  using project = launcherFixture();
  const slowEntry = {
    file: "fixture.test.ts",
    name: "takes over 25 percent of timeout",
    durationMs: 3_000,
    timeoutMs: 10_000,
  };
  project.write(
    "fixture.test.ts",
    `import { it } from "vite-plus/test";
    it("emits a slow-test marker", () => {
      console.log(${JSON.stringify(`${SLOW_TEST_MARKER}${JSON.stringify(slowEntry)}`)});
    });`,
  );

  // When a static check fails, test step is stopped cleanly rather than running to completion.
  const failedStatic = project.run("lint", "", project.source, ["--concurrency", "1"]);
  expect(failedStatic.status, failedStatic.stdout + failedStatic.stderr).toBe(1);
  expect(failedStatic.stdout).toContain("FAIL  lint");
  expect(failedStatic.stdout).toContain("STOPPED  test (1 files)");
  expect(failedStatic.stdout).toContain("stopped after lint ended FAIL");
  expect(failedStatic.stdout).toContain(
    "STOPPED: a static check failed, so slow test steps were stopped.",
  );

  // When static checks pass, slow passing tests appear cleanly in the summary and raw markers are stripped.
  const firstPass = project.run("");
  expect(firstPass.status, firstPass.stdout + firstPass.stderr).toBe(0);
  expect(firstPass.stdout).toContain(
    "slow passing tests (>25% of timeout; test at a lower layer or make the case cheaper):",
  );
  expect(firstPass.stdout).toContain(
    "fixture.test.ts :: takes over 25 percent of timeout (3.00s / 10.00s, 30%)",
  );
  expect(firstPass.stdout).not.toContain(SLOW_TEST_MARKER);

  // Cached check:changed replay also preserves the slow passing tests summary.
  const cachedPass = project.run("");
  expect(cachedPass.status, cachedPass.stdout + cachedPass.stderr).toBe(0);
  expect(cachedPass.stdout).toContain("Checks passed with the previous run's summary.");
  expect(cachedPass.stdout).toContain(
    "fixture.test.ts :: takes over 25 percent of timeout (3.00s / 10.00s, 30%)",
  );

  // Deleting the check:changed pass-cache marker forces a fresh run whose test group replays from vp test-cache.
  NodeFS.rmSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json"));
  const testCacheReplay = project.run("");
  expect(testCacheReplay.status, testCacheReplay.stdout + testCacheReplay.stderr).toBe(0);
  expect(testCacheReplay.stdout).toContain("cache hit, replaying");
  expect(testCacheReplay.stdout).toContain(
    "fixture.test.ts :: takes over 25 percent of timeout (3.00s / 10.00s, 30%)",
  );
  expect(testCacheReplay.stdout).not.toContain(SLOW_TEST_MARKER);
});

it("narrows runtime importer fan-out for provably erased type-only edits while retaining typecheck, colocated/source-reading tests, push gate receipt, and fail-open behavior", () => {
  using project = launcherFixture();
  const typesFile = "packages/example/types.ts";
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  project.write(
    "packages/example/types.test.ts",
    [
      'import { expect, it } from "vite-plus/test";',
      'import { version } from "./types.ts";',
      'it("runs colocated test", () => { expect(version).toBeGreaterThan(0); });',
      "",
    ].join("\n"),
  );
  project.write(
    "packages/example/consumer.ts",
    ['import { version } from "./types.ts";', "export const consumed = version;", ""].join("\n"),
  );
  project.write(
    "packages/example/consumer.test.ts",
    [
      'import { expect, it } from "vite-plus/test";',
      'import { consumed } from "./consumer.ts";',
      'it("runs importer sibling test", () => { expect(consumed).toBeGreaterThan(0); });',
      "",
    ].join("\n"),
  );
  project.write(
    "packages/example/source-reader.test.ts",
    [
      'import * as NodeFS from "node:fs";',
      'import { expect, it } from "vite-plus/test";',
      'it("reads changed source file directly", () => {',
      '  const source = NodeFS.readFileSync(new URL("./types.ts", import.meta.url), "utf8");',
      '  expect(source).toContain("LaunchInput");',
      "});",
      "",
    ].join("\n"),
  );
  project.commit("baseline");

  // Positive control: widening an interface property is provably erased at runtime.
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  const erasedRun = project.run("");
  expect(erasedRun.status, erasedRun.stdout + erasedRun.stderr).toBe(0);
  expect(erasedRun.stdout).toContain(
    "check:changed: skipping runtime importer fan-out for 1 provably erased type-only edit (typecheck, colocated, and source-reading tests kept): packages/example/types.ts",
  );
  expect(erasedRun.stdout).toContain("pass  typecheck example");
  expect(erasedRun.stdout).toContain("pass  test (2 files)");
  expect(erasedRun.stdout).toContain("push gate: recorded this pass for the working tree");

  // Negative control: a runtime value edit keeps full importer fan-out (including consumer.test.ts).
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 2;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  const runtimeRun = project.run("");
  expect(runtimeRun.status, runtimeRun.stdout + runtimeRun.stderr).toBe(0);
  expect(runtimeRun.stdout).not.toContain("skipping runtime importer fan-out");
  expect(runtimeRun.stdout).toContain("pass  typecheck example");
  expect(runtimeRun.stdout).toContain("pass  test (3 files)");
  expect(runtimeRun.stdout).toContain("push gate: recorded this pass for the working tree");

  // Negative control (fail open on pragma/uncertain change): adding a bundler pragma comment keeps full selection.
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = /* #__PURE__ */ buildTag();",
      "",
    ].join("\n"),
  );
  const pragmaRun = project.run("");
  expect(pragmaRun.status, pragmaRun.stdout + pragmaRun.stderr).toBe(0);
  expect(pragmaRun.stdout).not.toContain("skipping runtime importer fan-out");
  expect(pragmaRun.stdout).toContain("pass  test (3 files)");

  // Mixed committed erased edit + uncommitted runtime edit against baseline fails open to full fan-out.
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 1;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  project.commit("committed erased edit");
  project.write(
    typesFile,
    [
      "export interface LaunchInput {",
      "  readonly demandId?: string | null;",
      "}",
      "export const buildTag = () => 3;",
      "export const version = buildTag();",
      "",
    ].join("\n"),
  );
  const mixedRun = project.run("", "", project.source, [], {}, project.root, "HEAD~1");
  expect(mixedRun.status, mixedRun.stdout + mixedRun.stderr).toBe(0);
  expect(mixedRun.stdout).not.toContain("skipping runtime importer fan-out");
  expect(mixedRun.stdout).toContain("pass  test (3 files)");
});

it("refuses to run when an uncached test entry is missing, replaced by a directory, gitignored, or missing from hostUncachedTests", () => {
  using project = launcherFixture();
  const missingEntry = "apps/server/src/cli/uninstall.test.ts";
  const dirEntry = "apps/desktop/scripts/browser-secret-native.test.mjs";
  const hostEntry = "apps/server/src/cli/triage.test.ts";

  NodeFS.rmSync(NodePath.join(project.root, missingEntry));
  const missing = project.run();
  expect(missing.status, missing.stdout + missing.stderr).toBe(1);
  expect(missing.stdout + missing.stderr).toContain(missingEntry);
  expect(project.calls()).toEqual([]);

  project.write(missingEntry, "export {};\n");
  NodeFS.rmSync(NodePath.join(project.root, dirEntry));
  project.write(`${dirEntry}/case.test.mjs`, "export {};\n");
  const directory = project.run();
  expect(directory.status, directory.stdout + directory.stderr).toBe(1);
  expect(directory.stdout + directory.stderr).toContain(dirEntry);
  expect(project.calls()).toEqual([]);

  NodeFS.rmSync(NodePath.join(project.root, dirEntry), { recursive: true, force: true });
  project.write(dirEntry, "export {};\n");
  NodeFS.rmSync(NodePath.join(project.root, hostEntry));
  const missingHost = project.run();
  expect(missingHost.status, missingHost.stdout + missingHost.stderr).toBe(1);
  expect(missingHost.stdout + missingHost.stderr).toContain(hostEntry);
  expect(project.calls()).toEqual([]);

  project.write(hostEntry, "export {};\n");
  project.git("rm", "--cached", missingEntry);
  project.write(
    ".gitignore",
    `node_modules/\nrecords/\n.generated/\n.astro/\n.env*\n${missingEntry}\n`,
  );
  const ignored = project.run();
  expect(ignored.status, ignored.stdout + ignored.stderr).toBe(1);
  expect(ignored.stdout + ignored.stderr).toContain(missingEntry);
  expect(project.calls()).toEqual([]);
});
