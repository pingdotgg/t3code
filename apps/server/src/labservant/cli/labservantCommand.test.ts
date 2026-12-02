import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthSessionId,
  type LabServantEnabledSnapshot,
  type LabServantEnvironment,
  type LabServantJobDetail,
  type LabServantJobSummary,
  type LabServantRefusalReason,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../../serverRuntimeState.ts";
import { labservantCommand } from "./labservantCommand.ts";

const sessions: Array<{ label: string; revoked: boolean }> = [];

vi.mock("../../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: (input) =>
        Effect.map(DateTime.now, (expiresAt) => {
          sessions.push({ label: input.label, revoked: false });
          return { sessionId: AuthSessionId.make("test-session"), token: "synthetic", expiresAt };
        }),
      revokeSession: () =>
        Effect.sync(() => {
          sessions.at(-1)!.revoked = true;
          return true;
        }),
    }),
  };
});

const environment: LabServantEnvironment = {
  id: "deadbeef-0000-0000-0000-000000000001",
  name: "labservant.amsterdam",
  path: "/tmp/labservant.amsterdam",
  client: "DEMO",
  status: "ready",
  createdAt: "2026-01-01T00:00:00.000Z",
  linked: true,
  siteUrl: "https://labservant.amsterdam.test",
  database: "lsm_labservant_amsterdam_0000000000",
  testDatabase: "lsm_labservant_amsterdam_0000000000_test",
  otherOwnedDatabases: ["lsm_extra"],
  cloneProfile: "development",
  pinned: false,
  notes: "",
  git: { branch: "master", head: "1a2b3c4", changedFiles: 0, ahead: 0, behind: 0 },
};

const step = (message: string, status: "done" | "failed", output?: string) => ({
  message,
  status,
  time: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:01.000Z",
  outputSize: output?.length ?? 0,
  ...(output === undefined ? {} : { output }),
});

const failed: LabServantJobDetail = {
  id: "abcdef12-0000-0000-0000-000000000000",
  target: environment.id,
  kind: "test",
  title: "Tests · UserTest · amsterdam",
  status: "failed",
  createdAt: "2026-01-01T00:00:00.000Z",
  startedAt: "2026-01-01T00:00:00.000Z",
  finishedAt: "2026-01-01T00:00:01.000Z",
  error: "Tests failed",
  stepCount: 1,
  cancellable: false,
  interruptible: true,
  steps: [step("Run tests", "failed", "verbose command output")],
};

const summaryOf = ({ steps: _steps, ...summary }: LabServantJobDetail): LabServantJobSummary =>
  summary;
const withoutOutput = (job: LabServantJobDetail): LabServantJobDetail => ({
  ...job,
  steps: job.steps.map(({ output: _output, ...rest }) => rest),
});

const queued: LabServantJobSummary = {
  id: "job-1",
  target: environment.id,
  kind: "test",
  title: "queued job",
  status: "queued",
  createdAt: "2026-01-01T00:00:00.000Z",
  stepCount: 0,
  cancellable: false,
  interruptible: true,
};

const snapshot: LabServantEnabledSnapshot = {
  enabled: true,
  configured: { ok: true },
  capabilities: {
    platform: "darwin",
    herd: true,
    tablePlus: true,
    finder: true,
    mysqlClient: true,
    clone: "clonefile",
  },
  importNeeded: false,
  source: {
    path: "/tmp/source",
    ready: true,
    siteUrl: "https://labservant.test",
    git: { branch: "master", head: "1a2b3c4", changedFiles: 0, ahead: null, behind: null },
  },
  environments: [environment],
  jobs: [summaryOf(failed)],
  tasks: [
    {
      id: "pint",
      label: "Format changed PHP",
      description: "vendor/bin/pint --dirty",
      group: "quality",
    },
  ],
};

type Input = Readonly<Record<string, unknown>>;
/** A tool's structured result, a raw `CallToolResult` (`isError`), or an effect producing one. */
type Reply = (input: Input) => Effect.Effect<unknown> | Readonly<Record<string, unknown>>;

