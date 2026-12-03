import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  Bot,
  BotError,
  BotId,
  botThreadTag,
  Pipeline,
  Team,
  type DeterministicCheckResult,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import type { BotStore } from "../bots/BotStore.ts";
import type { PipelineStore } from "../bots/PipelineStore.ts";
import type { TeamStore } from "../bots/TeamStore.ts";
import { type AgentResult, WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as Workflows from "./Workflows.ts";
import type { WorkflowRunStatus } from "./WorkflowStore.ts";
import {
  makeVerifiedPipelineDefinition,
  VERIFIED_PIPELINE_WORKFLOW_NAME,
  type VerifiedPipelineDefinitionDeps,
} from "./verifiedPipelineDefinition.ts";

const NOW = "2026-01-01T00:00:00.000Z";
const decodeBot = Schema.decodeSync(Bot);
const decodeTeam = Schema.decodeSync(Team);
const decodePipeline = Schema.decodeSync(Pipeline);

const bot = (id: string, over: Record<string, unknown> = {}): Bot =>
  decodeBot({
    id,
    name: id,
    enabled: true,
    projectId: "project-1",
    workspaceStrategy: { type: "root" },
    modelSelection: { instanceId: "replay", model: "echo" },
    approvalMode: "auto-safe",
    createdAt: NOW,
    updatedAt: NOW,
    soulBytes: 0,
    memoryBytes: 0,
    skills: [],
    threadTag: botThreadTag(BotId.make(id)),
    ...over,
  });

const team = (over: Record<string, unknown> = {}): Team =>
  decodeTeam({
    id: "build",
    name: "Build",
    leadBotId: "dev",
    memberBotIds: ["dev", "checker"],
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  });

const stages = () => [
  { id: "dev", name: "Dev", botId: "dev", kind: "work" as const, instructions: "Implement it." },
  {
    id: "verify",
    name: "Verify",
    botId: "checker",
    kind: "review" as const,
    instructions: "Check it.",
    onFail: "dev",
  },
];

const pipeline = (over: Record<string, unknown> = {}): Pipeline =>
  decodePipeline({
    id: "ship",
    teamId: "build",
    name: "Ship",
    stages: stages(),
    limits: { maxRounds: 3, stageTimeoutMinutes: 60 },
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  });

interface FakeStores {
  readonly bots: Map<
    string,
    {
      bot: Bot;
      soul: string;
      memory: string;
      skills: ReadonlyArray<{ readonly name: string; readonly description?: string }>;
      skillsDir: string;
    }
  >;
  readonly teams: Map<string, Team>;
  readonly pipelines: Map<string, Pipeline>;
}

const emptyStores = (): FakeStores => ({
  bots: new Map(),
  teams: new Map(),
  pipelines: new Map(),
});

const seed = (stores: FakeStores, over: Record<string, unknown> = {}) => {
  stores.bots.set("dev", {
    bot: bot("dev", { name: "Dev", role: "Coder" }),
    soul: "You write code.",
    memory: "",
    skills: [],
    skillsDir: "/bots/dev/skills",
  });
  stores.bots.set("checker", {
    bot: bot("checker", { name: "Checker" }),
    soul: "You check work.",
    memory: "",
    skills: [],
    skillsDir: "/bots/checker/skills",
  });
  stores.teams.set("build", team());
  stores.pipelines.set("ship", pipeline(over));
};

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];

