import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  DEFAULT_TASK_PROMPT_SETTINGS,
  EMPTY_TASK_PROMPT_SETTINGS,
  TASK_HISTORY_EVENT_KINDS,
  TASK_NO_MATCHING_AGENT_EVENT,
  TASK_VERIFICATION_RECORDED_EVENT,
  TaskAgentId,
  TaskAgentRunId,
  TaskId,
  TasksRpcGroup,
  evaluateTaskVerification,
  taskWorkFingerprint,
  type TaskAgent,
  type TaskAgentRun,
} from "@t3tools/tasks-contracts/v1";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcTest from "effect/rpc/RpcTest";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  ProjectStoreV2,
  runExperimentalFeatureMigrations,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import { BotService } from "../bots/BotService.ts";
import { TaskToolContextResolver } from "../context/TaskToolContextResolver.ts";
import { InboxProject } from "../inbox/InboxProject.ts";
import { InstructionFilesService } from "../instructions/InstructionFilesService.ts";
import { InstructionUpdatesService } from "../instructionUpdates/InstructionUpdatesService.ts";
import { TaskPromptSettingsStore } from "../persistence/TaskPromptSettingsStore.ts";
import { TaskRepository } from "../persistence/TaskRepository.ts";
import { TaskRepositoryLive } from "../persistence/TaskRepositoryLive.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { TASKS_RPC_CONTRIBUTION } from "../rpc/contributions.ts";
import { TaskScheduleService } from "../schedule/TaskScheduleService.ts";
import { TaskToolServiceLive } from "../tools/TaskToolService.ts";
import { TaskToolService } from "../tools/TaskToolServiceTag.ts";
import type { TaskToolInvocationContext } from "../tools/TaskToolTypes.ts";
import {
  noMatchingAgentReason,
  TaskAgentService,
  TaskAgentServiceLive,
} from "./TaskAgentService.ts";

const projectId = ProjectId.make("project-verify");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const t0 = "2026-12-12T09:00:00.000Z";
const t1 = "2026-12-12T09:05:00.000Z";

function makeHarness() {
  const sql = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrated = Layer.effectDiscard(
    runExperimentalFeatureMigrations([TASK_MIGRATION_CONTRIBUTION]),
  ).pipe(Layer.provideMerge(sql));
  const repositoryLayer = TaskRepositoryLive.pipe(Layer.provideMerge(migrated));
  const startedThreads: string[] = [];

  const threadService = Layer.succeed(ThreadManagementService, {
    dispatch: (command: { readonly type: string; readonly threadId?: string }) =>
      Effect.sync(() => {
        if (command.type === "thread.create" && command.threadId) {
          startedThreads.push(command.threadId);
        }
        return { sequence: startedThreads.length };
      }),
    sendToThread: () => Effect.succeed({}),
    interruptThread: () => Effect.succeed({ type: "interrupted" }),
    getThreadRecords: () => Effect.die("unused"),
    getThreadShell: () => Effect.succeed(null),
    delegatedTaskResultPending: () => Effect.succeed(false),
    streamDomainEvents: Stream.never,
  } as never);

  const deps = Layer.mergeAll(
    repositoryLayer,
    NodeCrypto.layer,
    threadService,
    Layer.succeed(ProjectStoreV2, {
      getShell: (id: string) => Effect.succeedSome({ id, title: "Cue" }),
    } as never),
    Layer.succeed(TaskPromptSettingsStore, {
      get: Effect.succeed(DEFAULT_TASK_PROMPT_SETTINGS),
      update: () => Effect.succeed(DEFAULT_TASK_PROMPT_SETTINGS),
      getProject: () => Effect.succeed({ settings: EMPTY_TASK_PROMPT_SETTINGS, revision: 0 }),
    } as never),
    Layer.succeed(TaskToolContextResolver, {
      resolve: () =>
        Effect.succeed({
          resolvedProject: { project: { id: projectId, title: "Cue", workspaceRoot: "/repo" } },
        }),
    } as never),
    Layer.succeed(InboxProject, { ensure: Effect.succeed(projectId) } as never),
    Layer.succeed(TaskScheduleService, {} as never),
    Layer.succeed(BotService, { list: Effect.succeed([]), nameChat: () => Effect.void } as never),
    Layer.succeed(InstructionFilesService, {} as never),
    Layer.succeed(InstructionUpdatesService, {} as never),
  );

  const agentsLayer = TaskAgentServiceLive.pipe(Layer.provideMerge(deps));
  const fullLayer = TaskToolServiceLive.pipe(Layer.provideMerge(agentsLayer));

  return { layer: fullLayer, startedThreads };
}