/** The server's answers by tool; job-starting tools default to a queued job. */
const defaultReplies: Record<string, Reply> = {
  status: () => snapshot,
  environments: () => ({ environments: [environment] }),
  environment_show: () => ({ environment }),
  environment_health: () => ({
    health: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      pendingMigrations: 2,
      unknownMigrations: 0,
      unknownNames: [],
      errorsLastHour: 0,
      vite: null,
      envMissing: 0,
      anonymized: true,
      telescope: false,
      debugbar: false,
      databaseBytes: 1,
      testDatabaseBytes: 1,
      problems: [],
    },
  }),
  clients: () => ({
    freeBytes: 5_000_000_000,
    clients: [{ name: "DEMO", database: "demo", available: true, bytes: 1, telemetryBytes: 0 }],
  }),
  jobs: () => ({ jobs: [summaryOf(failed)] }),
  job: (input) => ({ job: input.output === true ? failed : withoutOutput(failed) }),
  job_wait: () => ({ job: summaryOf(failed) }),
  logs: () => ({
    file: "storage/logs/laravel.log",
    files: [
      {
        path: "storage/logs/laravel.log",
        size: 10,
        modifiedAt: "2026-01-01T00:00:00.000Z",
        kind: "laravel",
      },
    ],
    entries: [
      {
        time: "2026-01-01 00:00:00",
        level: "ERROR",
        channel: "local",
        message: "Boom",
        details: "",
        offset: 0,
      },
    ],
  }),
  tasks: () => ({ tasks: snapshot.tasks }),
};

const refusal = (reason: LabServantRefusalReason, environmentName?: string) => ({
  isError: true,
  content: [
    {
      type: "text",
      text: JSON.stringify({ _tag: "LabServantRefusal", reason, environmentName }),
    },
  ],
});

/** Runs `t3 labservant <args>` against a live-looking server whose tools answer from `replies`. */
const runCli = (args: ReadonlyArray<string>, replies: Record<string, Reply> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-labservant-cli-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<[string, Input]> = [];
    const endpoints: Array<string> = [];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockImplementation((options) => {
      endpoints.push(options.endpoint);
      return Effect.succeed({
        call: (tool, input) => {
          calls.push([tool, input]);
          const reply = replies[tool] ?? defaultReplies[tool] ?? (() => ({ job: queued }));
          const value = reply(input);
          if (Effect.isEffect(value)) return value;
          return Effect.succeed("isError" in value ? value : { structuredContent: value });
        },
      });
    });
    const logsBefore = (yield* TestConsole.logLines).length;
    const errorsBefore = (yield* TestConsole.errorLines).length;
    // Flags after `--` belong to artisan, so --base-dir goes before it.
    const split = args.includes("--") ? args.indexOf("--") : args.length;
    const error = yield* Command.runWith(labservantCommand, { version: "0.0.0" })([
      ...args.slice(0, split),
      "--base-dir",
      baseDir,
      ...args.slice(split),
    ]).pipe(
      Effect.flip,
      Effect.orElseSucceed(() => undefined),
    );
    const stdout = (yield* TestConsole.logLines).slice(logsBefore).join("\n");
    const stderr = (yield* TestConsole.errorLines).slice(errorsBefore).join("\n");
    return { error, calls, endpoints, stdout, stderr };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  );

const PANEL_GUIDANCE = "Run this from the LabServant panel in T3 Code.";

it.effect("status, show and list expose useful state, through a revoked labservant session", () =>
  Effect.gen(function* () {
    sessions.length = 0;
    const status = yield* runCli(["status", "--json"]);
    assert.isUndefined(status.error);
    assert.strictEqual(JSON.parse(status.stdout).counts.ready, 1);
    assert.isTrue(status.endpoints[0]!.endsWith("/mcp/labservant"));
    assert.deepStrictEqual(sessions, [{ label: "t3 labservant cli", revoked: true }]);

    assert.include((yield* runCli(["show", "amsterdam"])).stdout, "Other owned DBs: lsm_extra");
    assert.strictEqual(
      JSON.parse((yield* runCli(["list", "--json"])).stdout)[0].name,
      environment.name,
    );
  }),
);

it.effect("opens the site or signed login page through the server", () =>
  Effect.gen(function* () {
    for (const env of ["amsterdam", "source"] as const) {
      for (const app of ["site", "login"] as const) {
        const result = yield* runCli(["open", env, app], {
          open_on_host: () => ({ _tag: "done" }),
        });
        assert.isUndefined(result.error);
        assert.deepStrictEqual(result.calls, [["open_on_host", { environment: env, app }]]);
        assert.strictEqual(result.stdout, `Opened ${env} in the preferred browser.`);
      }
      const login = yield* runCli(["login", env], {
        login_link: () => ({ url: `https://${env}.test/login/signed?signature=abc` }),
      });
      assert.isUndefined(login.error);
      assert.deepStrictEqual(login.calls, [["login_link", { environment: env }]]);
      assert.strictEqual(login.stdout, `https://${env}.test/login/signed?signature=abc`);
    }
  }),
);

