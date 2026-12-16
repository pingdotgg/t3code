/* oxlint-disable effecttsgo/node-builtin-import -- workflow engine test sets up temp project and workflow directories on disk */
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SqlClient from "effect/sql/SqlClient";
import * as Deferred from "effect/Deferred";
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
import { normalizeProjectPath } from "../../../../fork/workflows/lib/bot.mjs";
import * as BotMemory from "../fork/botMemory.ts";
import * as BotSeen from "../fork/botSeen.ts";
import { verifiedReport } from "../ownPush/OwnPush.ts";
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

  // What each agent step was about to start with, and holds a test puts on starts and results (a server that stops).
  const startAttempts: Array<{ readonly step: string; readonly prompt: string }> = [];
  const resultAttempts: Array<string> = [];
  const turnSteps = new Map<string, string>();
  let hold: { start?: string; result?: string; reached?: Deferred.Deferred<void> } = {};
  const held = (step: string | undefined) =>
    step === undefined
      ? Effect.void
      : Effect.andThen(
          hold.reached === undefined ? Effect.void : Deferred.succeed(hold.reached, undefined),
          Effect.never,
        );

  const plainAgents = WorkflowAgents.of({
    start: (input) =>
      Effect.sync(() => {
        turnSeq += 1;
        const threadId = input.thread ?? `thread-${turnSeq}`;
        const turnId = `turn-${turnSeq}`;
        turnSteps.set(turnId, input.origin.step);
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

  // A test may hold an agent step's start or result where it is, as a server that stops does.
  const fakeAgents = WorkflowAgents.of({
    ...plainAgents,
    start: (input) =>
      Effect.andThen(
        Effect.suspend(() => {
          startAttempts.push({ step: input.origin.step, prompt: input.prompt });
          return held(hold.start === input.origin.step ? hold.start : undefined);
        }),
        plainAgents.start(input),
      ),
    result: (turn) =>
      Effect.andThen(
        Effect.suspend(() => {
          const step = turnSteps.get(turn.turnId);
          if (step !== undefined) resultAttempts.push(step);
          return held(step !== undefined && hold.result === step ? step : undefined);
        }),
        plainAgents.result(turn),
      ),
  });

  // The owner's memory is the real one, on the run's database.
  const databaseContext = yield* Layer.build(database);
  const memory = yield* Effect.provideContext(BotMemory.forWorkflows, databaseContext);
  // As asked: where the task's thread is, its wall, and whose task it was.
  const seenAsked: Array<unknown> = [];
  let readSeen = (
    seenIn: BotSeen.SeenIn,
  ): Effect.Effect<ReturnType<typeof BotSeen.seenOf>, WorkflowThreadError> =>
    Effect.sync(() => {
      seenAsked.push(seenIn);
      return [] as ReturnType<typeof BotSeen.seenOf>;
    });
  let recallFails: string | null = null;
  let providerLookup = (
    instanceId: string,
  ): Effect.Effect<WorkflowProviderInfo | null, WorkflowThreadError> =>
    Effect.succeed(providersByInstance.get(instanceId) ?? null);

  const fakeThreads = WorkflowThreads.of({
    usage: (threadId) => Effect.succeed(usageByThread.get(threadId) ?? makeUsage(0.4)),
    post: (input) =>
      Effect.sync(() => {
        threadPosts.push(input);
      }),
    provider: (instanceId) => providerLookup(instanceId),
    machines: ({ project }) => {
      const read = machinesOf(project);
      return read === "fails"
        ? Effect.fail(new WorkflowThreadError({ reason: "no link answered" }))
        : Effect.succeed(read);
    },
    memory: {
      // What a task saw, as the server's reader would give it: none unless a test says.
      record: BotSeen.withSeen(memory.record, (seenIn) => readSeen(seenIn)),
      recall: (query) =>
        recallFails === null
          ? memory.recall(query)
          : Effect.fail(new WorkflowThreadError({ reason: recallFails })),
    },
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
    seenAsked,
    setReadSeen: (next: typeof readSeen) => {
      readSeen = next;
    },
    startAttempts,
    resultAttempts,
    /** Holds the start or the result of the named agent step until the server stops; `reached` once it's held. */
    setHold: (next: { start?: string; result?: string; reached?: Deferred.Deferred<void> }) => {
      hold = next;
    },
    setRecallFails: (reason: string | null) => {
      recallFails = reason;
    },
    setProviderLookup: (next: typeof providerLookup) => {
      providerLookup = next;
    },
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

/** A bot run started, and the owner's memory seeded, against the setup's engine. */
const memoryRun = Effect.fn("botForkTest.memoryRun")(function* (
  harness: Effect.Success<ReturnType<typeof setup>>,
  key: string,
  tools?: { readonly mcp: ReadonlyArray<string> },
) {
  const workflows = yield* Workflows.Workflows;
  yield* workflows.storeSet("bots/books", {
    project: harness.project,
    // A wall needs an agent that holds it (BOTS.md, "Tools").
    agent: { instanceId: tools === undefined ? "claudeAgent" : "ia", model: "m1", ceiling: true },
    instructions: "Keep the books.",
    budget: { taskUsd: 1, dayUsd: 50 },
    ...(tools === undefined ? {} : { tools }),
  });
  const started = yield* workflows.start(
    "bot",
    { name: "books", project: harness.project, text: "How did the quarter go?" },
    { idempotencyKey: key },
  );
  return started.runId;
});

const seen = (
  harness: Effect.Success<ReturnType<typeof setup>>,
  text: string,
  sources: ReadonlyArray<string> = [],
) =>
  Effect.provideContext(
    BotMemory.record([
      {
        kind: "seen",
        bot: "mail",
        project: normalizeProjectPath(harness.project),
        run: "earlier",
        sources,
        text,
      },
    ]),
    harness.databaseContext,
  );

const answered = () => ({
  answer: "The quarter went well.",
  remember: [],
  forget: [],
  question: null,
  handoff: null,
});

/** Every row of every table but the store, as text. */
const everyRow = (harness: Effect.Success<ReturnType<typeof setup>>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const tables = yield* sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'workflow_store'`;
    const all: Array<string> = [];
    for (const { name } of tables) {
      // The engine's own tables hold 64-bit ids.
      const rows = yield* sql
        .unsafe<Record<string, unknown>>(`SELECT * FROM "${name}"`)
        .pipe(Effect.provideService(SqlClient.SafeIntegers, true));
      for (const row of rows) {
        all.push(
          JSON.stringify(row, (_, value) =>
            value instanceof Uint8Array
              ? new TextDecoder().decode(value)
              : typeof value === "bigint"
                ? String(value)
                : value,
          ),
        );
      }
    }
    return all;
  }).pipe(Effect.provideContext(harness.databaseContext));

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
            `token ${["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_")}`,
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
          "seen",
          "skipped",
          "unseen",
        ]);
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "work/0's brief is given the owner's memory within the wall, and no journal holds it",
    () =>
      Effect.gen(function* () {
        const harness = yield* setup(
          new Map(),
          new Map([["ia", { driver: "acpRegistry", acpAgentId: "invincible-agent" }]]),
        );
        harness.setWorkHandler(answered);
        yield* seen(harness, "Mail from the auditor: the quarter closed at 4.2 million.", [
          "gmail",
        ]);
        yield* seen(harness, "Issue 12 asks for a cash-flow chart.", ["github"]);
        const runId = yield* Effect.gen(function* () {
          const runId = yield* memoryRun(harness, "recall-walled", { mcp: ["github"] });
          yield* (yield* Workflows.Workflows).waitFor(runId, (run) => run.endedAt !== null);
          return runId;
        }).pipe(Effect.provide(harness.runtime));
        const work = harness.agentCalls.find((call) => call.step === "work/0")!;
        const fence = /^(~{4,})owner-memory$/m.exec(work.prompt)![1]!;
        const inside = work.prompt.split(`\n${fence}`)[1]!;
        assert.include(inside, "Issue 12 asks for a cash-flow chart.");
        assert.notInclude(
          work.prompt,
          "auditor",
          "a walled bot isn't given what came from outside",
        );
        // Nothing the engine keeps, the start's journal (its AgentTurn) included, holds the recalled text.
        const rows = yield* everyRow(harness);
        assert.isTrue(rows.some((row) => row.includes(runId) && row.includes("work/0")));
        for (const row of rows) assert.notInclude(row, "cash-flow chart");
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("a recall that fails says so in the brief, and the task goes on", () =>
    Effect.gen(function* () {
      const harness = yield* setup(new Map());
      harness.setWorkHandler(answered);
      harness.setRecallFails("the store is locked");
      const end = yield* Effect.gen(function* () {
        const runId = yield* memoryRun(harness, "recall-fails");
        return yield* (yield* Workflows.Workflows).waitFor(runId, (run) => run.endedAt !== null);
      }).pipe(Effect.provide(harness.runtime));
      assert.equal((end.result as { readonly status: string }).status, "answered");
      const work = harness.agentCalls.find((call) => call.step === "work/0")!;
      assert.include(work.prompt, "Memory not recalled: the store is locked");
      assert.notMatch(work.prompt, /owner-memory$/m);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live("a restart before work/0's start is journaled reads the memory again as it starts", () =>
    Effect.gen(function* () {
      const harness = yield* setup(new Map());
      harness.setWorkHandler(answered);
      yield* seen(harness, "Seen before the restart.");
      // Closing the first server takes 15 s: effect/cluster gives the run still holding the start its
      // `entityTerminationTimeout` (read once per process from the environment) before interrupting it.
      // A fixed timer the test waits out by event, well inside its 120 s timeout; it doesn't race.
      const reached = yield* Deferred.make<void>();
      harness.setHold({ start: "work/0", reached });
      const runId = yield* Effect.gen(function* () {
        const runId = yield* memoryRun(harness, "restart-before-start");
        yield* Deferred.await(reached);
        return runId;
      }).pipe(Effect.provide(harness.runtime));
      // The server stopped while the start was under way, so nothing of it was journaled.
      yield* seen(harness, "Seen while the server was down.");
      harness.setHold({});
      const end = yield* Effect.gen(function* () {
        return yield* (yield* Workflows.Workflows).waitFor(runId, (run) => run.endedAt !== null);
      }).pipe(Effect.provide(harness.runtime));
      assert.equal((end.result as { readonly status: string }).status, "answered");
      const starts = harness.startAttempts.filter((one) => one.step === "work/0");
      assert.lengthOf(starts, 2);
      assert.notInclude(starts[0]!.prompt, "Seen while the server was down.");
      assert.include(starts[1]!.prompt, "Seen while the server was down.");
      assert.include(starts[1]!.prompt, "Seen before the restart.");
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a restart after work/0's start is journaled keeps its turn, and the brief it was given",
    () =>
      Effect.gen(function* () {
        const harness = yield* setup(new Map());
        harness.setWorkHandler(answered);
        yield* seen(harness, "Seen before the restart.");
        const reached = yield* Deferred.make<void>();
        harness.setHold({ result: "work/0", reached });
        const runId = yield* Effect.gen(function* () {
          const runId = yield* memoryRun(harness, "restart-after-start");
          yield* Deferred.await(reached);
          return runId;
        }).pipe(Effect.provide(harness.runtime));
        yield* seen(harness, "Seen while the server was down.");
        harness.setHold({});
        const end = yield* Effect.gen(function* () {
          return yield* (yield* Workflows.Workflows).waitFor(runId, (run) => run.endedAt !== null);
        }).pipe(Effect.provide(harness.runtime));
        assert.equal((end.result as { readonly status: string }).status, "answered");
        // Started once: the turn the journal names is the one that answered, with the brief it began with.
        const starts = harness.startAttempts.filter((one) => one.step === "work/0");
        assert.lengthOf(starts, 1);
        assert.include(starts[0]!.prompt, "Seen before the restart.");
        assert.notInclude(starts[0]!.prompt, "Seen while the server was down.");
        assert.isAtLeast(
          harness.resultAttempts.filter((step) => step === "work/0").length,
          2,
          "its result was watched again after the restart",
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a task leaves what it saw through its wall's servers, each sourced to the server it called",
    () =>
      Effect.gen(function* () {
        const harness = yield* setup(
          new Map(),
          new Map([["ia", { driver: "acpRegistry", acpAgentId: "invincible-agent" }]]),
        );
        harness.setWorkHandler(() => ({
          answer: "Issue 12 is about the login page.",
          remember: [],
          forget: [],
          question: null,
          handoff: null,
        }));
        harness.setReadSeen((seenIn) =>
          Effect.sync(() => {
            harness.seenAsked.push(seenIn);
            return BotSeen.seenOf(
              [
                {
                  toolName: "github.get_issue",
                  input: { number: 12 },
                  output: "Login page broken",
                },
                { toolName: "Bash", input: "ls", output: "README.md" },
              ],
              seenIn.wall ?? [],
              seenIn.wall ?? ["*"],
            );
          }),
        );
        const runId = yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/triage", {
            project: harness.project,
            agent: { instanceId: "ia", model: "m1", ceiling: true },
            instructions: "Triage issues.",
            budget: { taskUsd: 1, dayUsd: 50 },
            tools: { mcp: ["github"] },
          });
          yield* workflows.storeSet(`rooms/${harness.project}`, {
            threadId: "room-triage",
            keeper: false,
          });
          const started = yield* workflows.start(
            "bot",
            { name: "triage", project: harness.project, text: "What is issue 12?" },
            { idempotencyKey: "memory-seen" },
          );
          const end = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal((end.result as { readonly status: string }).status, "answered");
          return started.runId;
        }).pipe(Effect.provide(harness.runtime));

        // Asked where the task's thread is, with its wall, for this bot, project and run.
        const work = harness.agentCalls.find((call) => call.step === "work/0")!;
        assert.deepStrictEqual(harness.seenAsked, [
          {
            thread: { threadId: harness.workSteps.find((one) => one.step === "work/0")!.threadId },
            wall: ["github"],
            bot: "triage",
            project: normalizeProjectPath(harness.project),
            run: runId,
          },
        ]);
        assert.isDefined(work);
        const { items } = yield* Effect.provideContext(BotMemory.list({}), harness.databaseContext);
        const seen = items.filter((one) => one.kind === "seen");
        assert.deepStrictEqual(
          seen.map(({ sources, text }) => ({ sources, text })),
          [{ sources: ["github"], text: 'github · get_issue({"number":12}): Login page broken' }],
        );
        assert.include(harness.threadPosts[0]!.text, "Remembered 2 items.");

        // The step's journal holds counts: nothing of what the task saw.
        const sql = yield* Effect.provideContext(SqlClient.SqlClient, harness.databaseContext);
        const [step] = yield* sql<{ readonly result_json: string }>`
          SELECT result_json FROM workflow_steps WHERE run_id = ${runId} AND name = 'memory/record'`;
        assert.notInclude(step!.result_json, "Login page broken");
        assert.include(JSON.parse(step!.result_json), { seen: 1, unseen: null });

        // A read that fails keeps the rest and says why.
        harness.setReadSeen(() =>
          Effect.fail(
            new WorkflowThreadError({ reason: "What the task saw can't be read: no link" }),
          ),
        );
        harness.threadPosts.length = 0;
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const started = yield* workflows.start(
            "bot",
            { name: "triage", project: harness.project, text: "And issue 13?" },
            { idempotencyKey: "memory-seen-unread" },
          );
          yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
        }).pipe(Effect.provide(harness.runtime));
        assert.include(harness.threadPosts[0]!.text, "Remembered 1 item.");
        assert.include(
          harness.threadPosts[0]!.text,
          "What it saw through MCP servers wasn't remembered: What the task saw can't be read: no link.",
        );
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "a bot with notify: true leaves its run id under push/reports/<bot> once posted, vouched by OwnPush, and silent bots or unposted reports leave nothing",
    () =>
      Effect.gen(function* () {
        const harness = yield* setup(
          new Map(),
          new Map([["ia", { driver: "acpRegistry", acpAgentId: "invincible-agent" }]]),
        );
        harness.setWorkHandler(() => ({
          answer: "All checks green.\nSecond line ignored by push.",
          remember: [],
          forget: [],
          question: null,
          handoff: null,
        }));
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/brief", {
            project: harness.project,
            agent: { instanceId: "ia", model: "m1", ceiling: true },
            instructions: "Write the morning brief.",
            budget: { taskUsd: 1, dayUsd: 50 },
            notify: true,
          });
          yield* workflows.storeSet("bots/quiet", {
            project: harness.project,
            agent: { instanceId: "ia", model: "m1", ceiling: true },
            instructions: "Quiet bot.",
            budget: { taskUsd: 1, dayUsd: 50 },
          });
          yield* workflows.storeSet(`rooms/${harness.project}`, {
            threadId: "room-brief",
            keeper: false,
          });

          const briefed = yield* workflows.start(
            "bot",
            { name: "brief", project: harness.project, text: "Morning brief?" },
            { idempotencyKey: "notify-brief" },
          );
          const briefEnd = yield* workflows.waitFor(briefed.runId, (run) => run.endedAt !== null);
          assert.equal((briefEnd.result as { readonly status: string }).status, "answered");

          const notices = yield* workflows.stored("push/reports/brief");
          assert.deepStrictEqual(
            notices.map((entry) => ({ key: entry.key, value: entry.value })),
            [{ key: "push/reports/brief", value: { run: briefed.runId } }],
          );

          const vouched = yield* verifiedReport(workflows)("brief", briefed.runId);
          assert.isObject(vouched);
          if (vouched !== null && vouched !== "not yet") {
            assert.equal(vouched.thread, "room-brief");
            assert.equal(vouched.line, "All checks green.\nSecond line ignored by push.");
          }

          // A bot without notify leaves nothing under push/reports/.
          const quiet = yield* workflows.start(
            "bot",
            { name: "quiet", project: harness.project, text: "Quiet check?" },
            { idempotencyKey: "notify-quiet" },
          );
          yield* workflows.waitFor(quiet.runId, (run) => run.endedAt !== null);
          assert.deepStrictEqual(yield* workflows.stored("push/reports/quiet"), []);

          // With no room to post to, reported is false and nothing is left for push.
          yield* workflows.storeDelete(`rooms/${harness.project}`);
          yield* workflows.storeDelete("push/reports/brief");
          const unposted = yield* workflows.start(
            "bot",
            { name: "brief", project: harness.project, text: "Without room?" },
            { idempotencyKey: "notify-unposted" },
          );
          const unpostedEnd = yield* workflows.waitFor(
            unposted.runId,
            (run) => run.endedAt !== null,
          );
          assert.equal((unpostedEnd.result as { readonly reported: boolean }).reported, false);
          assert.deepStrictEqual(yield* workflows.stored("push/reports/brief"), []);

          // If the bot is deleted and recreated (new generation) mid-run, the old run cannot notify the replacement.
          yield* workflows.storeSet(`rooms/${harness.project}`, {
            threadId: "room-brief",
            keeper: false,
          });
          yield* workflows.storeSet("bots/brief/generation", "gen-old");
          harness.setWorkHandler(({ step }) =>
            step === "work/0"
              ? {
                  answer: "",
                  remember: [],
                  forget: [],
                  question: {
                    text: "Should I post the brief?",
                    choices: ["Yes", "No"],
                  },
                  handoff: null,
                }
              : {
                  answer: "Stale generation brief.",
                  remember: [],
                  forget: [],
                  question: null,
                  handoff: null,
                },
          );
          const staleRun = yield* workflows.start(
            "bot",
            { name: "brief", project: harness.project, text: "Stale generation?" },
            { idempotencyKey: "notify-stale-gen" },
          );
          const staleWaiting = yield* workflows.waitFor(
            staleRun.runId,
            (run) =>
              (run.status === "waiting" &&
                run.detail !== null &&
                !run.detail.startsWith("queue ") &&
                !run.detail.startsWith("agent ")) ||
              run.endedAt !== null,
          );
          assert.equal(staleWaiting.status, "waiting");
          // Recreate @brief with a new generation while the run is paused.
          yield* workflows.storeSet("bots/brief/generation", "gen-new");
          yield* workflows.answer(staleRun.runId, "ask/0", { choice: "Yes" });
          const staleEnd = yield* workflows.waitFor(staleRun.runId, (run) => run.endedAt !== null);
          assert.equal((staleEnd.result as { readonly status: string }).status, "answered");
          assert.deepStrictEqual(yield* workflows.stored("push/reports/brief"), []);
        }).pipe(Effect.provide(harness.runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );

  it.live(
    "captures bot configuration and generation together before threads.provider resolves",
    () =>
      Effect.gen(function* () {
        const harness = yield* setup(
          new Map(),
          new Map([["ia", { driver: "acpRegistry", acpAgentId: "invincible-agent" }]]),
        );
        harness.setWorkHandler(() => ({
          answer: "Stale provider-race brief.",
          remember: ["Stale memory line from old bot."],
          forget: [],
          question: null,
          handoff: null,
        }));
        const providerReached = yield* Deferred.make<void>();
        const providerRelease = yield* Deferred.make<void>();
        harness.setProviderLookup((instanceId) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(providerReached, undefined);
            yield* Deferred.await(providerRelease);
            return instanceId === "ia"
              ? { driver: "acpRegistry", acpAgentId: "invincible-agent" }
              : null;
          }),
        );
        yield* Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.storeSet("bots/brief", {
            project: harness.project,
            agent: { instanceId: "ia", model: "m1", ceiling: true },
            instructions: "Write the morning brief.",
            budget: { taskUsd: 1, dayUsd: 50 },
            notify: true,
          });
          yield* workflows.storeSet("bots/brief/generation", "gen-before-provider");
          yield* workflows.storeSet(`rooms/${harness.project}`, {
            threadId: "room-brief",
            keeper: false,
          });

          const started = yield* workflows.start(
            "bot",
            { name: "brief", project: harness.project, text: "Provider race?" },
            { idempotencyKey: "record-generation-race" },
          );
          yield* Deferred.await(providerReached);
          // Delete and recreate @brief with a new generation while record's provider lookup is in flight.
          yield* workflows.storeSet("bots/brief/generation", "gen-after-recreate");
          yield* Deferred.succeed(providerRelease, undefined);

          const end = yield* workflows.waitFor(started.runId, (run) => run.endedAt !== null);
          assert.equal((end.result as { readonly status: string }).status, "answered");
          assert.deepStrictEqual(yield* workflows.stored("push/reports/brief"), []);
          assert.deepStrictEqual(yield* workflows.stored("bots/brief/memory"), []);
        }).pipe(Effect.provide(harness.runtime));
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  );
});