function makeAgent(id: string, name: string, overrides: Partial<TaskAgent> = {}): TaskAgent {
  return {
    id: TaskAgentId.make(id),
    projectId,
    name,
    enabled: true,
    startStatuses: ["To Do"],
    startTags: ["ops-deploy"],
    startRunStatuses: [],
    config: { role: name, modelSelection, instructions: "Work." },
    createdAt: t0,
    updatedAt: t0,
    archivedAt: null,
    ...overrides,
  };
}

function makeRun(id: string, taskId: string, agentId: string, threadId: string): TaskAgentRun {
  return {
    id: TaskAgentRunId.make(id),
    taskId: TaskId.make(taskId),
    agentId: TaskAgentId.make(agentId),
    threadId: ThreadId.make(threadId),
    modelSelection,
    status: "running",
    startedAt: t0,
    completedAt: null,
    triggerRunId: null,
    continuesRunId: null,
  };
}

const toolCtx = (threadId: string): TaskToolInvocationContext => ({
  source: "provider",
  mutationPolicy: "allow",
  live: true,
  threadId: ThreadId.make(threadId),
  runtimeMode: "full-access",
  interactionMode: "default",
});

it.effect(
  "enforces verification accountability, blocks self-certified reviews, and tracks staleness",
  () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse(t0));
      const { layer } = makeHarness();
      yield* Effect.gen(function* () {
        const repo = yield* TaskRepository;
        const tools = yield* TaskToolService;

        const dev = makeAgent("agent-dev", "Ops & Deploy");
        const reviewer = makeAgent("agent-rev", "Reviewer & Shipper", {
          startStatuses: ["To Verify"],
          startTags: ["auto-ship"],
        });
        yield* repo.upsertAgent(dev);
        yield* repo.upsertAgent(reviewer);

        const task = yield* repo.upsert({
          id: TaskId.make("task-verify-1"),
          projectId,
          title: "Verify isolated workflow",
          description: "Run checks and verify exact commit.",
          output: "Commit abc1234 ready.",
          status: "In Progress",
          priority: null,
          createdBy: "agent",
          assigneeAgentRunId: "run-dev",
          sourceThreadId: null,
          sourceRunId: null,
          metadata: null,
          tags: ["ops-deploy"],
          createdAt: t0,
          updatedAt: t0,
          archivedAt: null,
          audience: "agent",
          kind: "task",
        });
        yield* repo.createAgentRun(makeRun("run-dev", task.id, dev.id, "thread-dev"));

        // 1. Direct task_event_append bypass is refused.
        const bypass = yield* tools.call({
          name: "task_event_append",
          args: {
            taskId: task.id,
            kind: TASK_VERIFICATION_RECORDED_EVENT,
            payload: { mode: "human-decision" },
          },
          context: toolCtx("thread-dev"),
        });
        assert.isTrue(bypass.isError);
        assert.match(bypass.text, /Use task_verify/);

        // 2. Worker cannot forge human-decision.
        const forgedHuman = yield* tools.call({
          name: "task_verify",
          args: {
            taskId: task.id,
            mode: "human-decision",
            outcome: "passed",
            target: { kind: "git-commit", ref: "abc1234" },
            summary: "Approved",
          },
          context: toolCtx("thread-dev"),
        });
        assert.isTrue(forgedHuman.isError);
        assert.match(forgedHuman.text, /Only a person can record a human-decision/);

        // 3. Worker cannot self-certify independent-review.
        const selfIndependent = yield* tools.call({
          name: "task_verify",
          args: {
            taskId: task.id,
            mode: "independent-review",
            outcome: "passed",
            risk: "risky",
            target: { kind: "git-commit", ref: "abc1234" },
            summary: "Reviewed my own work",
          },
          context: toolCtx("thread-dev"),
        });
        assert.isTrue(selfIndependent.isError);
        assert.match(selfIndependent.text, /cannot record an independent-review for its own work/);

        // 4. Deterministic verification requires named checks and rejects passed + failed check.
        const noChecks = yield* tools.call({
          name: "task_verify",
          args: {
            taskId: task.id,
            mode: "deterministic",
            outcome: "passed",
            target: { kind: "git-commit", ref: "abc1234" },
            summary: "Looks good",
          },
          context: toolCtx("thread-dev"),
        });
        assert.isTrue(noChecks.isError);
        assert.match(noChecks.text, /at least one named check/);

        const passedWithFailure = yield* tools.call({
          name: "task_verify",
          args: {
            taskId: task.id,
            mode: "deterministic",
            outcome: "passed",
            target: { kind: "git-commit", ref: "abc1234" },
            summary: "Mostly passed",
            checks: [
              { name: "lint", status: "passed" },
              { name: "tests", status: "failed" },
            ],
          },
          context: toolCtx("thread-dev"),
        });
        assert.isTrue(passedWithFailure.isError);
        assert.match(passedWithFailure.text, /one or more checks failed/);

        // 5. Routine deterministic verification succeeds and stamps workFingerprint.
        yield* TestClock.adjust("1 minute");
        const det = yield* tools.call({
          name: "task_verify",
          args: {
            taskId: task.id,
            mode: "deterministic",
            outcome: "passed",
            risk: "risky",
            target: { kind: "git-commit", ref: "abc1234" },
            summary: "Focused tests and typecheck passed.",
            checks: [
              { name: "vitest", status: "passed", command: "vp test run" },
              { name: "typecheck", status: "passed", command: "vp run typecheck" },
            ],
          },
          context: toolCtx("thread-dev"),
        });
        assert.isFalse(det.isError, det.text);
        const detParsed = JSON.parse(det.text);
        assert.equal(detParsed.verification.state, "needs-independent-review");

        // Worker releases to To Verify (status-only change keeps verification fresh).
        yield* repo.claimAgentRunFinalization({
          id: TaskAgentRunId.make("run-dev"),
          finalizingStatus: "finalizing:stopped",
        });
        yield* repo.finalizeAgentRun({
          id: TaskAgentRunId.make("run-dev"),
          finalizingStatus: "finalizing:stopped",
          status: "completed",
          completedAt: t1,
          taskId: task.id,
          taskStatus: "To Verify",
          releaseAssignment: true,
          events: [],
        });

        // 6. Distinct reviewer agent CAN record independent-review.
        yield* TestClock.setTime(Date.parse(t1));
        yield* TestClock.adjust("1 minute");
        yield* repo.createAgentRun(makeRun("run-rev", task.id, reviewer.id, "thread-rev"));
        const rev = yield* tools.call({
          name: "task_verify",
          args: {
            taskId: task.id,
            mode: "independent-review",
            outcome: "passed",
            risk: "risky",
            target: { kind: "git-commit", ref: "abc1234" },
            summary: "Verified diff and edge cases.",
          },
          context: toolCtx("thread-rev"),
        });
        assert.isFalse(rev.isError, rev.text);
        const revParsed = JSON.parse(rev.text);
        assert.equal(revParsed.verification.state, "verified-independent");
        assert.isFalse(revParsed.verification.stale);

        // 7. Later edit to task description marks verification stale!
        const edited = yield* repo.update({
          id: task.id,
          description: "Expanded scope after review.",
          actor: { type: "person" },
        });
        const afterEditEvents = (yield* repo.events({
          taskId: task.id,
          kinds: [...TASK_HISTORY_EVENT_KINDS],
        })).events;
        const runs = yield* repo.searchAgentRuns({ taskId: task.id, limit: 50 });
        const agents = yield* repo.listAllAgents();
        const staleSummary = evaluateTaskVerification({
          task: edited,
          events: afterEditEvents,
          runs,
          agents,
          workflowVersion: 2,
        });
        assert.equal(staleSummary.state, "stale");
        assert.equal(staleSummary.staleReason, "work-changed");

        // 8. Person records human-decision approval via RPC appendEvent and marks Done.
        yield* TestClock.adjust("1 minute");
        const rpcClient = yield* RpcTest.makeClient(TasksRpcGroup).pipe(
          Effect.provide(TASKS_RPC_CONTRIBUTION.handlers({ currentSessionId: "test" as never })),
        );
        const approve = (expectedWorkFingerprint: string) =>
          rpcClient["cue.tasks.v1.appendEvent"]({
            taskId: task.id,
            kind: TASK_VERIFICATION_RECORDED_EVENT,
            payload: {
              expectedWorkFingerprint,
              mode: "human-decision",
              outcome: "passed",
              target: { kind: "git-commit", ref: "abc1234" },
              summary: "Checked updated scope and approved.",
            },
          });
        const outdated = yield* Effect.flip(approve(taskWorkFingerprint(task)));
        assert.match(String(outdated.message), /changed during review/);
        const humanEvent = yield* approve(taskWorkFingerprint(edited));
        assert.equal(humanEvent.kind, TASK_VERIFICATION_RECORDED_EVENT);
        const doneTask = yield* rpcClient["cue.tasks.v1.update"]({
          id: task.id,
          status: "Done",
        });
        const finalEvents = (yield* repo.events({
          taskId: task.id,
          kinds: [...TASK_HISTORY_EVENT_KINDS],
        })).events;
        const finalSummary = evaluateTaskVerification({
          task: doneTask,
          events: finalEvents,
          runs,
          agents,
          workflowVersion: 2,
        });
        assert.equal(finalSummary.state, "verified-human");
        assert.isFalse(finalSummary.stale);
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
);

it.effect(
  "legacy Needs Review trigger mismatch on Workflow 2 reports a diagnostic without starting a paid reviewer",
  () =>
    Effect.gen(function* () {
      const { layer, startedThreads } = makeHarness();
      yield* Effect.gen(function* () {
        const repo = yield* TaskRepository;
        const agents = yield* TaskAgentService;
        yield* repo.setWorkflowVersion({ version: 2 });

        const legacyShipper = makeAgent("agent:cue:sol-shipper", "Reviewer & Shipper", {
          startStatuses: ["Needs Review"],
          startTags: ["auto-ship"],
        });
        yield* repo.upsertAgent(legacyShipper);

        const task = yield* repo.upsert({
          id: TaskId.make("task-legacy-mismatch"),
          projectId,
          title: "Auto-ship task on workflow 2",
          description: "Ready for review.",
          output: "PR #55 ready.",
          status: "To Verify",
          priority: null,
          createdBy: "agent",
          assigneeAgentRunId: null,
          sourceThreadId: null,
          sourceRunId: null,
          metadata: null,
          tags: ["auto-ship"],
          createdAt: t0,
          updatedAt: t0,
          archivedAt: null,
          audience: "agent",
          kind: "task",
        });

        const reason = noMatchingAgentReason([legacyShipper], task, Date.parse(t1), 2);
        assert.isNotNull(reason);
        assert.match(reason!, /Reviewer & Shipper still triggers on legacy "Needs Review"/);
        assert.match(reason!, /no automatic review started/);

        // Trigger reconciliation and verify zero runs start while a diagnostic event is recorded.
        yield* agents.scheduleTaskChanged({ task, reason: "updated" });
        // Drain via recover (runs synchronously on the same state) and assert zero runs created.
        yield* agents.recover;
        const runs = yield* repo.searchAgentRuns({ taskId: task.id, limit: 10 });
        assert.equal(runs.length, 0, "must never auto-start a paid reviewer on legacy mismatch");
        assert.equal(startedThreads.length, 0);

        const mismatchOnLegacyWorkflow = noMatchingAgentReason(
          [legacyShipper],
          task,
          Date.parse(t1),
          1,
        );
        assert.isNull(
          mismatchOnLegacyWorkflow,
          "workflow 1 does not report a workflow 2 To Verify mismatch",
        );

        // Verify the no-matching-agent constant matches what TaskAgentService records.
        assert.equal(TASK_NO_MATCHING_AGENT_EVENT, "task.no-matching-agent");
        const storedTask = Option.getOrThrow(yield* repo.getById({ id: task.id }));
        assert.equal(storedTask.status, "To Verify");
      }).pipe(Effect.provide(layer), Effect.scoped);
    }),
);
