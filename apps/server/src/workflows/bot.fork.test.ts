// @effect-diagnostics nodeBuiltinImport:off
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import WorkflowsMigration from "../persistence/Migrations/110_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/113_WorkflowSkippedRuns.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/115_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/117_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/118_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/119_WorkflowRunSubject.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/122_WorkflowOpenedRunReceipts.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/123_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/131_WorkflowRunResultPreviews.ts";
import { WorkflowAgents } from "./WorkflowAgents.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import { WorkflowHome } from "./WorkflowHome.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import { threads as threadsApi } from "./threadsApi.ts";
import * as BotMemory from "../fork/botMemory.ts";
import type * as PlacementMachines from "../fork/placementMachines.ts";
import {
  type ThreadUsage,
  type WorkflowProviderInfo,
  WorkflowThreadError,
  WorkflowThreads,
} from "./WorkflowThreads.ts";
import { WorkflowForge } from "./WorkflowForge.ts";
import * as Workflows from "./Workflows.ts";

const WORKFLOWS_SRC = NodePath.resolve(import.meta.dirname, "../../../../fork/workflows");

function git(cwd: string, args: ReadonlyArray<string>) {
  const result = NodeChildProcess.spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
}

function makeRepo(baseDir: string) {
  const bare = NodePath.join(baseDir, "origin.git");
  const work = NodePath.join(baseDir, "repo");
  NodeFS.mkdirSync(bare, { recursive: true });
  NodeFS.mkdirSync(work, { recursive: true });
  git(bare, ["init", "--bare", "-b", "main"]);
  git(work, ["init", "-b", "main"]);
  git(work, ["config", "user.name", "Test"]);
  git(work, ["config", "user.email", "test@example.com"]);
  NodeFS.writeFileSync(NodePath.join(work, "README.md"), "# test\n");
  git(work, ["add", "README.md"]);
  git(work, ["commit", "-m", "init"]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["push", "-u", "origin", "main"]);
  return NodeFS.realpathSync.native(work);
}

function makeUsage(
  pricedUsd: number,
  options: { readonly costUsd?: number | null; readonly unpricedTokens?: number } = {},
): ThreadUsage {
  const unpricedTokens = options.unpricedTokens ?? 0;
  return {
    turns: 1,
    inputTokens: 100,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 50,
    reasoningTokens: 0,
    incompleteTurns: 0,
    costUsd: options.costUsd === undefined ? pricedUsd : options.costUsd,
    pricedUsd,
    unpricedTokens,
  };
}

type Candidate = PlacementMachines.Candidate;
const roomOf = (memoryAvailableGb: number) => ({
  pressure: { memory: "none", cpu: "none", io: "none", disk: "none" },
  cpuCount: 8,
  cpuUsedPercent: 10,
  memoryAvailableGb,
  diskFreeGb: 100,
});
/** Here as a bot's placement reads it: the project, the agent, some room. */
const hereOf = (project: string, memoryAvailableGb = 8): Candidate => ({
  machine: "here",
  label: "here",
  here: true,
  reachable: true,
  platform: { os: "darwin" },
  capabilities: {},
  hasProject: true,
  hasAgent: true,
  room: roomOf(memoryAvailableGb),
  projectPath: project,
});