const fakeAgents = () => {
  const turns = new Map<
    string,
    { started: Deferred.Deferred<Started>; ended: Deferred.Deferred<AgentResult> }
  >();
  let threads = 0;
  const turn = (key: string) => {
    const known = turns.get(key);
    if (known !== undefined) return known;
    const made = {
      started: Deferred.makeUnsafe<Started>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(key, made);
    return made;
  };
  return {
    service: WorkflowAgents.of({
      start: (input) =>
        Effect.gen(function* () {
          yield* Deferred.succeed(turn(input.key).started, input);
          return {
            threadId: input.thread ?? `thread-${++threads}`,
            turnId: input.key,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          };
        }),
      result: (started) => Deferred.await(turn(started.turnId).ended),
      interrupt: () => Effect.succeed("stopped" as const),
    }),
    started: (runId: string, key: string) => Deferred.await(turn(`${runId}/${key}`).started),
    end: (runId: string, key: string, result: Partial<AgentResult>) =>
      Deferred.succeed(turn(`${runId}/${key}`).ended, {
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...result,
      }),
  };
};

interface HarnessOptions {
  readonly enabled?: boolean;
  readonly checkResults?: ReadonlyArray<DeterministicCheckResult>;
  readonly checkRuns?: Array<string>;
  readonly noRunner?: boolean;
}

const storeDeps = (
  stores: FakeStores,
  options: HarnessOptions,
): VerifiedPipelineDefinitionDeps => ({
  bots: {
    find: (id: BotId) => Effect.succeed(stores.bots.get(id)?.bot),
    get: (id: BotId) => {
      const entry = stores.bots.get(id);
      return entry === undefined
        ? Effect.fail(new BotError({ message: "Bot not found." }))
        : Effect.succeed(entry);
    },
  } as unknown as BotStore["Service"],
  teams: {
    find: (id: Team["id"]) => Effect.succeed(stores.teams.get(id)),
  } as unknown as TeamStore["Service"],
  pipelines: {
    find: (id: Pipeline["id"]) => Effect.succeed(stores.pipelines.get(id)),
  } as unknown as PipelineStore["Service"],
  isEnabled: () => Effect.succeed(options.enabled ?? true),
  ...(options.noRunner === true
    ? {}
    : {
        runDeterministicCheck: ({
          check,
        }: {
          readonly check: { readonly name: string; readonly command: string };
        }) =>
          Effect.sync(() => {
            options.checkRuns?.push(check.name);
            return (
              options.checkResults?.find((result) => result.name === check.name) ?? {
                name: check.name,
                command: check.command,
                status: "passed" as const,
                exitCode: 0,
                summary: "ok",
              }
            );
          }),
      }),
});

const harness = Effect.fnUntraced(function* (stores: FakeStores, options: HarnessOptions) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-verified-" });
  const database = NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") });
  yield* Effect.provide(WorkflowsMigration, database);
  const agents = fakeAgents();
  const engine = WorkflowEngine.layer([
    makeVerifiedPipelineDefinition(storeDeps(stores, options)),
  ]).pipe(
    Layer.provide(Layer.succeed(WorkflowAgents, agents.service)),
    Layer.provide(database),
    Layer.provide(NodeCrypto.layer),
  );
  const clock = yield* Latch.make(true);
  const boot = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
    Effect.raceFirst(
      Effect.scoped(Effect.provide(use, engine)),
      Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
    );
  return { agents, boot };
});

const status = (wanted: WorkflowRunStatus) => (run: { readonly status: string }) =>
  run.status === wanted;

const startRun = (workflows: Workflows.Workflows["Service"], over: Record<string, unknown> = {}) =>
  workflows.start(
    VERIFIED_PIPELINE_WORKFLOW_NAME,
    {
      pipelineId: "ship",
      task: "Add a health endpoint.",
      projectId: "project-1",
      deterministicChecks: [{ name: "tests", command: "vp test" }],
      ...over,
    },
    { idempotencyKey: "run-1" },
  );

const workOutput = {
  summary: "Added the endpoint.",
  artifact: "diff of server.ts",
  sources: ["docs/api.md"],
};