it.effect("destructive commands are refused with guidance to the panel", () =>
  Effect.gen(function* () {
    const refuse = () => refusal("approval-unavailable", environment.name);
    const removed = yield* runCli(
      ["env", "amsterdam", "remove", "--confirm", "labservant.amsterdam"],
      { environment_remove: refuse },
    );
    assert.isDefined(removed.error);
    assert.deepStrictEqual(removed.calls, [
      ["environment_remove", { environment: "amsterdam", confirm: "labservant.amsterdam" }],
    ]);
    assert.include(removed.stderr, PANEL_GUIDANCE);
    assert.strictEqual(removed.stdout, "");

    const json = yield* runCli(
      ["env", "amsterdam", "remove", "--confirm", "labservant.amsterdam", "--json"],
      { environment_remove: refuse },
    );
    assert.deepStrictEqual(JSON.parse(json.stderr), {
      error:
        "labservant.amsterdam: This action needs the user's approval. Ask the user to run it from the LabServant panel.",
      reason: "approval-unavailable",
      environmentName: environment.name,
      guidance: PANEL_GUIDANCE,
    });

    for (const [args, tool, input] of [
      [
        ["env", "amsterdam", "reset-tests", "--confirm", "labservant.amsterdam"],
        "test_database_reset",
        { environment: "amsterdam", confirm: "labservant.amsterdam" },
      ],
      [
        [
          "env",
          "amsterdam",
          "switch-client",
          "--client",
          "OTHER",
          "--confirm",
          "labservant.amsterdam",
        ],
        "client_switch",
        { environment: "amsterdam", client: "OTHER", confirm: "labservant.amsterdam" },
      ],
      [
        ["run", "amsterdam", "migrate:fresh", "--confirm", "labservant.amsterdam"],
        "artisan",
        { environment: "amsterdam", args: "migrate:fresh", confirm: "labservant.amsterdam" },
      ],
      [
        ["composer", "amsterdam", "fresh"],
        "composer",
        { environment: "amsterdam", script: "fresh" },
      ],
    ] as const) {
      const result = yield* runCli(args, { [tool]: refuse });
      assert.isDefined(result.error, tool);
      assert.deepStrictEqual(result.calls, [[tool, input]]);
      assert.include(result.stderr, PANEL_GUIDANCE, tool);
    }

    // A server that answers with the refusal's message alone is still understood.
    const messageOnly = yield* runCli(["env", "amsterdam", "remove"], {
      environment_remove: () => ({
        isError: true,
        content: [
          {
            type: "text",
            text: "labservant.amsterdam: This action needs the user's approval. Ask the user to run it from the LabServant panel.",
          },
        ],
      }),
    });
    assert.include(messageOnly.stderr, PANEL_GUIDANCE);

    const unconfirmed = yield* runCli(["env", "amsterdam", "remove"], {
      environment_remove: () => refusal("confirm-mismatch", environment.name),
    });
    assert.deepStrictEqual(unconfirmed.calls, [
      ["environment_remove", { environment: "amsterdam", confirm: "" }],
    ]);
    assert.include(
      unconfirmed.stderr,
      "Pass --confirm labservant.amsterdam, or run this from the LabServant panel in T3 Code.",
    );
  }),
);

it.effect("creating from a city sends the canonical name", () =>
  Effect.gen(function* () {
    const result = yield* runCli([
      "create",
      "haarlem",
      "--client",
      "DEMO",
      "--branch",
      "feature/x",
      "--start",
      "--json",
    ]);
    assert.isUndefined(result.error);
    assert.deepStrictEqual(result.calls, [
      [
        "environment_create",
        { name: "labservant.haarlem", client: "DEMO", branch: "feature/x", start: true },
      ],
    ]);
    assert.strictEqual(JSON.parse(result.stdout).status, "queued");

    const invalid = yield* runCli(["create", "Haarlem!", "--client", "DEMO"]);
    assert.isDefined(invalid.error);
    assert.deepStrictEqual(invalid.calls, []);
    assert.include(invalid.stderr, "Use a city name such as haarlem");
  }),
);

it.effect("waiting for a failed job exits nonzero and keeps command output opt in", () =>
  Effect.gen(function* () {
    const waited = yield* runCli(["wait", "abcdef12", "--json"]);
    assert.isDefined(waited.error);
    assert.deepStrictEqual(waited.calls[0], [
      "job_wait",
      { jobId: "abcdef12", timeoutSeconds: 15 },
    ]);
    assert.strictEqual(JSON.parse(waited.stdout).status, "failed");
    assert.notInclude(waited.stdout, "verbose command output");

    const inspected = yield* runCli(["job", "abcdef12", "--output", "--json"]);
    assert.strictEqual(JSON.parse(inspected.stdout).steps[0].output, "verbose command output");
    assert.deepStrictEqual(inspected.calls, [["job", { jobId: "abcdef12", output: true }]]);
  }),
);