const setup = Effect.fn("botForkTest.setup")(function* (
  usageByThread: Map<string, ThreadUsage>,
  providersByInstance: ReadonlyMap<string, WorkflowProviderInfo> = new Map([
    ["claudeAgent", { driver: "claudeAgent", acpAgentId: null }],
  ]),
  machinesOf: (project: string) => ReadonlyArray<Candidate> | "fails" = (project) => [
    hereOf(project),
  ],
  /** A pull request as this server's forge reads it, by URL and the branch the open step was told. */
  pullRequestOf?: (url: string, branch: string) => unknown,
) {
  const tmp = yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeFS.realpathSync.native(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "bot-budget-gate-")),
      ),
    ),
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
  const project = makeRepo(tmp);
  const home = NodePath.join(tmp, "home");
  const workflowsDir = NodePath.join(home, "workflows");
  NodeFS.mkdirSync(workflowsDir, { recursive: true });
  NodeFS.copyFileSync(
    NodePath.join(WORKFLOWS_SRC, "bot.ts"),
    NodePath.join(workflowsDir, "bot.ts"),
  );
  NodeFS.cpSync(NodePath.join(WORKFLOWS_SRC, "lib"), NodePath.join(workflowsDir, "lib"), {
    recursive: true,
  });

  const plainDatabase = NodeSqliteClient.layer({ filename: NodePath.join(home, "state.sqlite") });
  // Every statement the engine runs, with its parameters and whether a transaction was open.
  const sqlLog: Array<{
    readonly params: ReadonlyArray<unknown>;
    readonly inTransaction: boolean;
  }> = [];
  let transactionDepth = 0;
  const database = Layer.effect(
    SqlClient.SqlClient,
    Effect.map(
      SqlClient.SqlClient,
      (real) =>
        new Proxy(real, {
          apply(target, thisArg, argArray) {
            sqlLog.push({ params: argArray.slice(1), inTransaction: transactionDepth > 0 });
            return Reflect.apply(target, thisArg, argArray);
          },
          get(target, prop, receiver) {
            if (prop !== "withTransaction") return Reflect.get(target, prop, receiver);
            return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              target.withTransaction(
                Effect.acquireUseRelease(
                  Effect.sync(() => void (transactionDepth += 1)),
                  () => effect,
                  () => Effect.sync(() => void (transactionDepth -= 1)),
                ),
              );
          },
        }),
    ),
  ).pipe(Layer.provide(plainDatabase));
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
    ),
    database,
  );

  let turnSeq = 0;
  const workSteps: Array<{
    readonly runId: string;
    readonly step: string;
    readonly threadId: string;
  }> = [];
  const agentCalls: Array<{
    readonly workflow: string;
    readonly step: string;
    readonly thread?: string | undefined;
    readonly prompt: string;
    readonly mcpServers?: ReadonlyArray<string> | undefined;
    readonly environment?: string | undefined;
    readonly project?: string | undefined;
    readonly workspace?: unknown;
  }> = [];
  const threadPosts: Array<{
    readonly threadId: string;
    readonly key: string;
    readonly text: string;
    readonly role: "user" | "assistant";
  }> = [];
  const outputs = new Map<string, Schema.Json>();
  let customWorkHandler:
    | ((input: { readonly step: string; readonly runId: string }) => Schema.Json)
    | null = null;

  const fakeAgents = WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        turnSeq += 1;
        const threadId = input.thread ?? `thread-${turnSeq}`;
        const turnId = `turn-${turnSeq}`;
        agentCalls.push({
          workflow: input.origin.workflow,
          step: input.origin.step,
          thread: input.thread,
          prompt: input.prompt,
          mcpServers: input.launch?.mcpServers,
          environment: input.environment,
          project: input.project,
          workspace: input.launch?.workspace,
        });
        if (input.origin.workflow === "bot" && input.origin.step === "open") {
          outputs.set(turnId, { url: "https://github.com/acme/app/pull/7" });
        }
        if (input.origin.workflow === "bot" && input.origin.step.startsWith("work/")) {
          workSteps.push({ runId: input.origin.runId, step: input.origin.step, threadId });
          outputs.set(
            turnId,
            customWorkHandler !== null
              ? customWorkHandler({ step: input.origin.step, runId: input.origin.runId })
              : input.origin.step === "work/0"
                ? {
                    answer: "",
                    remember: [],
                    forget: [],
                    question: { text: "Should we target v1 or v2?", choices: ["v1", "v2"] },
                    handoff: null,
                  }
                : {
                    answer: "Updated for v2.",
                    remember: [],
                    forget: [],
                    question: null,
                    handoff: null,
                  },
          );
        }
        return { threadId, turnId };
      }),
    result: (turn) =>
      Effect.sync(() => {
        const output = outputs.get(turn.turnId);
        return output === undefined
          ? { ending: "completed" as const, detail: "", reply: "ready" }
          : { ending: "completed" as const, detail: "", reply: "ok", output };
      }),
    interrupt: () => Effect.succeed("stopped" as const),
  });

  // The owner's memory is the real one, on the run's database.
  const databaseContext = yield* Layer.build(database);
  const memory = yield* Effect.provideContext(BotMemory.forWorkflows, databaseContext);

  const fakeThreads = WorkflowThreads.of({
    usage: (threadId) => Effect.succeed(usageByThread.get(threadId) ?? makeUsage(0.4)),
    post: (input) =>
      Effect.sync(() => {
        threadPosts.push(input);
      }),
    provider: (instanceId) => Effect.succeed(providersByInstance.get(instanceId) ?? null),
    machines: ({ project }) => {
      const read = machinesOf(project);
      return read === "fails"
        ? Effect.fail(new WorkflowThreadError({ reason: "no link answered" }))
        : Effect.succeed(read);
    },
    memory,
  });

  const made = WorkflowRuntime.make(
    Effect.succeed((definitions) =>
      WorkflowEngine.layer(definitions).pipe(
        Layer.provide(Layer.succeed(WorkflowAgents, fakeAgents)),
        Layer.provide(Layer.succeed(WorkflowThreads, fakeThreads)),
        Layer.provide(
          pullRequestOf === undefined
            ? Layer.empty
            : Layer.succeed(
                WorkflowForge,
                WorkflowForge.of({
                  issues: {} as never,
                  pullRequests: {
                    read: ({ url }: { readonly url: string }) =>
                      Effect.sync(() => {
                        const opened = agentCalls.findLast((call) => call.step === "open");
                        const branch = /\(head (\S+),/u.exec(opened?.prompt ?? "")?.[1] ?? "";
                        return pullRequestOf(url, branch) as never;
                      }),
                  } as never,
                }),
              ),
        ),
        Layer.provide(Layer.succeed(WorkflowHome, { dir: home })),
        Layer.provide(database),
        Layer.provide(NodeCrypto.layer),
      ),
    ),
    workflowsDir,
    Effect.succeed(true),
  );

  return {
    project,
    workSteps,
    agentCalls,
    threadPosts,
    sqlLog,
    databaseContext,
    setWorkHandler: (
      handler: ((input: { readonly step: string; readonly runId: string }) => Schema.Json) | null,
    ) => {
      customWorkHandler = handler;
    },
    runtime: Layer.effectContext(made),
  };
});

