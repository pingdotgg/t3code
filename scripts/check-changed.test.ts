// oxlint-disable effecttsgo/node-builtin-import -- runs the script with spawnSync against temp git repositories built synchronously
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import { expect } from "vite-plus/test";
import { afterAll, assert, describe, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import {
  changedInputCategories,
  compactStepOutput,
  gitLines,
  launchesChromium,
  runSteps,
  splitTests,
  type InputCategoryDigests,
  type Step,
} from "./check-changed.ts";
import { vitePlusCommand } from "./check-changed-command.ts";
import { decide, readWorkspace } from "../.github/scripts/ci-changes.cjs";
import { ChildProcessSpawner } from "effect/process";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

describe("check:changed", () => {
  it.effect(
    "keeps weighted steps within the budget, in order, and serial steps one at a time",
    () =>
      Effect.gen(function* () {
        const startedAt: Record<string, number> = {};
        let active = 0;
        let maxActive = 0;
        let serialActive = 0;
        let maxSerial = 0;
        const step = (
          name: string,
          options: { weight?: number; serial?: boolean } = {},
        ): Step<never> => {
          const slots = Math.min(options.weight ?? 1, 3);
          return {
            name,
            ...options,
            run: Effect.gen(function* () {
              startedAt[name] = (yield* Clock.currentTimeMillis) / 1000;
              active += slots;
              maxActive = Math.max(maxActive, active);
              if (options.serial) maxSerial = Math.max(maxSerial, ++serialActive);
              yield* Effect.sleep("1 second");
              active -= slots;
              if (options.serial) serialActive--;
              return { ok: true, output: "" };
            }),
          };
        };
        const fiber = yield* runSteps(
          [
            step("light 1"),
            // Above the budget, so it holds every slot rather than never starting.
            step("heavy", { weight: 5 }),
            step("pair", { weight: 2 }),
            step("light 2"),
            step("test 1", { serial: true }),
            step("test 2", { serial: true }),
          ],
          { concurrency: 3, timeoutSeconds: 60 },
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        const results = yield* Fiber.join(fiber);

        assert.deepStrictEqual(
          results.map((result) => result.outcome),
          ["pass", "pass", "pass", "pass", "pass", "pass"],
        );
        assert.strictEqual(maxActive, 3);
        // Lighter steps queued behind the heavy one never start ahead of it.
        assert.deepStrictEqual(startedAt, {
          "light 1": 0,
          heavy: 1,
          pair: 2,
          "light 2": 2,
          "test 1": 3,
          "test 2": 4,
        });
        assert.strictEqual(maxSerial, 1);
      }),
  );

  it.effect("interrupts a step at its timeout and reports TIMEOUT, apart from FAIL", () =>
    Effect.gen(function* () {
      let interrupted = false;
      const fiber = yield* runSteps(
        [
          {
            name: "hangs",
            run: Effect.never.pipe(
              Effect.onInterrupt(() => Effect.sync(() => (interrupted = true))),
            ),
          },
          { name: "fails", run: Effect.succeed({ ok: false, output: "error" }) },
          { name: "passes", run: Effect.succeed({ ok: true, output: "" }) },
        ],
        { concurrency: 3, timeoutSeconds: 10 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("9 seconds");
      assert.isFalse(interrupted);
      yield* TestClock.adjust("1 second");
      const results = yield* Fiber.join(fiber);

      assert.isTrue(interrupted);
      assert.deepStrictEqual(
        results.map(({ name, outcome, time }) => [name, outcome, time]),
        [
          ["hangs", "TIMEOUT", "killed after 10s"],
          ["fails", "FAIL", "0.0s"],
          ["passes", "pass", "0.0s"],
        ],
      );
    }),
  );

  it.effect("does not count step withLock wait time toward timeoutSeconds", () =>
    Effect.gen(function* () {
      const fiber = yield* runSteps(
        [
          {
            name: "waits on browser lock",
            withLock: (task) => Effect.sleep("25 seconds").pipe(Effect.andThen(task)),
            run: Effect.sleep("2 seconds").pipe(Effect.as({ ok: true, output: "" })),
          },
        ],
        { concurrency: 2, timeoutSeconds: 10 },
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      const results = yield* Fiber.join(fiber);
      assert.deepStrictEqual(results, [
        { name: "waits on browser lock", outcome: "pass", time: "2.0s" },
      ]);
    }),
  );

  it("splits node:test, Chromium-backed vitest, and pure unit vitest files", () => {
    assert.deepStrictEqual(
      splitTests([
        "apps/server/src/ws.test.ts",
        "apps/web/src/components/Sidebar.browser.test.tsx",
        "apps/server/src/preview/ServerBrowser.test.ts",
        ".github/scripts/ci-changes.test.cjs",
        ".github\\scripts\\thread-transfer-report.test.cjs",
        "scripts/check-changed.test.ts",
      ]),
      {
        browserTests: [
          "apps/web/src/components/Sidebar.browser.test.tsx",
          "apps/server/src/preview/ServerBrowser.test.ts",
        ],
        unitTests: ["apps/server/src/ws.test.ts", "scripts/check-changed.test.ts"],
        nodeTests: [
          ".github/scripts/ci-changes.test.cjs",
          ".github/scripts/thread-transfer-report.test.cjs",
        ],
      },
    );
  });

  it("identifies web browser tests and server Playwright tests that launch Chromium", () => {
    for (const file of [
      "apps/web/src/components/Sidebar.browser.test.tsx",
      "apps/web/src/lib/editor.browser.test.ts",
      "apps/server/src/preview/ServerBrowser.test.ts",
      "apps/server/src/preview/ServerBrowserContexts.test.ts",
      "apps/server/src/preview/ServerBrowserPage.test.ts",
    ]) {
      assert.isTrue(launchesChromium(file), file);
    }
    for (const file of [
      "apps/web/src/components/Sidebar.logic.test.ts",
      "apps/mobile/src/features/devices/device-stream.browser.test.ts",
      "apps/server/src/preview/Manager.test.ts",
      "scripts/check-changed.test.ts",
    ]) {
      assert.isFalse(launchesChromium(file), file);
    }
  });

  it("passes each test once when git and the sibling scan spell it with different separators", () => {
    assert.deepStrictEqual(
      splitTests([
        "scripts/check-changed.test.ts",
        NodePath.win32.join("scripts", "check-changed.test.ts"),
        ".github/scripts/ci-changes.test.cjs",
        NodePath.win32.join(".github", "scripts", "ci-changes.test.cjs"),
      ]),
      {
        browserTests: [],
        unitTests: ["scripts/check-changed.test.ts"],
        nodeTests: [".github/scripts/ci-changes.test.cjs"],
      },
    );
  });

  it.effect("fails instead of returning an empty file list when git exits nonzero", () => {
    const spawner = (exitCode: number) =>
      ChildProcessSpawner.make(() =>
        Effect.succeed(
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            exitStatus: Effect.succeed({
              _tag: "Exited",
              code: ChildProcessSpawner.ExitCode(exitCode),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: Sink.drain,
            stdout: Stream.encodeText(Stream.make(exitCode === 0 ? "a.ts\nb.ts\n" : "")),
            stderr: Stream.encodeText(
              Stream.make(exitCode === 0 ? "" : "fatal: index file corrupt"),
            ),
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    return Effect.gen(function* () {
      const listed = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(0)),
      );
      assert.deepStrictEqual(listed, ["a.ts", "b.ts"]);
      const error = yield* gitLines("/repo", ["ls-files"]).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner(128)),
        Effect.flip,
      );
      assert.strictEqual(
        error,
        "check:changed: git ls-files exited with 128: fatal: index file corrupt",
      );
    });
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

  it.each([
    "packages/shared/src/testing/providerEnv.ts",
    "packages/shared/src/testing/gitEnv.ts",
    "packages/shared/src/testing/gitRepositoryEnv.ts",
  ])("tests every package when the shared test setup file %s changes", (file) => {
    assert.strictEqual(decide([file], readWorkspace(), false).outputs.test_packages, "");
  });

  it("uses the Node Vite+ entry on Windows", () => {
    const [command, args] = vitePlusCommand(["lint"], "win32");
    assert.strictEqual(command, process.execPath);
    assert.match(args[0]!, /vite-plus/);
    assert.deepStrictEqual(args.slice(1), ["lint"]);
    assert.deepStrictEqual(vitePlusCommand(["lint"], "darwin"), ["vp", ["lint"]]);
  });

  it("extracts the first diagnostic line in compactStepOutput and handles non-diagnostic walls", () => {
    const short = "line 1\nline 2\n";
    expect(compactStepOutput(short, 10)).toBe("line 1\nline 2");

    const withAnsiDiag = [
      "stderr | passing test logged Error: expected transient",
      ...Array.from({ length: 12 }, (_, i) => `✓ pass ${i + 1}`),
      "\u001b[31mFAIL\u001b[0m packages/example/foo.test.ts",
      "AssertionError: expected true to be false",
      ...Array.from({ length: 10 }, (_, i) => `detail ${i + 1}`),
    ].join("\n");
    const focused = compactStepOutput(withAnsiDiag, 6);
    expect(focused).toContain("earlier lines omitted");
    expect(focused).toContain("FAIL");
    expect(focused).toContain("AssertionError: expected true to be false");
    expect(focused).toContain("more lines omitted; rerun without --compact for full output");

    const plain = Array.from({ length: 20 }, (_, i) => `output ${i + 1}`).join("\n");
    const split = compactStepOutput(plain, 6);
    expect(split).toContain("output 1");
    expect(split).toContain("output 20");
    expect(split).toContain("14 lines omitted");
  });

  it("names changed cache categories", () => {
    const base: InputCategoryDigests = {
      tracked: "a",
      untracked: "a",
      generated: "a",
      declarations: "a",
      env: "a",
      install: "a",
    };
    expect(changedInputCategories(base, { ...base, declarations: "b", generated: "b" })).toEqual([
      "generated files",
      "declarations",
    ]);
  });
});

// Hooks export GIT_DIR and GIT_INDEX_FILE, and user config or the default
// ~/.config/git/ignore can ignore or sign fixture files.
const emptyConfigDir = NodeFS.mkdtempSync(
  NodePath.join(NodeOS.tmpdir(), "t3-check-changed-config-"),
);
const emptyConfig = NodePath.join(emptyConfigDir, "empty.gitconfig");
NodeFS.writeFileSync(emptyConfig, "");
afterAll(() => NodeFS.rmSync(emptyConfigDir, { recursive: true, force: true }));
const fixtureConfig = {
  "core.excludesFile": emptyConfig,
  "user.name": "Fixture",
  "user.email": "fixture@example.invalid",
};
const env = {
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_"))),
  GIT_CONFIG_GLOBAL: emptyConfig,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: String(Object.keys(fixtureConfig).length),
  ...Object.fromEntries(
    Object.entries(fixtureConfig).flatMap(([key, value], index) => [
      [`GIT_CONFIG_KEY_${index}`, key],
      [`GIT_CONFIG_VALUE_${index}`, value],
    ]),
  ),
};

function launcherFixture() {
  const root = NodeFS.realpathSync(
    NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3 checks & (fixture) ")),
  );
  const write = (file: string, content: string) => {
    const path = NodePath.join(root, file);
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.writeFileSync(path, content);
  };
  for (const file of [
    "scripts/check-changed.ts",
    "scripts/check-changed-command.ts",
    "scripts/check-changed-lock.ts",
    ".github/scripts/ci-changes.cjs",
  ]) {
    write(file, NodeFS.readFileSync(NodePath.join(import.meta.dirname, "..", file), "utf8"));
  }
  write(".gitignore", "node_modules/\nrecords/\n");
  write("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - packages/*\n");
  write(
    "package.json",
    JSON.stringify({
      type: "module",
      scripts: {
        "knip:check:files": "knip --include files",
        "knip:check:exports": "knip --exports",
      },
    }),
  );
  write("apps/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  write("packages/example/package.json", JSON.stringify({ name: "example" }));
  write("packages/web/package.json", JSON.stringify({ name: "@t3tools/web" }));
  const source = "packages/example/space & (draft) %PATH% ! 研究.ts";
  write(source, "export const value = 1;\n");
  write("bin/vp", '#!/bin/sh\nexec "$TEST_NODE_EXEC" "$TEST_VP_CLI" "$@"\n');
  NodeFS.chmodSync(NodePath.join(root, "bin/vp"), 0o755);
  write(
    "fixture-cli.mjs",
    `
    import fs from 'node:fs';
    import path from 'node:path';
    const args = process.argv.slice(2);
    fs.writeFileSync(path.join(process.env.RECORDS, process.pid + '.json'), JSON.stringify({ args, cwd: process.cwd() }));
    if (process.env.FORMAT_ADD_FILE && args[0] === 'fmt' && !args.includes('--check')) {
      const dest = path.join(process.cwd(), process.env.FORMAT_ADD_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export const concurrent = 1;\\n');
    }
    if (process.env.FORMAT_REWRITE && args[0] === 'fmt' && !args.includes('--check')) {
      const target = args.at(-1);
      fs.writeFileSync(path.join(process.cwd(), target), fs.readFileSync(path.join(process.cwd(), target), 'utf8') + '// formatted\\n');
    }
    if (process.env.MUTATE_STEP === args[0] && process.env.MUTATE_FILE) {
      const dest = path.join(process.cwd(), process.env.MUTATE_FILE);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, 'export declare const generated: number;\\n');
    }
    if (process.env.NOISY_STEP === args[0]) {
      for (let i = 1; i <= 50; i += 1) console.log('✓ ok line ' + i);
      console.log('FAIL packages/example/foo.test.ts');
      console.error('AssertionError: expected 1 to be 2');
    } else {
      console.log('fixture stdout: ' + args[0]);
      console.error('fixture stderr: ' + args[0]);
    }
    process.exit(args[0] === process.env.FAIL_STEP ? 23 : 0);
  `,
  );
  for (const name of ["effect", "@effect/platform-node", "@t3tools/shared"]) {
    const dest = NodePath.join(root, "node_modules", name);
    NodeFS.mkdirSync(NodePath.dirname(dest), { recursive: true });
    NodeFS.symlinkSync(
      NodeFS.realpathSync(NodePath.join(import.meta.dirname, "node_modules", name)),
      dest,
    );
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
  const records = NodePath.join(root, "records");
  NodeFS.mkdirSync(records);
  return {
    root,
    source,
    write,
    run(
      failStep = "",
      extraArgs: ReadonlyArray<string> = [],
      extraEnv: Record<string, string> = {},
    ) {
      return NodeChildProcess.spawnSync(
        process.execPath,
        ["scripts/check-changed.ts", ...extraArgs, "HEAD"],
        {
          cwd: root,
          encoding: "utf8",
          env: {
            ...env,
            PATH: [NodePath.join(root, "bin"), process.env.PATH]
              .filter(Boolean)
              .join(NodePath.delimiter),
            TEST_NODE_EXEC: process.execPath,
            TEST_VP_CLI: NodePath.join(root, "fixture-cli.mjs"),
            RECORDS: records,
            FAIL_STEP: failStep,
            ...extraEnv,
          },
        },
      );
    },
    calls: (): Array<{ args: Array<string>; cwd: string }> =>
      NodeFS.readdirSync(records).map((file) =>
        JSON.parse(NodeFS.readFileSync(NodePath.join(records, file), "utf8")),
      ),
    [Symbol.dispose]() {
      NodeFS.rmSync(root, { recursive: true, force: true });
    },
  };
}

it("passes changed source paths literally to the POSIX launcher", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write("packages/example/example.test.ts", "export {};\n");
  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const calls = project.calls();
  expect(calls.find(({ args }) => args[0] === "exec")).toEqual({
    args: [
      "exec",
      "effect-tsgo",
      "vp",
      "check",
      "--no-fmt",
      "--no-error-on-unmatched-pattern",
      "packages/example",
    ],
    cwd: project.root,
  });
  expect(calls.some(({ args }) => args[0] === "fmt" && args.includes(project.source))).toBe(true);
  expect(calls.some(({ args }) => args[0] === "install")).toBe(false);
  expect(calls.find(({ args }) => args[0] === "test")?.args).toEqual([
    "test",
    "run",
    "--passWithNoTests",
    "--maxWorkers",
    "1",
    "--no-file-parallelism",
    "packages/example/example.test.ts",
  ]);
  expect(result.stdout).toContain("fixture stdout: exec");
  expect(result.stdout).toContain("fixture stderr: exec");
});

it.each(["exec"])("reports a failing %s step with its output", (step) => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  project.write(
    "packages/example/package.json",
    JSON.stringify({ name: "example", version: "1.0.1" }),
  );
  const result = project.run(step);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const install = project.calls().find(({ args }) => args[0] === "install");
  expect(install?.args, result.stdout + result.stderr).toEqual([
    "install",
    "--lockfile-only",
    "--ignore-scripts",
  ]);
  expect(install?.cwd).not.toBe(project.root);
  expect(result.stdout + result.stderr).toContain(`fixture stdout: ${step}`);
  expect(result.stdout + result.stderr).toContain(`fixture stderr: ${step}`);
  expect(result.stdout).toContain(step === "install" ? "FAIL  unused patches" : "FAIL  check");
  if (step === "exec") expect(result.stdout).toContain("pass  unused patches");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});

it("acquires the repository browser test lock only when changed tests launch Chromium", () => {
  using project = launcherFixture();
  const browserLockPath = NodePath.join(project.root, ".git", "t3-browser-test.sqlite");

  // Hold the browser lock externally while running pure Node unit tests: should not block.
  const externalHolder = new NodeSqlite.DatabaseSync(browserLockPath, { timeout: 0 });
  try {
    externalHolder.exec("BEGIN IMMEDIATE");
    project.write("packages/example/example.test.ts", "export {};\n");
    const unitResult = project.run();
    expect(unitResult.status, unitResult.stdout + unitResult.stderr).toBe(0);
  } finally {
    externalHolder.close();
  }
  NodeFS.rmSync(browserLockPath, { force: true });

  // When both browser and unit tests change, check:changed runs them as two separate
  // Vitest invocations and only holds the browser lock for the Chromium-backed step.
  project.write("apps/web/src/Component.browser.test.tsx", "export {};\n");
  const browserResult = project.run();
  expect(browserResult.status, browserResult.stdout + browserResult.stderr).toBe(0);
  expect(NodeFS.existsSync(browserLockPath)).toBe(true);
  const testCalls = project.calls().filter(({ args }) => args[0] === "test");
  expect(
    testCalls.some(
      ({ args }) =>
        args.includes("apps/web/src/Component.browser.test.tsx") &&
        !args.includes("packages/example/example.test.ts"),
    ),
  ).toBe(true);
  expect(
    testCalls.some(
      ({ args }) =>
        args.includes("packages/example/example.test.ts") &&
        !args.includes("apps/web/src/Component.browser.test.tsx"),
    ),
  ).toBe(true);
});

it("runs every changed browser test in a bounded Chromium batch", () => {
  using project = launcherFixture();
  const files = Array.from(
    { length: 31 },
    (_, index) => `apps/web/src/Component${String(index).padStart(2, "0")}.browser.test.tsx`,
  );
  for (const file of files) project.write(file, "export {};\n");

  const result = project.run();
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const batches = project
    .calls()
    .filter(({ args }) => args[0] === "test")
    .map(({ args }) => args.filter(launchesChromium));
  expect(batches).toHaveLength(2);
  expect(batches).toEqual(expect.arrayContaining([files.slice(0, 30), files.slice(30)]));
});

it("--compact omits passing step output, shows failing diagnostics, preserves exit code, and reports cache status", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const failed = project.run("exec", ["--compact"], { NOISY_STEP: "exec" });
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  expect(failed.stdout).not.toContain("fixture stdout: fmt");
  expect(failed.stdout).not.toContain("> vp format");
  expect(failed.stdout).toContain("> vp check  FAIL");
  expect(failed.stdout).toContain("FAIL packages/example/foo.test.ts");
  expect(failed.stdout).toContain("AssertionError: expected 1 to be 2");
  expect(failed.stdout).toContain("earlier lines omitted");
  expect(failed.stdout).toContain("pass  format");
  expect(failed.stdout).toContain("FAIL  check");

  const passed = project.run("", ["--compact"]);
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout).not.toContain("fixture stdout:");
  expect(passed.stdout).toContain("check:changed summary");
  expect(passed.stdout).toContain("  cache: updated");

  const cached = project.run("", ["--compact"]);
  expect(cached.status, cached.stdout + cached.stderr).toBe(0);
  expect(cached.stdout).toContain("Nothing changed since the last passing run.");
  expect(cached.stdout).toContain("  cache: hit");
});

it("--format formats changed files before running checks and caches the post-format state", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");

  const formatted = project.run("", ["--format"], { FORMAT_REWRITE: "1" });
  expect(formatted.status, formatted.stdout + formatted.stderr).toBe(0);
  const fmtCalls = project.calls().filter(({ args }) => args[0] === "fmt");
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(fmtCalls.map(({ args }) => args)).toContainEqual([
    "fmt",
    "--check",
    "--no-error-on-unmatched-pattern",
    project.source,
  ]);
  expect(formatted.stdout).toContain("pass  format");
  expect(formatted.stdout).toContain("  cache: updated");
  expect(formatted.stdout).not.toContain("pass not cached");
  expect(NodeFS.readFileSync(NodePath.join(project.root, project.source), "utf8")).toContain(
    "// formatted",
  );

  // Subsequent run hits the cache written for the formatted file.
  const second = project.run("", ["--format"]);
  expect(second.status, second.stdout + second.stderr).toBe(0);
  expect(second.stdout).toContain("  cache: hit");
});

it("--format rebuilds the check plan after formatting so concurrent edits are checked before caching", () => {
  using project = launcherFixture();
  project.write(project.source, "export const value = 2;\n");
  const added = "packages/example/added-during-format.ts";

  const result = project.run("", ["--format", "--compact"], { FORMAT_ADD_FILE: added });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  const checkFmtCall = project
    .calls()
    .find(({ args }) => args[0] === "fmt" && args.includes("--check"));
  expect(checkFmtCall?.args).toContain(added);
});

it("reports which input category changed when files mutate during a passing run", () => {
  using project = launcherFixture();
  project.write(".gitignore", "node_modules/\nrecords/\ndist/\n");
  project.write(project.source, "export const value = 2;\n");

  const mutated = project.run("", ["--compact"], {
    MUTATE_STEP: "exec",
    MUTATE_FILE: "dist/generated.d.ts",
  });
  expect(mutated.status, mutated.stdout + mutated.stderr).toBe(0);
  expect(mutated.stdout).toContain("pass not cached: declarations changed during the run");
  expect(mutated.stdout).not.toContain("  cache: updated");
  expect(
    NodeFS.existsSync(NodePath.join(project.root, "node_modules/.cache/check-changed.json")),
  ).toBe(false);
});