it.effect("test, run, git and environment commands map to the right tools", () =>
  Effect.gen(function* () {
    const calls: Array<[string, Input]> = [];
    for (const args of [
      ["test", "amsterdam", "tests/Feature/UserTest.php"],
      ["test", "amsterdam", "it_creates_users"],
      ["run", "amsterdam", "--", "route:list", "--path=api v1"],
      ["git", "amsterdam", "switch", "feature/new", "--create", "--no-migrate"],
      ["env", "amsterdam", "stable-database"],
      [
        "test",
        "amsterdam",
        "--commit",
        "1a2b3c4d",
        "tests/Unit/ATest.php",
        "tests/Unit/BTest.php",
        "--filter",
        "Thing",
      ],
      ["git", "amsterdam", "checkout", "fix/2311-dialog"],
      ["git", "amsterdam", "master", "--no-migrate"],
      ["task", "source", "pint"],
    ]) {
      const result = yield* runCli(args);
      assert.isUndefined(result.error, args.join(" "));
      calls.push(...result.calls);
    }
    assert.deepStrictEqual(calls, [
      ["test", { environment: "amsterdam", path: "tests/Feature/UserTest.php" }],
      ["test", { environment: "amsterdam", filter: "it_creates_users" }],
      ["artisan", { environment: "amsterdam", args: "route:list '--path=api v1'" }],
      [
        "git",
        {
          environment: "amsterdam",
          op: "switch",
          branch: "feature/new",
          create: true,
          migrate: false,
        },
      ],
      ["environment_maintain", { environment: "amsterdam", action: "stable-database" }],
      [
        "test_commit",
        {
          environment: "amsterdam",
          commit: "1a2b3c4d",
          files: ["tests/Unit/ATest.php", "tests/Unit/BTest.php"],
          filter: "Thing",
        },
      ],
      [
        "git",
        {
          environment: "amsterdam",
          op: "checkout",
          ref: "fix/2311-dialog",
          create: false,
          migrate: true,
        },
      ],
      ["git", { environment: "amsterdam", op: "master", create: false, migrate: false }],
      ["task_run", { environment: "source", taskId: "pint" }],
    ]);

    const notATest = yield* runCli(["test", "amsterdam", "--commit", "1a2b3c4d", "notes.txt"]);
    assert.include(notATest.stderr, "notes.txt is not a test file");
    assert.deepStrictEqual(notATest.calls, []);
    assert.isDefined((yield* runCli(["snapshot", "amsterdam", "save", "Before"])).error);
    assert.include(
      (yield* runCli(["create", "haarlem", "--client", "DEMO", "--timeout", "60"])).stderr,
      "--timeout needs --wait.",
    );
  }),
);

it.effect("waiting for a job that succeeded with a failed optional step prints a warning", () =>
  Effect.gen(function* () {
    const { error: _error, ...base } = withoutOutput(failed);
    const doneJob: LabServantJobDetail = {
      ...base,
      status: "done",
      summary: "2 migrations applied · WARNING: the test database was NOT migrated",
      stepCount: 2,
      steps: [step("Apply migrations", "done"), step("Migrate the test database", "failed")],
    };
    const result = yield* runCli(["wait", doneJob.id], {
      job_wait: () => ({ job: summaryOf(doneJob) }),
      job: () => ({ job: doneJob }),
    });
    assert.isUndefined(result.error);
    assert.include(result.stdout, "WARNING: the test database was NOT migrated");
    assert.include(
      result.stdout,
      `Warning: step "Migrate the test database" failed; see t3 labservant job ${doneJob.id} --output`,
    );
    assert.include(result.stdout, "  Apply migrations\n  Migrate the test database\ndone: ");
  }),
);

it.effect("a commit test succeeds only when its last line is PASS", () =>
  Effect.gen(function* () {
    const commitJob = (summary: string): LabServantJobDetail => ({
      ...queued,
      kind: "test-commit",
      status: "done",
      summary,
      finishedAt: "2026-01-01T00:00:05.000Z",
      steps: [],
    });
    const run = (summary: string) =>
      runCli(["test", "amsterdam", "--commit", "1a2b3c4d", "--wait", "--json"], {
        job_wait: () => ({ job: summaryOf(commitJob(summary)) }),
        job: () => ({ job: commitJob(summary) }),
      });
    assert.isUndefined((yield* run("Tests: 12 passed\nPASS 1a2b3c4d 12 passed")).error);
    const failing = yield* run("Tests: 1 failed\nFAIL 1a2b3c4d 1 failed");
    assert.isDefined(failing.error);
    assert.strictEqual(
      JSON.parse(failing.stdout).summary,
      "Tests: 1 failed\nFAIL 1a2b3c4d 1 failed",
    );
    assert.isDefined((yield* run("Couldn't check out 1a2b3c4d")).error);
  }),
);