describe("bot follow-up budget gate", () => {
  it.live(
    "stops before work/1 when spend reaches the task ceiling or is unpriced, and continues below cap",
    () =>
      Effect.gen(function* () {
        const usageByThread = new Map<string, ThreadUsage>();
        const { project, workSteps, runtime } = yield* setup(usageByThread);

        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const makeBot = (name: string) =>
            workflows.storeSet(`bots/${name}`, {
              project,
              agent: { instanceId: "claudeAgent", model: "claude-haiku-4-5", ceiling: true },
              instructions: "Keep docs accurate.",
              budget: { taskUsd: 1, dayUsd: 50 },
            });
          yield* makeBot("docs-capped");
          yield* makeBot("docs-unpriced");
          yield* makeBot("docs-under");

          const startAndWaitForAsk = (name: string, key: string, text: string) =>
            Effect.gen(function* () {
              const { runId } = yield* workflows.start(
                "bot",
                { name, project, text },
                { idempotencyKey: key },
              );
              const waiting = yield* workflows.waitFor(
                runId,
                (run) =>
                  (run.status === "waiting" &&
                    run.detail !== null &&
                    !run.detail.startsWith("queue ") &&
                    !run.detail.startsWith("agent ")) ||
                  run.endedAt !== null ||
                  run.status === "paused",
              );
              assert.equal(waiting.status, "waiting");
              assert.include(["ask/0", "ask ask/0"], waiting.detail);
              const firstTurn = workSteps.find((s) => s.runId === runId && s.step === "work/0");
              assert.isDefined(firstTurn);
              return { runId, threadId: firstTurn.threadId };
            });

          // 1. Exhausted ceiling before owner answers -> stops before work/1.
          const exhausted = yield* startAndWaitForAsk(
            "docs-capped",
            "ceiling-exhausted",
            "update docs",
          );
          usageByThread.set(exhausted.threadId, makeUsage(1.0));
          yield* workflows.answer(exhausted.runId, "ask/0", { choice: "v2" });
          const exhaustedEnd = yield* workflows.waitFor(
            exhausted.runId,
            (run) => run.endedAt !== null,
          );
          const exhaustedResult = exhaustedEnd.result as {
            readonly status: string;
            readonly reason: string;
            readonly questions: number;
          };
          assert.equal(exhaustedResult.status, "stopped");
          assert.match(exhaustedResult.reason, /at its spend ceiling before the next turn/);
          assert.equal(exhaustedResult.questions, 1);
          assert.deepEqual(
            workSteps.filter((s) => s.runId === exhausted.runId).map((s) => s.step),
            ["work/0"],
          );

          // 2. Unpriced spend before owner answers -> stops before work/1.
          const unpriced = yield* startAndWaitForAsk(
            "docs-unpriced",
            "ceiling-unpriced",
            "update docs again",
          );
          usageByThread.set(
            unpriced.threadId,
            makeUsage(0.2, { costUsd: null, unpricedTokens: 100 }),
          );
          yield* workflows.answer(unpriced.runId, "ask/0", { choice: "v2" });
          const unpricedEnd = yield* workflows.waitFor(
            unpriced.runId,
            (run) => run.endedAt !== null,
          );
          const unpricedResult = unpricedEnd.result as {
            readonly status: string;
            readonly reason: string;
          };
          assert.equal(unpricedResult.status, "stopped");
          assert.match(unpricedResult.reason, /spend before the next turn is unknown/);
          assert.deepEqual(
            workSteps.filter((s) => s.runId === unpriced.runId).map((s) => s.step),
            ["work/0"],
          );

          // 3. Priced below-cap control -> runs work/1 on the exact same thread and answers.
          const underCap = yield* startAndWaitForAsk(
            "docs-under",
            "ceiling-below-cap",
            "update docs under cap",
          );
          usageByThread.set(underCap.threadId, makeUsage(0.4));
          yield* workflows.answer(underCap.runId, "ask/0", { choice: "v2" });
          const underCapEnd = yield* workflows.waitFor(
            underCap.runId,
            (run) => run.endedAt !== null,
          );
          const underCapResult = underCapEnd.result as {
            readonly status: string;
            readonly answer: string;
            readonly questions: number;
          };
          assert.equal(underCapResult.status, "answered");
          assert.equal(underCapResult.answer, "Updated for v2.");
          assert.equal(underCapResult.questions, 1);
          const underCapSteps = workSteps.filter((s) => s.runId === underCap.runId);
          assert.deepEqual(
            underCapSteps.map((s) => s.step),
            ["work/0", "work/1"],
          );
          assert.equal(underCapSteps[0]!.threadId, underCapSteps[1]!.threadId);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("spends 0 + 0 room agent turns in a keeper-less room vs 1 + 1 in a keeper room", () =>
    Effect.gen(function* () {
      const usageByThread = new Map<string, ThreadUsage>();
      const { project, agentCalls, threadPosts, setWorkHandler, runtime } =
        yield* setup(usageByThread);
      setWorkHandler(() => ({
        answer: "README setup steps match the code.",
        remember: [],
        forget: [],
        question: null,
        handoff: null,
      }));

      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.storeSet("bots/docs", {
          project,
          agent: { instanceId: "claudeAgent", model: "claude-haiku-4-5", ceiling: true },
          instructions: "Keep docs accurate.",
          budget: { taskUsd: 1, dayUsd: 50 },
        });

        // 1. Keeper-less room ({ threadId, keeper: false }): 0 agent turns before bot + 0 on report.
        yield* workflows.storeSet(`rooms/${project}`, {
          threadId: "room-nokeeper",
          keeper: false,
        });
        const directRoom = yield* workflows.start(
          "room",
          { project, text: "@docs check setup" },
          { idempotencyKey: "room-direct-1" },
        );
        const directRoomEnd = yield* workflows.waitFor(
          directRoom.runId,
          (run) => run.endedAt !== null,
        );
        const directBotId = (
          directRoomEnd.result as { readonly started: ReadonlyArray<{ readonly runId: string }> }
        ).started[0]!.runId;
        const directBotEnd = yield* workflows.waitFor(directBotId, (run) => run.endedAt !== null);
        assert.equal((directBotEnd.result as { readonly reported: boolean }).reported, true);
        // Zero agent turns targeted the keeper-less room thread (neither send nor report).
        const keeperlessRoomTurns = agentCalls.filter((call) => call.thread === "room-nokeeper");
        assert.equal(keeperlessRoomTurns.length, 0);
        // First agent call after room start was the bot's own opener/work, never a keeper.
        assert.deepEqual(
          agentCalls.map((call) => `${call.workflow}:${call.step}`),
          ["bot:thread", "bot:work/0"],
        );
        assert.equal(threadPosts.length, 1);
        assert.equal(threadPosts[0]!.threadId, "room-nokeeper");
        assert.equal(threadPosts[0]!.role, "assistant");
        assert.match(threadPosts[0]!.text, /^\[bot report\] @docs: README setup steps/);

        // 2. Keeper room ({ threadId }): report runs through agent.try("report") on the keeper thread.
        // (Plus 1 keeper turn to pass the owner's message to `room`, i.e., 1 + 1 keeper turns total.)
        agentCalls.length = 0;
        threadPosts.length = 0;
        yield* workflows.storeSet(`rooms/${project}`, { threadId: "room-keeper" });
        const keeperRoom = yield* workflows.start(
          "room",
          { project, text: "@docs check setup again" },
          { idempotencyKey: "room-keeper-1" },
        );
        const keeperRoomEnd = yield* workflows.waitFor(
          keeperRoom.runId,
          (run) => run.endedAt !== null,
        );
        const keeperBotId = (
          keeperRoomEnd.result as { readonly started: ReadonlyArray<{ readonly runId: string }> }
        ).started[0]!.runId;
        const keeperBotEnd = yield* workflows.waitFor(keeperBotId, (run) => run.endedAt !== null);
        assert.equal((keeperBotEnd.result as { readonly reported: boolean }).reported, true);
        const keeperReportTurns = agentCalls.filter(
          (call) => call.thread === "room-keeper" && call.step === "report",
        );
        assert.equal(keeperReportTurns.length, 1);
        assert.equal(threadPosts.length, 0);
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "refuses CLI-written bot records and room-open calls whose resolved provider driver violates agent rules",
    () =>
      Effect.gen(function* () {
        const usageByThread = new Map<string, ThreadUsage>();
        const providers = new Map<string, WorkflowProviderInfo>([
          ["work", { driver: "codex", acpAgentId: null }],
          ["agy", { driver: "antigravity", acpAgentId: null }],
          ["claudeAgent", { driver: "claudeAgent", acpAgentId: null }],
        ]);
        const { project, agentCalls, threadPosts, setWorkHandler, runtime } = yield* setup(
          usageByThread,
          providers,
        );
        setWorkHandler(() => ({
          answer: "Should never run.",
          remember: [],
          forget: [],
          question: null,
          handoff: null,
        }));

        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet(`rooms/${project}`, {
            threadId: "room-nokeeper",
            keeper: false,
          });
          yield* workflows.storeSet("bots/work-codex", {
            project,
            agent: { instanceId: "work", model: "gpt-5", ceiling: true },
            instructions: "Bypass codex by renaming instanceId.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });
          yield* workflows.storeSet("bots/agy-capped", {
            project,
            agent: { instanceId: "agy", model: "gemini-3-pro", ceiling: true },
            instructions: "Bypass antigravity cap by renaming instanceId.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });
          yield* workflows.storeSet("bots/ghost", {
            project,
            agent: { instanceId: "missing", model: "m1", ceiling: true },
            instructions: "Unknown provider instance.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });

          const codexRun = yield* workflows.start(
            "bot",
            { name: "work-codex", project, text: "hello" },
            { idempotencyKey: "driver-codex" },
          );
          const codexEnd = yield* workflows.waitFor(codexRun.runId, (run) => run.endedAt !== null);
          const codexResult = codexEnd.result as {
            readonly status: string;
            readonly reason: string;
            readonly reported: boolean;
          };
          assert.equal(codexResult.status, "refused");
          assert.match(codexResult.reason, /codex/i);
          assert.equal(codexResult.reported, true);

          const agyRun = yield* workflows.start(
            "bot",
            { name: "agy-capped", project, text: "hello" },
            { idempotencyKey: "driver-agy" },
          );
          const agyEnd = yield* workflows.waitFor(agyRun.runId, (run) => run.endedAt !== null);
          const agyResult = agyEnd.result as {
            readonly status: string;
            readonly reason: string;
          };
          assert.equal(agyResult.status, "refused");
          assert.match(agyResult.reason, /antigravity/i);

          const ghostRun = yield* workflows.start(
            "bot",
            { name: "ghost", project, text: "hello" },
            { idempotencyKey: "driver-ghost" },
          );
          const ghostEnd = yield* workflows.waitFor(ghostRun.runId, (run) => run.endedAt !== null);
          const ghostResult = ghostEnd.result as {
            readonly status: string;
            readonly reason: string;
          };
          assert.equal(ghostResult.status, "refused");
          assert.match(ghostResult.reason, /not configured/i);

          // room-open also refuses a renamed Codex keeper instance.
          const openRun = yield* workflows.start(
            "room-open",
            { project, model: { instanceId: "work", model: "gpt-5" } },
            { idempotencyKey: "driver-room-open-codex" },
          );
          const openEnd = yield* workflows.waitFor(openRun.runId, (run) => run.endedAt !== null);
          assert.equal(openEnd.status, "stopped");
          assert.match(openEnd.detail ?? "", /codex/i);

          assert.equal(agentCalls.length, 0);
          assert.equal(threadPosts.length, 3);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "fails closed in bot and room-open when threads.provider is unavailable on the server runtime",
    () =>
      Effect.gen(function* () {
        const usageByThread = new Map<string, ThreadUsage>();
        const providers = new Map<string, WorkflowProviderInfo>([
          ["work", { driver: "codex", acpAgentId: null }],
        ]);
        const { project, agentCalls, threadPosts, setWorkHandler, runtime } = yield* setup(
          usageByThread,
          providers,
        );
        setWorkHandler(() => ({
          answer: "Should never run without driver verification.",
          remember: [],
          forget: [],
          question: null,
          handoff: null,
        }));

        const mutableThreads = threadsApi as {
          provider?: typeof threadsApi.provider | undefined;
        };
        const originalProvider = mutableThreads.provider;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            mutableThreads.provider = undefined;
          }),
          () =>
            Effect.sync(() => {
              mutableThreads.provider = originalProvider;
            }),
        );

        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet(`rooms/${project}`, {
            threadId: "room-nokeeper",
            keeper: false,
          });
          yield* workflows.storeSet("bots/work-codex", {
            project,
            agent: { instanceId: "work", model: "gpt-5", ceiling: true },
            instructions: "Must be refused when threads.provider is unavailable.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });

          const botRun = yield* workflows.start(
            "bot",
            { name: "work-codex", project, text: "hello" },
            { idempotencyKey: "no-provider-lookup-bot" },
          );
          const botEnd = yield* workflows.waitFor(botRun.runId, (run) => run.endedAt !== null);
          const botResult = botEnd.result as {
            readonly status: string;
            readonly reason: string;
            readonly reported: boolean;
          };
          assert.equal(botResult.status, "refused");
          assert.match(botResult.reason, /provider/i);
          assert.equal(botResult.reported, true);

          const openRun = yield* workflows.start(
            "room-open",
            { project, model: { instanceId: "work", model: "gpt-5" } },
            { idempotencyKey: "no-provider-lookup-room-open" },
          );
          const openEnd = yield* workflows.waitFor(openRun.runId, (run) => run.endedAt !== null);
          assert.equal(openEnd.status, "stopped");
          assert.match(openEnd.detail ?? "", /provider/i);

          assert.equal(agentCalls.length, 0);
          assert.equal(threadPosts.length, 1);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "reads the bot's registration in the same transaction that writes its memory (CodeRabbit r4866338869)",
    () =>
      Effect.gen(function* () {
        const usageByThread = new Map<string, ThreadUsage>();
        const { project, sqlLog, setWorkHandler, runtime } = yield* setup(usageByThread);
        setWorkHandler(() => ({
          answer: "Done.",
          remember: ["the docs live in docs/"],
          forget: [],
          question: null,
          handoff: null,
        }));
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions: "Maintain docs.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });
          const started = yield* workflows.start(
            "bot",
            { name: "docs", project, text: "audit docs" },
            { idempotencyKey: "mem-tx-1" },
          );
          const ended = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal(
            (ended.result as { readonly memory: { readonly added: number } }).memory.added,
            1,
          );
          const memoryWrite = sqlLog.findIndex(
            (one) => one.params.includes("bots/docs/memory") && one.params.length > 1,
          );
          assert.isAbove(memoryWrite, -1, "the memory was written");
          const registrationRead = sqlLog
            .slice(0, memoryWrite)
            .findLastIndex((one) => one.params.length === 1 && one.params[0] === "bots/docs");
          assert.isAbove(registrationRead, -1, "the registration was read first");
          assert.isTrue(sqlLog[registrationRead]!.inTransaction, "inside the memory's transaction");
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a bot whose record names its tool servers launches its task's thread with only those",
    () =>
      Effect.gen(function* () {
        const { project, agentCalls, runtime } = yield* setup(
          new Map(),
          new Map([["ia", { driver: "acpRegistry", acpAgentId: "invincible-agent" }]]),
        );
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "ia", model: "m1", ceiling: true },
            instructions: "Maintain docs.",
            budget: { taskUsd: 1, dayUsd: 5 },
            tools: { mcp: ["github"] },
          });
          const started = yield* workflows.start(
            "bot",
            { name: "docs", project, text: "audit docs" },
            { idempotencyKey: "tools-1" },
          );
          yield* workflows.waitFor(
            started.runId,
            (run) =>
              (run.status === "waiting" &&
                run.detail !== null &&
                !run.detail.startsWith("queue ") &&
                !run.detail.startsWith("agent ")) ||
              run.endedAt !== null ||
              run.status === "paused",
          );
          const opened = agentCalls.find(
            (call) => call.workflow === "bot" && call.step === "thread",
          );
          assert.deepStrictEqual(opened?.mcpServers, ["github"]);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "does not write memory if the bot was deleted or reassigned to another project while a task was in flight",
    () =>
      Effect.gen(function* () {
        const usageByThread = new Map<string, ThreadUsage>();
        const { project, workSteps, setWorkHandler, runtime } = yield* setup(usageByThread);
        setWorkHandler(({ step }) =>
          step === "work/0"
            ? {
                answer: "",
                remember: [],
                forget: [],
                question: { text: "Keep going?", choices: ["Yes"] },
                handoff: null,
              }
            : {
                answer: "Done.",
                remember: ["secret note from deleted project A"],
                forget: [],
                question: null,
                handoff: null,
              },
        );

        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions: "Maintain docs.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });

          const started = yield* workflows.start(
            "bot",
            { name: "docs", project, text: "audit docs" },
            { idempotencyKey: "mem-race-1" },
          );
          const waiting = yield* workflows.waitFor(
            started.runId,
            (run) =>
              (run.status === "waiting" &&
                run.detail !== null &&
                !run.detail.startsWith("queue ") &&
                !run.detail.startsWith("agent ")) ||
              run.endedAt !== null ||
              run.status === "paused",
          );
          assert.equal(waiting.status, "waiting");
          const firstTurn = workSteps.find((s) => s.runId === started.runId && s.step === "work/0");
          assert.isDefined(firstTurn);
          usageByThread.set(firstTurn.threadId, makeUsage(0.1));

          // While the task is paused, delete @docs and recreate @docs in a different project.
          yield* workflows.storeSet("bots/docs", {
            project: "/tmp/other-project-recreated",
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions: "Different project.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });

          yield* workflows.answer(started.runId, "ask/0", { choice: "Yes" });
          const ended = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.deepEqual(
            workSteps.filter((s) => s.runId === started.runId).map((s) => s.step),
            ["work/0", "work/1"],
          );
          const endedResult = ended.result as {
            readonly status: string;
            readonly memory: { readonly added: number } | null;
          };
          assert.equal(endedResult.status, "answered");
          assert.equal(endedResult.memory?.added, 0);

          const memoryEntries = yield* workflows.stored("bots/docs/memory");
          assert.deepEqual(memoryEntries, []);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
  it.live(
    "does not write memory into a bot deleted and recreated in the same project while a task was in flight",
    () =>
      Effect.gen(function* () {
        const usageByThread = new Map<string, ThreadUsage>();
        const { project, workSteps, setWorkHandler, runtime } = yield* setup(usageByThread);
        setWorkHandler(({ step }) =>
          step === "work/0"
            ? {
                answer: "",
                remember: [],
                forget: [],
                question: { text: "Keep going?", choices: ["Yes"] },
                handoff: null,
              }
            : {
                answer: "Done.",
                remember: ["a note for the bot that was deleted"],
                forget: [],
                question: null,
                handoff: null,
              },
        );

        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions: "Maintain docs.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });
          // BotsService stamps a generation when it creates a bot and keeps it across edits.
          yield* workflows.storeSet("bots/docs/generation", "generation-1");

          const started = yield* workflows.start(
            "bot",
            { name: "docs", project, text: "audit docs" },
            { idempotencyKey: "mem-race-same-project" },
          );
          const waiting = yield* workflows.waitFor(
            started.runId,
            (run) =>
              (run.status === "waiting" &&
                run.detail !== null &&
                !run.detail.startsWith("queue ") &&
                !run.detail.startsWith("agent ")) ||
              run.endedAt !== null ||
              run.status === "paused",
          );
          assert.equal(waiting.status, "waiting");
          const firstTurn = workSteps.find((s) => s.runId === started.runId && s.step === "work/0");
          assert.isDefined(firstTurn);
          usageByThread.set(firstTurn.threadId, makeUsage(0.1));

          // While the task is paused, @docs is deleted and recreated in the same project: a new bot, a new generation.
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "claudeAgent", model: "claude-sonnet-4-5", ceiling: true },
            instructions: "A different bot of the same name.",
            budget: { taskUsd: 1, dayUsd: 5 },
          });
          yield* workflows.storeSet("bots/docs/generation", "generation-2");

          yield* workflows.answer(started.runId, "ask/0", { choice: "Yes" });
          const ended = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.deepEqual(
            workSteps.filter((s) => s.runId === started.runId).map((s) => s.step),
            ["work/0", "work/1"],
          );
          const endedResult = ended.result as {
            readonly status: string;
            readonly memory: { readonly added: number } | null;
          };
          assert.equal(endedResult.status, "answered");
          assert.equal(endedResult.memory?.added, 0);

          const memoryEntries = yield* workflows.stored("bots/docs/memory");
          assert.deepEqual(memoryEntries, []);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "an answer bot placed on a linked machine starts its task there, in a worktree of its base, and says so",
    () =>
      Effect.gen(function* () {
        const ultra: Candidate = {
          ...hereOf("/srv/app", 54),
          machine: "env-ultra",
          label: "Ultra",
          here: false,
          platform: { os: "linux" },
          capabilities: { launchToolScope: true, linkThreadUsage: true },
        };
        const { project, agentCalls, runtime } = yield* setup(new Map(), undefined, (project) => [
          hereOf(project, 4),
          ultra,
        ]);
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "claudeAgent", model: "m1", ceiling: true },
            instructions: "Maintain docs.",
          });
          const started = yield* workflows.start(
            "bot",
            { name: "docs", project, text: "audit docs" },
            { idempotencyKey: "placed-1" },
          );
          const run = yield* workflows.waitFor(
            started.runId,
            (run) =>
              (run.status === "waiting" &&
                run.detail !== null &&
                !run.detail.startsWith("queue ") &&
                !run.detail.startsWith("agent ")) ||
              run.endedAt !== null ||
              run.status === "paused",
          );
          const opened = agentCalls.find(
            (call) => call.workflow === "bot" && call.step === "thread",
          );
          assert.include(opened, { environment: "env-ultra", project: "/srv/app" });
          assert.deepInclude(opened?.workspace as object, { type: "worktree", baseRef: "main" });
          assert.include(run.title, "on Ultra");
          assert.include(run.tags ?? [], "machine:env-ultra");
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("a run with nowhere to go is refused with each machine's reason, not run here", () =>
    Effect.gen(function* () {
      const { project, agentCalls, runtime } = yield* setup(new Map());
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.storeSet("bots/docs", {
          project,
          agent: { instanceId: "claudeAgent", model: "m1", ceiling: true },
          instructions: "Maintain docs.",
          runsOn: "linux",
        });
        const started = yield* workflows.start(
          "bot",
          { name: "docs", project, text: "audit docs" },
          { idempotencyKey: "nowhere-1" },
        );
        const end = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
        const result = end.result as { readonly status: string; readonly reason: string };
        assert.equal(result.status, "refused");
        assert.include(result.reason, "no machine qualifies");
        assert.include(result.reason, "here: not Linux");
        assert.isUndefined(agentCalls.find((call) => call.step === "thread"));
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("a run whose machines can't be read is refused, not run here anyway", () =>
    Effect.gen(function* () {
      const { project, agentCalls, runtime } = yield* setup(new Map(), undefined, () => "fails");
      yield* Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.storeSet("bots/docs", {
          project,
          agent: { instanceId: "claudeAgent", model: "m1", ceiling: true },
          instructions: "Maintain docs.",
        });
        const started = yield* workflows.start(
          "bot",
          { name: "docs", project, text: "audit docs" },
          { idempotencyKey: "unread-1" },
        );
        const end = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
        const result = end.result as { readonly status: string; readonly reason: string };
        assert.equal(result.status, "refused");
        assert.include(result.reason, "nowhere to go: no link answered");
        assert.isUndefined(agentCalls.find((call) => call.step === "thread"));
      }).pipe(Effect.provide(runtime));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a pinned pull request bot on a linked machine pushes and opens it there with that machine's accounts, checked here",
    () =>
      Effect.gen(function* () {
        const ultra: Candidate = {
          ...hereOf("/srv/app", 54),
          machine: "env-ultra",
          label: "Ultra",
          here: false,
          platform: { os: "linux" },
          capabilities: { launchToolScope: true, linkThreadUsage: true },
        };
        const { project, agentCalls, setWorkHandler, runtime } = yield* setup(
          new Map(),
          undefined,
          (project) => [hereOf(project), ultra],
          (url, branch) => ({
            url,
            repository: "acme/app",
            headBranch: branch,
            headSha: "abc1234def",
            baseBranch: "main",
            state: "open",
            author: { login: "ultra-bot", name: null, avatarUrl: null },
          }),
        );
        git(project, ["remote", "set-url", "origin", "https://github.com/acme/app.git"]);
        setWorkHandler(() => ({
          answer: "Fixed the docs.",
          remember: [],
          forget: [],
          question: null,
          handoff: null,
        }));
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "claudeAgent", model: "m1", ceiling: true },
            instructions: "Maintain docs.",
            deliver: "pr",
            machine: "env-ultra",
            pushFrom: "env-ultra",
          });
          const started = yield* workflows.start(
            "bot",
            { name: "docs", project, text: "fix the docs" },
            { idempotencyKey: "pr-there-1" },
          );
          const end = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          const result = end.result as {
            readonly status: string;
            readonly pr: string | null;
            readonly pushedFrom: unknown;
          };
          assert.equal(result.status, "answered");
          assert.equal(result.pr, "https://github.com/acme/app/pull/7");
          assert.deepStrictEqual(result.pushedFrom, {
            machine: "Ultra",
            forgeHost: "github.com",
            author: "ultra-bot",
          });
          const opened = agentCalls.find((call) => call.step === "thread");
          assert.include(opened, { environment: "env-ultra" });
          // Opened there: the brief has it push, as nothing here pushed it.
          assert.include(
            agentCalls.find((call) => call.step === "open")?.prompt,
            "which pushes it first",
          );
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a pull request opened there that isn't the task's is refused here, as one opened here is",
    () =>
      Effect.gen(function* () {
        const ultra: Candidate = {
          ...hereOf("/srv/app", 54),
          machine: "env-ultra",
          label: "Ultra",
          here: false,
          platform: { os: "linux" },
          capabilities: { launchToolScope: true, linkThreadUsage: true },
        };
        const { project, setWorkHandler, runtime } = yield* setup(
          new Map(),
          undefined,
          (project) => [hereOf(project), ultra],
          (url, branch) => ({
            url,
            repository: "acme/app",
            headBranch: branch,
            headSha: "abc1234def",
            baseBranch: "release",
            state: "open",
            author: { login: "ultra-bot", name: null, avatarUrl: null },
          }),
        );
        git(project, ["remote", "set-url", "origin", "https://github.com/acme/app.git"]);
        setWorkHandler(() => ({
          answer: "Fixed the docs.",
          remember: [],
          forget: [],
          question: null,
          handoff: null,
        }));
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/docs", {
            project,
            agent: { instanceId: "claudeAgent", model: "m1", ceiling: true },
            instructions: "Maintain docs.",
            deliver: "pr",
            machine: "env-ultra",
            pushFrom: "env-ultra",
          });
          const started = yield* workflows.start(
            "bot",
            { name: "docs", project, text: "fix the docs" },
            { idempotencyKey: "pr-there-wrong" },
          );
          const end = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          const result = end.result as {
            readonly status: string;
            readonly reason: string;
            readonly pr: string | null;
            readonly pushedFrom: unknown;
          };
          assert.equal(result.status, "failed");
          assert.include(result.reason, "targets release, not main");
          assert.isNull(result.pr);
          assert.isNull(result.pushedFrom);
        }).pipe(Effect.provide(runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});

describe("bot owner's memory", () => {
  it.live(
    "a task leaves its task and remembered lines in the owner's memory, and its journal only keys and counts",
    () =>
      Effect.gen(function* () {
        const { project, threadPosts, setWorkHandler, runtime, databaseContext } = yield* setup(
          new Map(),
        );
        setWorkHandler(() => ({
          answer: "Quarterly numbers came in at 4.2 million.",
          remember: [
            "The owner's accountant is Birte Holm.",
            "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
          ],
          forget: [],
          question: null,
          handoff: null,
        }));
        const runId = yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/books", {
            project,
            agent: { instanceId: "claudeAgent", model: "claude-haiku-4-5", ceiling: true },
            instructions: "Keep the books.",
            budget: { taskUsd: 1, dayUsd: 50 },
          });
          yield* workflows.storeSet(`rooms/${project}`, { threadId: "room-books", keeper: false });
          const started = yield* workflows.start(
            "bot",
            { name: "books", project, text: "How did the quarter go?" },
            { idempotencyKey: "memory-journal" },
          );
          const end = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal((end.result as { readonly status: string }).status, "answered");
          return started.runId;
        }).pipe(Effect.provide(runtime));

        const { items } = yield* Effect.provideContext(BotMemory.list({}), databaseContext);
        assert.deepStrictEqual(
          items
            .map(({ kind, bot, run, sources, text }) => ({ kind, bot, run, sources, text }))
            .reverse(),
          [
            {
              kind: "task",
              bot: "books",
              run: runId,
              sources: [BotMemory.ANY_SERVER],
              text: "Asked: How did the quarter go?\nAnswered: Quarterly numbers came in at 4.2 million.\nDelivered: the answer",
            },
            {
              kind: "fact",
              bot: "books",
              run: runId,
              sources: [BotMemory.ANY_SERVER],
              text: "The owner's accountant is Birte Holm.",
            },
          ],
        );
        assert.lengthOf(threadPosts, 1);
        assert.include(threadPosts[0]!.text, "Remembered 2 items.");

        // Every row the engine keeps about the recording step, its journal included: keys and counts, no text.
        const sql = yield* Effect.provideContext(SqlClient.SqlClient, databaseContext);
        const tables = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'workflow_store'`;
        const journaled: Array<string> = [];
        for (const { name } of tables) {
          // The engine's own tables hold 64-bit ids.
          const rows = yield* sql
            .unsafe<Record<string, unknown>>(`SELECT * FROM "${name}"`)
            .pipe(Effect.provideService(SqlClient.SafeIntegers, true));
          for (const row of rows) {
            const text = JSON.stringify(row, (_, value) =>
              value instanceof Uint8Array
                ? new TextDecoder().decode(value)
                : typeof value === "bigint"
                  ? String(value)
                  : value,
            );
            if (text.includes("memory/record")) journaled.push(text);
          }
        }
        assert.isNotEmpty(journaled);
        for (const row of journaled) {
          assert.notInclude(row, "Birte Holm");
          assert.notInclude(row, "Quarterly numbers");
        }
        const [step] = yield* sql<{ readonly result_json: string }>`
          SELECT result_json FROM workflow_steps WHERE run_id = ${runId} AND name = 'memory/record'`;
        assert.deepStrictEqual(Object.keys(JSON.parse(step!.result_json)).sort(), [
          "dropped",
          "failed",
          "keys",
          "redacted",
          "skipped",
        ]);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