it.effect("the disabled gate stops the run before any agent or check runs", () =>
  Effect.gen(function* () {
    const stores = emptyStores();
    seed(stores);
    const checkRuns: Array<string> = [];
    const { boot } = yield* harness(stores, { enabled: false, checkRuns });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* startRun(workflows);
        const stopped = yield* workflows.waitFor(runId, status("stopped"));
        assert.equal(stopped.detail, "Verification with evidence is disabled in Settings -> Labs.");
        assert.deepStrictEqual(checkRuns, []);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failing deterministic check loops back to work without a checker, then verifies clean",
  () =>
    Effect.gen(function* () {
      const stores = emptyStores();
      seed(stores);
      let checkFails = true;
      const checkRuns: Array<string> = [];
      const options: HarnessOptions = {
        checkRuns,
        get checkResults() {
          return checkFails
            ? [
                {
                  name: "tests",
                  command: "vp test",
                  status: "failed" as const,
                  exitCode: 1,
                  summary: "2 failing",
                },
              ]
            : [];
        },
      };
      const { agents, boot } = yield* harness(stores, options);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* startRun(workflows);

          const dev = yield* agents.started(runId, "dev@1/0");
          assert.equal(dev.thread, undefined);
          yield* agents.end(runId, "dev@1/0", { output: workOutput });

          // The check failed: the work stage reruns on its own thread carrying the
          // failing check as a finding, and the checker was never started.
          const again = yield* agents.started(runId, "dev@2/0");
          assert.equal(again.thread, "thread-1");
          assert.include(again.prompt, 'Deterministic check "tests" failed: 2 failing');

          checkFails = false;
          yield* agents.end(runId, "dev@2/0", { output: workOutput });

          // Now the checks pass and the independent checker is asked, on its own
          // separate thread, with the request, sources, exact artifact and results.
          const verify = yield* agents.started(runId, "verify@2/0");
          assert.equal(verify.thread, undefined);
          assert.include(verify.prompt, "Original request: Add a health endpoint.");
          assert.include(verify.prompt, "- docs/api.md");
          assert.include(verify.prompt, "diff of server.ts");
          assert.include(verify.prompt, "- tests: passed (exit 0) - ok");
          yield* agents.end(runId, "verify@2/0", {
            output: {
              verdict: "verified",
              summary: "Evidence proves it.",
              findings: [],
              evidence: [{ label: "tests", kind: "check", reference: "vp test" }],
            },
          });

          const done = yield* workflows.waitFor(runId, status("completed"));
          const result = done.result as {
            status: string;
            rounds: number;
            report: { verdict: string; deterministicChecks: ReadonlyArray<{ status: string }> };
          };
          assert.equal(result.status, "verified");
          assert.equal(result.rounds, 2);
          assert.equal(result.report.verdict, "verified");
          assert.equal(result.report.deterministicChecks.length, 1);
          const [firstCheck] = result.report.deterministicChecks;
          assert.equal(firstCheck?.status, "passed");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the checker thread is separate from the worker thread", () =>
  Effect.gen(function* () {
    const stores = emptyStores();
    seed(stores);
    const { agents, boot } = yield* harness(stores, {});
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* startRun(workflows);

        yield* agents.started(runId, "dev@1/0");
        yield* agents.end(runId, "dev@1/0", { output: workOutput });
        yield* agents.started(runId, "verify@1/0");
        yield* agents.end(runId, "verify@1/0", {
          output: { verdict: "failed", summary: "no", findings: ["Missing a test."], evidence: [] },
        });

        // Round two: the worker continues its own thread, and so does the checker.
        const dev2 = yield* agents.started(runId, "dev@2/0");
        assert.equal(dev2.thread, "thread-1");
        yield* agents.end(runId, "dev@2/0", { output: workOutput });
        const verify2 = yield* agents.started(runId, "verify@2/0");
        assert.equal(verify2.thread, "thread-2");
        assert.notEqual(verify2.thread, dev2.thread);
        yield* agents.end(runId, "verify@2/0", {
          output: { verdict: "verified", summary: "proven", findings: [], evidence: [] },
        });
        yield* workflows.waitFor(runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an unconfirmed checker verdict completes unconfirmed with findings and evidence", () =>
  Effect.gen(function* () {
    const stores = emptyStores();
    seed(stores);
    const { agents, boot } = yield* harness(stores, {});
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* startRun(workflows);

        yield* agents.end(runId, "dev@1/0", { output: workOutput });
        yield* agents.end(runId, "verify@1/0", {
          output: {
            verdict: "unconfirmed",
            summary: "Cannot see the deploy.",
            findings: ["No deploy log was cited."],
            evidence: [{ label: "deploy", kind: "source", reference: "missing" }],
          },
        });

        const done = yield* workflows.waitFor(runId, status("completed"));
        const result = done.result as {
          status: string;
          report: {
            verdict: string;
            findings: ReadonlyArray<string>;
            evidence: ReadonlyArray<{ label: string }>;
          };
        };
        assert.equal(result.status, "unconfirmed");
        assert.equal(result.report.verdict, "unconfirmed");
        assert.deepStrictEqual(result.report.findings, ["No deploy log was cited."]);
        assert.equal(result.report.evidence[0]?.label, "deploy");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("past maxRounds the run asks one more round or stop", () =>
  Effect.gen(function* () {
    const stores = emptyStores();
    seed(stores, { limits: { maxRounds: 1, stageTimeoutMinutes: 60 } });
    const { agents, boot } = yield* harness(stores, {});
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* startRun(workflows);

        yield* agents.end(runId, "dev@1/0", { output: workOutput });
        yield* agents.end(runId, "verify@1/0", {
          output: { verdict: "failed", summary: "no", findings: ["Missing a test."], evidence: [] },
        });

        yield* workflows.waitFor(runId, (run) => run.detail === "limit-2");
        const [limit] = yield* workflows.questions;
        assert.equal(limit?.name, "limit-2");
        assert.ok(limit);
        assert.deepStrictEqual((limit.request as { choices: unknown }).choices, [
          "One more round",
          "Stop",
        ]);
        yield* workflows.answer(runId, "limit-2", { choice: "Stop" });
        const stopped = yield* workflows.waitFor(runId, status("stopped"));
        assert.equal(stopped.detail, "stopped by you after 1 rounds");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("without a runner configured, checks are skipped and never fabricate a pass", () =>
  Effect.gen(function* () {
    const stores = emptyStores();
    seed(stores);
    const { agents, boot } = yield* harness(stores, { noRunner: true });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* startRun(workflows);
        yield* agents.end(runId, "dev@1/0", { output: workOutput });
        const verify = yield* agents.started(runId, "verify@1/0");
        assert.include(
          verify.prompt,
          "- tests: skipped (exit none) - No deterministic check runner configured",
        );
        yield* agents.end(runId, "verify@1/0", {
          output: { verdict: "verified", summary: "proven", findings: [], evidence: [] },
        });
        const done = yield* workflows.waitFor(runId, status("completed"));
        const result = done.result as {
          report: { deterministicChecks: ReadonlyArray<{ status: string; summary: string }> };
        };
        const [firstCheck] = result.report.deterministicChecks;
        assert.equal(firstCheck?.status, "skipped");
        assert.equal(firstCheck?.summary, "No deterministic check runner configured");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