it.effect("--wait follows job_wait in slices and gives up at --timeout", () =>
  Effect.gen(function* () {
    const running: LabServantJobSummary = {
      ...queued,
      status: "running",
      stepCount: 1,
      currentStep: { index: 0, message: "Copy database", detail: "40%" },
    };
    const finished: LabServantJobDetail = {
      ...queued,
      status: "done",
      stepCount: 1,
      startedAt: "2026-01-01T00:00:00.000Z",
      finishedAt: "2026-01-01T00:00:20.000Z",
      steps: [step("Copy database", "done")],
    };
    let waits = 0;
    const followed = yield* runCli(["source", "update", "--wait"], {
      job_wait: () =>
        TestClock.adjust("15 seconds").pipe(
          Effect.as({
            structuredContent: { job: waits++ === 0 ? running : summaryOf(finished) },
          }),
        ),
      job: () => ({ job: finished }),
    });
    assert.isUndefined(followed.error);
    assert.deepStrictEqual(
      followed.calls.filter(([tool]) => tool === "job_wait").map(([, input]) => input),
      [
        { jobId: "job-1", timeoutSeconds: 15 },
        { jobId: "job-1", timeoutSeconds: 15 },
      ],
    );
    assert.strictEqual(followed.stdout, "  Copy database\n    40%\ndone: queued job · 20s");

    const stuck = yield* runCli(["wait", "job-1", "--timeout", "20", "--json"], {
      job_wait: (input) =>
        TestClock.adjust(`${input.timeoutSeconds as number} seconds`).pipe(
          Effect.as({ structuredContent: { job: running } }),
        ),
    });
    assert.deepStrictEqual(
      stuck.calls.map(([, input]) => input.timeoutSeconds),
      [15, 5],
    );
    assert.strictEqual(
      JSON.parse(stuck.stderr).error,
      "Job job-1 is still running. Use t3 labservant wait job-1 to continue watching.",
    );
  }),
);

it.effect("--json output keeps the documented shape for every read command", () =>
  Effect.gen(function* () {
    const json = function* (args: ReadonlyArray<string>) {
      const result = yield* runCli([...args, "--json"]);
      assert.isUndefined(result.error, args.join(" "));
      return JSON.parse(result.stdout);
    };
    assert.deepStrictEqual(Object.keys(yield* json(["status"])).toSorted(), [
      "activeJobs",
      "blockers",
      "capabilities",
      "configured",
      "counts",
      "devProcesses",
      "enabled",
      "importNeeded",
      "source",
    ]);
    assert.deepStrictEqual(yield* json(["list"]), [environment]);
    assert.deepStrictEqual(yield* json(["show", "amsterdam"]), {
      ...environment,
      latestJob: summaryOf(failed),
    });
    assert.deepStrictEqual(yield* json(["jobs"]), [summaryOf(failed)]);
    assert.deepStrictEqual(yield* json(["job", failed.id]), withoutOutput(failed));
    assert.deepStrictEqual(Object.keys(yield* json(["clients"])).toSorted(), [
      "clients",
      "freeBytes",
    ]);
    assert.strictEqual((yield* json(["health", "amsterdam"])).pendingMigrations, 2);
    assert.deepStrictEqual(Object.keys(yield* json(["logs", "amsterdam"])), [
      "file",
      "files",
      "entries",
    ]);
    assert.strictEqual((yield* json(["logs", "amsterdam"])).file, "storage/logs/laravel.log");
    assert.deepStrictEqual(yield* json(["tasks"]), snapshot.tasks);
    assert.deepStrictEqual(yield* json(["task", "amsterdam", "pint"]), queued);
    assert.deepStrictEqual(yield* json(["dev", "amsterdam"]), { dev: null });

    const off = yield* runCli(["status", "--json"], { status: () => ({ enabled: false }) });
    assert.deepStrictEqual(JSON.parse(off.stdout), { enabled: false });
    const disabled = yield* runCli(["list", "--json"], { environments: () => refusal("disabled") });
    assert.strictEqual(JSON.parse(disabled.stderr).reason, "disabled");
  }),
);
