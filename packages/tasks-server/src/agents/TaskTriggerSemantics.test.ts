/* oxlint-disable t3code/no-manual-effect-runtime-in-tests -- ported V1 suite; migrate to it.effect separately. */
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { afterEach, test } from "vite-plus/test";

import {
  AGENT_RESTORED_STATUS,
  DEFAULT_TASK_PROMPT_SETTINGS,
  EMPTY_TASK_PROMPT_SETTINGS,
  TaskAgentId,
  TaskAgentRunId,
  TaskId,
  type Task,
  type TaskAgent,
  type TaskAgentRun,
} from "@t3tools/tasks-contracts/v1";
import { MessageId, ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import {
  ProjectStoreV2,
  runExperimentalFeatureMigrations,
  ThreadManagementService,
} from "../../../../apps/server/src/extensionApi.ts";
import type { ThreadManagementSendInput } from "../../../../apps/server/src/orchestration-v2/ThreadManagementService.ts";
import * as ServerSettings from "../../../../apps/server/src/serverSettings.ts";
import { runTaskV1Cutover } from "../cutover/V1Cutover.ts";
import { AllChatsInstructionsLive } from "../persistence/AllChatsInstructions.ts";
import { TaskRepository, type TaskRepositoryShape } from "../persistence/TaskRepository.ts";
import { TaskRepositoryLive } from "../persistence/TaskRepositoryLive.ts";
import {
  TaskPromptSettingsStore,
  TaskPromptSettingsStoreLive,
  type TaskPromptSettingsStoreShape,
} from "../persistence/TaskPromptSettingsStore.ts";
import { TASK_MIGRATION_CONTRIBUTION } from "../persistence/migrations/index.ts";
import { TaskToolContextResolver } from "../context/TaskToolContextResolver.ts";
import { InboxProject } from "../inbox/InboxProject.ts";
import { TaskScheduleService } from "../schedule/TaskScheduleService.ts";
import { TaskToolServiceLive } from "../tools/TaskToolService.ts";
import { TaskToolService } from "../tools/TaskToolServiceTag.ts";
import type { TaskToolInvocationContext } from "../tools/TaskToolTypes.ts";
import {
  TASK_AGENT_RUN_RECOVERY_HINT,
  TaskAgentService,
  TaskAgentServiceLive,
  type TaskAgentServiceShape,
} from "./TaskAgentService.ts";
import { InstructionUpdatesService } from "../instructionUpdates/InstructionUpdatesService.ts";

const directories: string[] = [];
const project = ProjectId.make("project-1");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

afterEach(() => {
  for (const directory of directories.splice(0))
    NodeFS.rmSync(directory, { recursive: true, force: true });
});

/** `legacy` writes rows into a database migrated only up to the version before trigger semantics. */
async function database(legacy?: (db: NodeSqlite.DatabaseSync) => void) {
  const directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "cue-task-triggers-"));
  directories.push(directory);
  const path = NodePath.join(directory, "tasks.sqlite");
  const sql = NodeSqliteClient.layer({ filename: path });
  const migrate = (count: number) =>
    Effect.runPromise(
      runExperimentalFeatureMigrations([
        {
          ...TASK_MIGRATION_CONTRIBUTION,
          migrations: TASK_MIGRATION_CONTRIBUTION.migrations.slice(0, count),
        },
      ]).pipe(Effect.provide(NodeSqliteClient.layer({ filename: path }))),
    );
  if (legacy) {
    await migrate(11);
    const db = new NodeSqlite.DatabaseSync(path);
    try {
      legacy(db);
    } finally {
      db.close();
    }
  }
  await migrate(TASK_MIGRATION_CONTRIBUTION.migrations.length);
  return TaskRepositoryLive.pipe(Layer.provideMerge(sql));
}

const isoNow = () => new Date().toISOString();
const actor = { type: "person" } as const;

/** Archives one task the way the Tasks view does and returns it. */
const archiveTask = (repository: TaskRepositoryShape, id: TaskId, archived = true) =>
  repository
    .setArchived({ ids: [id], archived, actor })
    .pipe(Effect.map(([result]) => result!.task!));

function taskInput(id: string, overrides: Partial<Task> = {}) {
  const at = isoNow();
  return {
    id: TaskId.make(id),
    projectId: project,
    title: id,
    description: "",
    output: null,
    status: "To Do",
    priority: null,
    createdBy: "test",
    assigneeAgentRunId: null,
    sourceThreadId: null,
    sourceRunId: null,
    metadata: null,
    tags: [],
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    ...overrides,
  };
}

function agentInput(id: string, overrides: Partial<TaskAgent> = {}): TaskAgent {
  const at = isoNow();
  return {
    id: TaskAgentId.make(id),
    projectId: project,
    name: id,
    enabled: true,
    startStatuses: ["To Do"],
    startTags: [],
    startRunStatuses: [],
    config: { role: id, modelSelection, instructions: "Work." },
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    ...overrides,
  };
}

function runInput(
  id: string,
  taskId: string,
  agentId: string,
  overrides: Partial<TaskAgentRun> = {},
): TaskAgentRun {
  return {
    id: TaskAgentRunId.make(id),
    taskId: TaskId.make(taskId),
    agentId: TaskAgentId.make(agentId),
    threadId: ThreadId.make(`thread-${id}`),
    modelSelection,
    status: "running",
    startedAt: isoNow(),
    completedAt: null,
    triggerRunId: null,
    continuesRunId: null,
    ...overrides,
  };
}

/** Finish a run the way the server does, so trigger bookkeeping matches production. */
const finish = (
  repository: TaskRepositoryShape,
  run: TaskAgentRun,
  status: string,
  taskStatus?: string,
) =>
  Effect.gen(function* () {
    yield* repository.claimAgentRunFinalization({
      id: run.id,
      finalizingStatus: `finalizing:${status}`,
    });
    yield* repository.finalizeAgentRun({
      id: run.id,
      finalizingStatus: `finalizing:${status}`,
      status,
      completedAt: isoNow(),
      taskId: run.taskId,
      ...(taskStatus !== undefined ? { taskStatus } : {}),
      releaseAssignment: true,
      events: [],
    });
  });

const tick = Effect.sleep("5 millis");

test("only real changes to trigger fields advance triggerChangedAt", async () => {
  const layer = await database();
  await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* TaskRepository;
      const created = yield* repository.upsert(taskInput("t", { tags: ["a"] }));
      NodeAssert.equal(created.triggerChangedAt, created.createdAt);
      let last = created.triggerChangedAt;
      const expectUnchanged = (task: Task, label: string) =>
        NodeAssert.equal(task.triggerChangedAt, last, `${label} must not restart agents`);
      const expectChanged = (task: Task, label: string) => {
        NodeAssert.ok(Date.parse(task.triggerChangedAt) > Date.parse(last), `${label} must count`);
        last = task.triggerChangedAt;
      };

      yield* tick;
      expectUnchanged(
        yield* repository.update({ actor, id: created.id, output: "progress" }),
        "output",
      );
      expectUnchanged(
        yield* repository.update({ actor, id: created.id, assigneeAgentRunId: "run-x" }),
        "assignment",
      );
      expectUnchanged(
        yield* repository.update({ actor, id: created.id, metadata: { a: 1 } }),
        "metadata",
      );
      expectUnchanged(
        yield* repository.update({ actor, id: created.id, priority: "high" }),
        "priority",
      );
      expectUnchanged(
        yield* repository.update({ actor, id: created.id, status: "To Do" }),
        "same status",
      );
      expectUnchanged(
        yield* repository.addTag({ taskId: created.id, tag: "a", updatedAt: isoNow() }),
        "re-adding a present tag",
      );
      expectUnchanged(
        yield* repository.removeTag({ taskId: created.id, tag: "missing", updatedAt: isoNow() }),
        "removing an absent tag",
      );

      expectChanged(
        yield* repository.update({ actor, id: created.id, status: "Backlog" }),
        "status",
      );
      yield* tick;
      expectChanged(
        yield* repository.addTag({ taskId: created.id, tag: "b", updatedAt: isoNow() }),
        "a new tag",
      );
      yield* tick;
      expectChanged(
        yield* repository.removeTag({ taskId: created.id, tag: "b", updatedAt: isoNow() }),
        "removing a tag",
      );
      yield* tick;
      expectChanged(
        yield* repository.update({ actor, id: created.id, description: "more" }),
        "description",
      );
      yield* tick;
      const delayed = yield* repository.update({
        actor,
        id: created.id,
        notBefore: "2030-01-01T12:00:00+02:00",
      });
      expectChanged(delayed, "notBefore");
      NodeAssert.equal(delayed.notBefore, "2030-01-01T10:00:00.000Z", "notBefore is stored as UTC");

      // A result that moves the status is a trigger change; one that keeps it is not.
      yield* tick;
      const run = yield* repository.createAgentRun(runInput("r1", "t", "agent"));
      yield* finish(repository, run, "completed", "Backlog");
      expectUnchanged(
        Option.getOrThrow(yield* repository.getById({ id: created.id })),
        "same result status",
      );
      const run2 = yield* repository.createAgentRun(runInput("r2", "t", "agent"));
      yield* finish(repository, run2, "completed", "Needs Review");
      expectChanged(
        Option.getOrThrow(yield* repository.getById({ id: created.id })),
        "result status",
      );
    }).pipe(Effect.provide(layer)),
  );
});

test("a run-status trigger is another agent's unhandled latest run, never one started by a run status", async () => {
  const layer = await database();
  await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* TaskRepository;
      yield* repository.upsert(taskInput("t"));
      const doctorCreatedAt = isoNow();
      yield* tick;
      const latest = (input: Parameters<TaskRepositoryShape["findRunStatusTriggers"]>[0]) =>
        repository
          .findRunStatusTriggers(input)
          .pipe(Effect.map((runs) => Option.fromNullishOr(runs[0])));
      const find = latest({
        taskId: TaskId.make("t"),
        agentId: TaskAgentId.make("doctor"),
        statuses: ["failed", "blocked"],
        completedAfter: doctorCreatedAt,
      });

      const failed = yield* repository.createAgentRun(runInput("dev-1", "t", "dev"));
      yield* finish(repository, failed, "failed");
      NodeAssert.equal(Option.getOrNull(yield* find)?.id, "dev-1");

      // A newer run of the same agent supersedes the failure.
      yield* tick;
      const retried = yield* repository.createAgentRun(runInput("dev-2", "t", "dev"));
      NodeAssert.equal(Option.isNone(yield* find), true, "an active retry supersedes the failure");
      yield* finish(repository, retried, "completed");
      NodeAssert.equal(
        Option.isNone(yield* find),
        true,
        "a successful retry supersedes the failure",
      );

      yield* tick;
      const blocked = yield* repository.createAgentRun(runInput("dev-3", "t", "dev"));
      yield* finish(repository, blocked, "blocked");
      NodeAssert.equal(Option.getOrNull(yield* find)?.id, "dev-3");

      // Handled once the doctor has a run started after the failure.
      yield* tick;
      const doctorRun = yield* repository.createAgentRun(
        runInput("doctor-1", "t", "doctor", { triggerRunId: TaskAgentRunId.make("dev-3") }),
      );
      NodeAssert.equal(Option.isNone(yield* find), true);
      yield* finish(repository, doctorRun, "failed");
      NodeAssert.equal(
        Option.isNone(yield* find),
        true,
        "the doctor's own failure is not its trigger",
      );

      // A second doctor ignores runs that a run status started.
      const other = latest({
        taskId: TaskId.make("t"),
        agentId: TaskAgentId.make("doctor-2"),
        statuses: ["failed", "blocked"],
        completedAfter: doctorCreatedAt,
      });
      NodeAssert.equal(Option.getOrNull(yield* other)?.id, "dev-3");

      // Failures before the waiting agent existed are history.
      const later = latest({
        taskId: TaskId.make("t"),
        agentId: TaskAgentId.make("doctor-3"),
        statuses: ["failed", "blocked"],
        completedAfter: isoNow(),
      });
      NodeAssert.equal(Option.isNone(yield* later), true);
    }).pipe(Effect.provide(layer)),
  );
});

test("notBefore wakes only unarchived tasks inside the swept window", async () => {
  const layer = await database();
  await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* TaskRepository;
      yield* repository.upsert(taskInput("due", { notBefore: "2030-01-01T10:00:00.000Z" }));
      yield* repository.upsert(taskInput("later", { notBefore: "2030-01-01T11:00:00.000Z" }));
      yield* repository.upsert(
        taskInput("archived", { notBefore: "2030-01-01T10:00:00.000Z", archivedAt: isoNow() }),
      );
      const due = yield* repository.listTasksReachingNotBefore({
        after: "2030-01-01T09:59:59.000Z",
        until: "2030-01-01T10:00:00.000Z",
      });
      NodeAssert.deepEqual(
        due.map(({ id }) => id),
        ["due"],
      );
    }).pipe(Effect.provide(layer)),
  );
});

/** A v2 run on a fake thread: the fields the service reads. */
interface FakeRun {
  id: RunId;
  ordinal: number;
  userMessageId: MessageId;
  status: string;
  completedAt: DateTime.Utc | null;
}

interface FakeMessage {
  role: "assistant";
  text: string;
  streaming: boolean;
  runId: RunId;
  updatedAt: DateTime.Utc;
}

interface FakeThread {
  runs: FakeRun[];
  messages: FakeMessage[];
  lastError: string | null;
  pendingBackgroundTasks?: ReadonlyArray<{
    readonly taskId: string;
    readonly kind: "subagent" | "background_task" | "monitor" | "command";
    readonly awaited?: boolean;
  }>;
  delegatedTaskResultPending?: boolean;
  /** The modes the thread was created with; unset for a thread the test only seeded. */
  modes?: { readonly runtimeMode: string; readonly interactionMode: string };
}

/** What the service asked the v2 thread service to do, in order. */
type Call =
  | { readonly type: "thread.create"; readonly threadId: string }
  | { readonly type: "turn"; readonly threadId: string; readonly text: string }
  | { readonly type: "interrupt"; readonly threadId: string; readonly reason?: string }
  | { readonly type: "release"; readonly threadId: string };

interface Harness {
  readonly repository: TaskRepositoryShape;
  readonly service: TaskAgentServiceShape;
  readonly calls: Call[];
  /**
   * Ends the thread's latest v2 run as the provider would. `reply` adds the
   * run's final assistant message; `endedAt` defaults to now.
   */
  readonly endRun: (
    threadId: string,
    status: "completed" | "failed" | "interrupted" | "rolled_back",
    options?: {
      readonly lastError?: string;
      readonly reply?: {
        readonly status: string;
        readonly summary: string;
        readonly blocked?: boolean;
      };
      readonly endedAt?: string;
    },
  ) => void;
  /** Adds an already ended v2 run to a thread, such as an earlier run's history. */
  readonly seedRun: Harness["endRun"];
  readonly setPendingBackgroundTasks: (
    threadId: string,
    tasks: NonNullable<FakeThread["pendingBackgroundTasks"]>,
  ) => void;
  readonly setDelegatedTaskResultPending: (threadId: string, pending: boolean) => void;
}

function deterministicCrypto(): Layer.Layer<SecureRandom.SecureRandom> {
  let seed = 0;
  return Layer.succeed(
    SecureRandom.SecureRandom,
    SecureRandom.make((size) => {
      seed += 1;
      return Uint8Array.from({ length: size }, (_, index) => (seed * 31 + index * 7) % 256);
    }),
  );
}

const resultText = (status: string, summary: string, blocked = false) =>
  `Done.\n~~~task_agent_result\n${JSON.stringify({ status, summary, blocked, events: [] })}\n~~~`;

/**
 * The v2 thread service as the task agents use it. A thread exists once it is
 * created or messaged; unknown threads read as empty, like a run whose first
 * message has not reached v2 yet.
 */
function fakeThreads() {
  const threads = new Map<string, FakeThread>();
  const calls: Call[] = [];
  const threadOf = (threadId: string) => {
    let thread = threads.get(threadId);
    if (thread === undefined) {
      thread = { runs: [], messages: [], lastError: null };
      threads.set(threadId, thread);
    }
    return thread;
  };
  const record = (threadId: string) => {
    const thread = threadOf(threadId);
    return {
      thread: {
        id: ThreadId.make(threadId),
        projectId: project,
        modelSelection,
        deletedAt: null,
      },
      runs: thread.runs,
      messages: thread.messages,
    };
  };
  const service = {
    dispatch: (command: OrchestrationV2ServerCommand) =>
      Effect.sync(() => {
        if (command.type === "thread.create") {
          threadOf(command.threadId).modes = {
            runtimeMode: command.runtimeMode,
            interactionMode: command.interactionMode,
          };
          calls.push({ type: "thread.create", threadId: command.threadId });
        }
        if (command.type === "thread.provider-sessions.release-idle") {
          calls.push({ type: "release", threadId: command.threadId });
        }
        return { sequence: calls.length };
      }),
    sendToThread: (input: ThreadManagementSendInput) =>
      Effect.sync(() => {
        const thread = threadOf(input.threadId);
        thread.runs.push({
          id: RunId.make(`run:${input.threadId}:${thread.runs.length + 1}`),
          ordinal: thread.runs.length + 1,
          userMessageId: input.messageId,
          status: "running",
          completedAt: null,
        });
        calls.push({ type: "turn", threadId: input.threadId, text: input.text });
        return {};
      }),
    interruptThread: (input: { readonly threadId: ThreadId; readonly reason?: string }) =>
      Effect.sync(() => {
        calls.push({
          type: "interrupt",
          threadId: input.threadId,
          ...(input.reason === undefined ? {} : { reason: input.reason }),
        });
        for (const run of threadOf(input.threadId).runs) {
          if (run.completedAt !== null) continue;
          run.status = "interrupted";
          run.completedAt = DateTime.nowUnsafe();
        }
        return { type: "interrupted" };
      }),
    getThreadRecords: (
      threadId: ThreadId,
      _fields: ReadonlyArray<string>,
      options?: { readonly messageRunIds?: ReadonlyArray<RunId> },
    ) =>
      Effect.sync(() => {
        const found = record(threadId);
        const runIds = options?.messageRunIds;
        return {
          ...found,
          messages:
            runIds === undefined
              ? found.messages
              : found.messages.filter((message) => runIds.includes(message.runId)),
        };
      }),
    getThreadShell: (threadId: ThreadId) =>
      Effect.sync(() => ({
        id: threadId,
        lastError: threadOf(threadId).lastError,
        pendingRuntimeRequest: null,
        pendingBackgroundTasks: threadOf(threadId).pendingBackgroundTasks ?? [],
        ...threadOf(threadId).modes,
      })),
    delegatedTaskResultPending: (threadId: ThreadId) =>
      Effect.sync(() => threadOf(threadId).delegatedTaskResultPending ?? false),
    streamDomainEvents: Stream.never,
  };
  const endRun: Harness["endRun"] = (threadId, status, options = {}) => {
    const thread = threadOf(threadId);
    const run = thread.runs.at(-1);
    if (run === undefined) throw new Error(`thread ${threadId} has no v2 run`);
    const endedAt = DateTime.makeUnsafe(options.endedAt ?? isoNow());
    run.status = status;
    run.completedAt = endedAt;
    thread.lastError = options.lastError ?? null;
    if (options.reply) {
      thread.messages.push({
        role: "assistant",
        text: resultText(options.reply.status, options.reply.summary, options.reply.blocked),
        streaming: false,
        runId: run.id,
        updatedAt: endedAt,
      });
    }
  };
  const seedRun: Harness["endRun"] = (threadId, status, options) => {
    const thread = threadOf(threadId);
    thread.runs.push({
      id: RunId.make(`run:${threadId}:${thread.runs.length + 1}`),
      ordinal: thread.runs.length + 1,
      userMessageId: MessageId.make(`seed:${threadId}:${thread.runs.length + 1}`),
      status: "running",
      completedAt: null,
    });
    endRun(threadId, status, options);
  };
  const setPendingBackgroundTasks: Harness["setPendingBackgroundTasks"] = (threadId, tasks) => {
    threadOf(threadId).pendingBackgroundTasks = tasks;
  };
  const setDelegatedTaskResultPending: Harness["setDelegatedTaskResultPending"] = (
    threadId,
    pending,
  ) => {
    threadOf(threadId).delegatedTaskResultPending = pending;
  };
  return {
    service,
    calls,
    endRun,
    seedRun,
    setPendingBackgroundTasks,
    setDelegatedTaskResultPending,
  };
}

async function withScheduler(
  use: (harness: Harness) => Effect.Effect<void, unknown, SqlClient.SqlClient | TaskRepository>,
  legacy?: (db: NodeSqlite.DatabaseSync) => void,
  /** Wraps the scheduler's repository, e.g. to pause a call and force an interleaving. */
  wrapRepository?: (repository: TaskRepositoryShape) => TaskRepositoryShape,
) {
  const repositoryLayer = await database(legacy);
  const schedulerRepositoryLayer = wrapRepository
    ? Layer.effect(
        TaskRepository,
        Effect.gen(function* () {
          return wrapRepository(yield* TaskRepository);
        }),
      ).pipe(Layer.provide(repositoryLayer))
    : repositoryLayer;
  const threads = fakeThreads();
  const dependencies = Layer.mergeAll(
    schedulerRepositoryLayer,
    Layer.succeed(TaskPromptSettingsStore, {
      get: Effect.succeed(DEFAULT_TASK_PROMPT_SETTINGS),
      update: () => Effect.succeed(DEFAULT_TASK_PROMPT_SETTINGS),
      getProject: () => Effect.succeed({ settings: EMPTY_TASK_PROMPT_SETTINGS, revision: 0 }),
    } as unknown as TaskPromptSettingsStoreShape),
    Layer.succeed(ThreadManagementService, threads.service as never),
    Layer.succeed(ProjectStoreV2, {
      getShell: () => Effect.succeedNone,
    } as never),
    deterministicCrypto(),
  );
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const repository = yield* TaskRepository;
        const service = yield* TaskAgentService;
        yield* use({
          repository,
          service,
          calls: threads.calls,
          endRun: threads.endRun,
          seedRun: threads.seedRun,
          setPendingBackgroundTasks: threads.setPendingBackgroundTasks,
          setDelegatedTaskResultPending: threads.setDelegatedTaskResultPending,
        });
      }).pipe(
        Effect.provide(
          Layer.merge(TaskAgentServiceLive.pipe(Layer.provide(dependencies)), repositoryLayer),
        ),
      ),
    ),
  );
}

const waitFor = <A>(
  label: string,
  probe: Effect.Effect<A | undefined, unknown>,
  timeoutMs = 4_000,
) =>
  Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = yield* probe;
      if (value !== undefined) return value;
      yield* Effect.sleep("20 millis");
    }
    return NodeAssert.fail(`timed out waiting for ${label}`);
  });

const runsOf = (repository: TaskRepositoryShape, taskId: string) =>
  repository.searchAgentRuns({ taskId: TaskId.make(taskId), limit: 50 });

const change = (harness: Harness, task: Task, releasedRunId?: TaskAgentRunId) =>
  harness.service.scheduleTaskChanged({
    task,
    reason: "updated",
    ...(releasedRunId ? { releasedRunId } : {}),
  });

const turnsTo = (calls: ReadonlyArray<Call>, threadId: string) =>
  calls.flatMap((call) => (call.type === "turn" && call.threadId === threadId ? [call.text] : []));

/** Older than the grace period an ended turn gets before its run counts as stopped. */
const pastGrace = () => new Date(Date.now() - 3 * 60_000).toISOString();

test("several agents keep running on one task; a release completes only the releasing run", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("a", { startTags: ["a"] }));
      yield* repository.upsertAgent(agentInput("b", { startTags: ["b"] }));
      const task = yield* repository.upsert(taskInput("t", { tags: ["a", "b"] }));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const [first, second] = yield* waitFor(
        "both agents to start",
        runsOf(repository, "t").pipe(Effect.map((runs) => (runs.length === 2 ? runs : undefined))),
      );
      const runA = [first!, second!].find((run) => run.agentId === "a")!;
      const runB = [first!, second!].find((run) => run.agentId === "b")!;

      // A claims and moves the status: B no longer matches but keeps running.
      yield* change(
        harness,
        yield* repository.update({
          actor,
          id: task.id,
          status: "In Progress",
          assigneeAgentRunId: runA.id,
        }),
      );
      yield* Effect.sleep("150 millis");
      const active = yield* repository.listActiveAgentRunsForTask({ id: task.id });
      NodeAssert.deepEqual(active.map(({ id }) => id).sort(), [runA.id, runB.id].sort());

      // B releases after A overwrote the assignment; only B ends, as completed.
      yield* change(
        harness,
        yield* repository.update({ actor, id: task.id, assigneeAgentRunId: null }),
        runB.id,
      );
      const endedB = yield* waitFor(
        "B to end",
        repository
          .getAgentRunById({ id: runB.id })
          .pipe(
            Effect.map((run) =>
              Option.getOrThrow(run).completedAt ? Option.getOrThrow(run) : undefined,
            ),
          ),
      );
      NodeAssert.equal(endedB.status, "completed");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: runA.id })).completedAt,
        null,
      );

      // Archiving the task stops the rest.
      yield* change(harness, yield* archiveTask(repository, task.id));
      const endedA = yield* waitFor(
        "A to stop",
        repository
          .getAgentRunById({ id: runA.id })
          .pipe(
            Effect.map((run) =>
              Option.getOrThrow(run).completedAt ? Option.getOrThrow(run) : undefined,
            ),
          ),
      );
      NodeAssert.equal(endedA.status, "stopped");
      const stops = yield* repository.events({ taskId: task.id, kinds: ["task.agent-stopped"] });
      NodeAssert.deepEqual(
        stops.events.map(({ payload }) => (payload as { reason: string }).reason),
        ["task-archived"],
      );
      NodeAssert.equal(
        (yield* runsOf(repository, "t")).length,
        2,
        "an archived task starts nothing",
      );
    }),
  );
});

test("a release to the Blocked status ends the run as blocked and starts a blocked-run agent", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      yield* repository.upsertAgent(
        agentInput("helper", { startStatuses: [], startRunStatuses: ["blocked"] }),
      );
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const devRun = yield* waitFor(
        "developer run",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );

      const blocker = "Missing required credentials. Need user input.";
      yield* change(
        harness,
        yield* repository.update({
          actor,
          id: task.id,
          status: "Blocked",
          output: blocker,
          assigneeAgentRunId: null,
        }),
        devRun.id,
      );
      const ended = yield* waitFor(
        "the developer run to end",
        repository
          .getAgentRunById({ id: devRun.id })
          .pipe(
            Effect.map((run) =>
              Option.getOrThrow(run).completedAt ? Option.getOrThrow(run) : undefined,
            ),
          ),
      );
      NodeAssert.equal(ended.status, "blocked");
      const results = yield* repository.events({ taskId: task.id, kinds: ["task.agent-result"] });
      NodeAssert.deepEqual(
        results.events.map(({ payload }) => {
          const { blocked, summary, status } = payload as Record<string, unknown>;
          return { blocked, summary, status };
        }),
        [{ blocked: true, summary: blocker, status: "Blocked" }],
      );
      const helperRun = yield* waitFor(
        "the blocked-run agent",
        runsOf(repository, "t").pipe(
          Effect.map((runs) => runs.find((run) => run.agentId === "helper")),
        ),
      );
      NodeAssert.equal(helperRun.triggerRunId, devRun.id);
    }),
  );
});

test("a blocked run starts only blocked-run agents within its own modes, by release or by result", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, endRun } = harness;
      const supervised = (id: string, overrides: Partial<TaskAgent> = {}) =>
        agentInput(id, {
          ...overrides,
          config: { ...agentInput(id).config, runtimeMode: "approval-required" },
        });
      yield* repository.upsertAgent(supervised("dev"));
      yield* repository.upsertAgent(
        agentInput("broad", { startStatuses: [], startRunStatuses: ["blocked"] }),
      );
      yield* repository.upsertAgent(
        supervised("narrow", { startStatuses: [], startRunStatuses: ["blocked"] }),
      );
      const devRunOf = (taskId: string) =>
        waitFor(
          `developer run on ${taskId}`,
          runsOf(repository, taskId).pipe(
            Effect.map((runs) => runs.find((run) => run.agentId === "dev")),
          ),
        );
      /** The narrow agent starting shows the blocked run's passes ran; none may start the broad one. */
      const expectOnlyNarrow = (taskId: string, devRunId: TaskAgentRunId) =>
        Effect.gen(function* () {
          const narrow = yield* waitFor(
            `the narrow blocked-run agent on ${taskId}`,
            runsOf(repository, taskId).pipe(
              Effect.map((runs) => runs.find((run) => run.agentId === "narrow")),
            ),
          );
          NodeAssert.equal(narrow.triggerRunId, devRunId);
          // A pass with no caller at all, as after a restart, is held to the same modes.
          yield* service.recover;
          NodeAssert.deepEqual(
            (yield* runsOf(repository, taskId)).map(({ agentId }) => agentId).sort(),
            ["dev", "narrow"],
          );
        });

      // The release path.
      const released = yield* repository.upsert(taskInput("released"));
      yield* service.scheduleTaskChanged({ task: released, reason: "created" });
      const releasing = yield* devRunOf("released");
      yield* change(
        harness,
        yield* repository.update({
          actor,
          id: released.id,
          status: "Blocked",
          output: "Need credentials.",
          assigneeAgentRunId: null,
        }),
        releasing.id,
      );
      yield* expectOnlyNarrow("released", releasing.id);

      // The task_agent_result path.
      const reported = yield* repository.upsert(taskInput("reported"));
      yield* service.scheduleTaskChanged({ task: reported, reason: "created" });
      const reporting = yield* devRunOf("reported");
      endRun(reporting.threadId, "completed", {
        reply: { status: "To Do", summary: "Need credentials.", blocked: true },
      });
      yield* expectOnlyNarrow("reported", reporting.id);
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: reporting.id })).status,
        "blocked",
      );
    }),
  );
});

test("a blocked run refused for its modes leaves an older failure to the same agent", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls, endRun } = harness;
      yield* repository.upsertAgent(agentInput("build"));
      yield* repository.upsertAgent(
        agentInput("review", {
          config: { ...agentInput("review").config, runtimeMode: "approval-required" },
        }),
      );
      // Disabled until both outcomes exist, as when it becomes eligible only on recovery.
      const helper = agentInput("helper", {
        enabled: false,
        startStatuses: [],
        startRunStatuses: ["failed", "blocked"],
      });
      yield* repository.upsertAgent(helper);
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const runOf = (agentId: string) =>
        waitFor(
          `${agentId} run`,
          runsOf(repository, "t").pipe(
            Effect.map((runs) => runs.find((run) => run.agentId === agentId)),
          ),
        );
      const endedAs = (runId: TaskAgentRunId, status: string) =>
        waitFor(
          `run ${runId} to end ${status}`,
          repository
            .getAgentRunById({ id: runId })
            .pipe(
              Effect.map((run) => (Option.getOrThrow(run).status === status ? true : undefined)),
            ),
        );
      const build = yield* runOf("build");
      const review = yield* runOf("review");
      yield* waitFor(
        "both first turns",
        Effect.sync(() =>
          turnsTo(calls, build.threadId).length > 0 && turnsTo(calls, review.threadId).length > 0
            ? true
            : undefined,
        ),
      );

      endRun(build.threadId, "failed", { lastError: "build broke" });
      yield* endedAs(build.id, "failed");
      yield* tick;
      endRun(review.threadId, "completed", {
        reply: { status: "To Do", summary: "Need approval.", blocked: true },
      });
      yield* endedAs(review.id, "blocked");

      // The newer blocked run is refused for the full-access helper; the failure is not.
      yield* repository.upsertAgent({ ...helper, enabled: true });
      yield* service.recover;
      const helperRun = yield* runOf("helper");
      NodeAssert.equal(helperRun.triggerRunId, build.id);
      yield* service.recover;
      const runs = yield* runsOf(repository, "t");
      NodeAssert.equal(runs.filter((run) => run.agentId === "helper").length, 1);
      NodeAssert.equal(
        runs.some((run) => run.triggerRunId === review.id),
        false,
        "the refused blocked run stays unhandled",
      );
    }),
  );
});

test("a released run interrupts its turn with a reason the thread shows as the run's end", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const devRun = yield* waitFor(
        "developer run",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );

      const releasedTask = yield* repository.update({
        actor,
        id: task.id,
        status: "Needs Review",
        assigneeAgentRunId: null,
      });
      yield* change(harness, releasedTask, devRun.id);
      const ended = yield* waitFor(
        "the developer run to end",
        repository
          .getAgentRunById({ id: devRun.id })
          .pipe(
            Effect.map((run) =>
              Option.getOrThrow(run).completedAt ? Option.getOrThrow(run) : undefined,
            ),
          ),
      );
      NodeAssert.equal(ended.status, "completed");
      NodeAssert.deepEqual(
        harness.calls.flatMap((call) =>
          call.type === "interrupt" && call.threadId === devRun.threadId ? [call.reason] : [],
        ),
        ["Task-agent run completed."],
      );
    }),
  );
});

test("a release to Blocked ends the run blocked even when the task changes before it is reconciled", async () => {
  // Armed with the release's task id: a person's edit lands right when its change is reconciled.
  const race: { taskId: TaskId | null } = { taskId: null };
  await withScheduler(
    (harness) =>
      Effect.gen(function* () {
        const { repository, service } = harness;
        yield* repository.upsertAgent(agentInput("dev"));
        const task = yield* repository.upsert(taskInput("t"));
        yield* service.scheduleTaskChanged({ task, reason: "created" });
        const devRun = yield* waitFor(
          "developer run",
          runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
        );

        const blocker = "Missing required credentials.";
        const releasedTask = yield* repository.update({
          actor,
          id: task.id,
          status: "Blocked",
          output: blocker,
          assigneeAgentRunId: null,
        });
        race.taskId = task.id;
        yield* change(harness, releasedTask, devRun.id);
        const ended = yield* waitFor(
          "the developer run to end",
          repository
            .getAgentRunById({ id: devRun.id })
            .pipe(
              Effect.map((run) =>
                Option.getOrThrow(run).completedAt ? Option.getOrThrow(run) : undefined,
              ),
            ),
        );
        NodeAssert.equal(race.taskId, null, "the person's edit landed before reconciliation");
        NodeAssert.equal(ended.status, "blocked");
        const results = yield* repository.events({ taskId: task.id, kinds: ["task.agent-result"] });
        NodeAssert.deepEqual(
          results.events.map(({ payload }) => {
            const { blocked, summary, status } = payload as Record<string, unknown>;
            return { blocked, summary, status };
          }),
          [{ blocked: true, summary: blocker, status: "Blocked" }],
        );
        NodeAssert.equal(
          Option.getOrThrow(yield* repository.getById({ id: task.id })).status,
          "Needs Review",
        );
      }),
    undefined,
    (repository) => ({
      ...repository,
      // Reconciling a change first records its history event.
      appendEvent: (input) =>
        race.taskId !== null && input.taskId === race.taskId && input.kind === "task.updated"
          ? Effect.suspend(() => {
              race.taskId = null;
              return repository.update({ actor, id: input.taskId, status: "Needs Review" });
            }).pipe(Effect.andThen(repository.appendEvent(input)))
          : repository.appendEvent(input),
    }),
  );
});

test("an agent restarts only after a trigger change, and an explicit stop is not undone", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const first = yield* waitFor(
        "first run",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );

      const stopped = Option.getOrThrow(yield* service.stopRun({ id: first.id }));
      NodeAssert.equal(stopped.status, "stopped");

      // Output and assignment changes leave the stopped run alone.
      yield* change(
        harness,
        yield* repository.update({ actor, id: task.id, output: "note", assigneeAgentRunId: null }),
      );
      yield* Effect.sleep("150 millis");
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 1);

      // Re-entering the trigger status after the stop starts it again.
      yield* tick;
      yield* change(harness, yield* repository.update({ actor, id: task.id, status: "Backlog" }));
      yield* change(harness, yield* repository.update({ actor, id: task.id, status: "To Do" }));
      yield* waitFor(
        "second run",
        runsOf(repository, "t").pipe(Effect.map((runs) => (runs.length === 2 ? runs : undefined))),
      );
    }),
  );
});

test("a run-status agent handles each failure once and a failed run is not replayed", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls, endRun } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      yield* repository.upsertAgent(
        agentInput("doctor", { startStatuses: [], startRunStatuses: ["failed"] }),
      );
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const devRun = yield* waitFor(
        "developer run",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );
      NodeAssert.equal(devRun.agentId, "dev", "the doctor does not start on task state alone");
      yield* waitFor(
        "the developer's first turn",
        Effect.sync(() => (turnsTo(calls, devRun.threadId).length > 0 ? true : undefined)),
      );

      endRun(devRun.threadId, "failed", { lastError: "quota exhausted" });
      const doctorRun = yield* waitFor(
        "doctor run",
        runsOf(repository, "t").pipe(
          Effect.map((runs) => runs.find((run) => run.agentId === "doctor")),
        ),
      );
      NodeAssert.equal(doctorRun.triggerRunId, devRun.id);
      const prompt = yield* waitFor(
        "the doctor's first turn",
        Effect.sync(() => turnsTo(calls, doctorRun.threadId)[0]),
      );
      NodeAssert.match(prompt, /Triggering run:/);
      NodeAssert.match(prompt, /reason: quota exhausted/);
      // The failed run held the task: it leaves active work as Failed, a status
      // change that moves no trigger.
      const failedTask = Option.getOrThrow(yield* repository.getById({ id: task.id }));
      NodeAssert.equal(failedTask.status, "Failed");
      NodeAssert.equal(failedTask.triggerChangedAt, task.triggerChangedAt);
      // A tag or notBefore change starts nothing in Failed, so the advice
      // says to bring the task back to a start status.
      const {
        events: [failure],
      } = yield* repository.events({ taskId: task.id, kinds: ["task.agent-failed"] });
      const recovery = (failure?.payload as { readonly recovery?: string } | undefined)?.recovery;
      NodeAssert.match(recovery ?? "", /move the task back to a status its agent starts on/);
      NodeAssert.doesNotMatch(recovery ?? "", /notBefore/);
      NodeAssert.match(
        failedTask.output ?? "",
        /move the task back to the status its worker starts on/,
      );

      // The doctor fails too: nobody starts again.
      endRun(doctorRun.threadId, "failed", { lastError: "quota exhausted" });
      yield* waitFor(
        "doctor failure",
        repository
          .getAgentRunById({ id: doctorRun.id })
          .pipe(
            Effect.map((run) => (Option.getOrThrow(run).status === "failed" ? true : undefined)),
          ),
      );
      yield* Effect.sleep("300 millis");
      const runs = yield* runsOf(repository, "t");
      NodeAssert.deepEqual(runs.map(({ agentId, status }) => `${agentId}:${status}`).sort(), [
        "dev:failed",
        "doctor:failed",
      ]);

      // The doctor's retry moves the task back to To Do; the developer then runs again.
      yield* change(harness, yield* repository.update({ actor, id: task.id, status: "To Do" }));
      yield* waitFor(
        "developer retry",
        runsOf(repository, "t").pipe(
          Effect.map((all) =>
            all.filter((run) => run.agentId === "dev").length === 2 ? true : undefined,
          ),
        ),
      );
    }),
  );
});

test("on workflow 1 a crashed run leaves its task's status, and a continuation keeps it", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls, endRun } = harness;
      yield* repository.setWorkflowVersion({ version: 1 });
      yield* repository.upsertAgent(agentInput("dev"));
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const devRun = yield* waitFor(
        "developer run",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );
      yield* waitFor(
        "the developer's first turn",
        Effect.sync(() => (turnsTo(calls, devRun.threadId).length > 0 ? true : undefined)),
      );
      endRun(devRun.threadId, "failed", { lastError: "quota exhausted" });
      yield* waitFor(
        "developer failure",
        repository
          .getAgentRunById({ id: devRun.id })
          .pipe(
            Effect.map((run) => (Option.getOrThrow(run).status === "failed" ? true : undefined)),
          ),
      );
      const current = () =>
        repository.getById({ id: task.id }).pipe(Effect.map((found) => Option.getOrThrow(found)));
      NodeAssert.equal((yield* current()).status, "To Do");
      // The task stays in its start status, so the old advice still works.
      const {
        events: [failure],
      } = yield* repository.events({ taskId: task.id, kinds: ["task.agent-failed"] });
      NodeAssert.equal(
        (failure?.payload as { readonly recovery?: string } | undefined)?.recovery,
        TASK_AGENT_RUN_RECOVERY_HINT,
      );

      // Failed is a plain status on workflow 1: continuing the run leaves it.
      yield* repository.update({ actor, id: task.id, status: "Failed" });
      const continued = yield* service.messageRun({ id: devRun.id, text: "Go on." });
      NodeAssert.ok(continued.ok);
      NodeAssert.equal((yield* current()).status, "Failed");
    }),
  );
});

test("notBefore holds a matching task until its time", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const task = yield* repository.upsert(
        taskInput("t", { notBefore: new Date(Date.now() + 1_000).toISOString() }),
      );
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      yield* Effect.sleep("300 millis");
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 0);
      yield* waitFor(
        "run after notBefore",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
        8_000,
      );
    }),
  );
});

test("no agent starts on an archived task, and unarchiving lets a matching agent start", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const created = yield* repository.upsert(taskInput("t"));
      const archived = yield* archiveTask(repository, created.id);
      yield* service.scheduleTaskChanged({ task: archived, reason: "archived" });
      yield* Effect.sleep("300 millis");
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 0);
      const restored = yield* archiveTask(repository, created.id, false);
      yield* service.scheduleTaskChanged({ task: restored, reason: "unarchived" });
      yield* waitFor(
        "run after unarchive",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );
    }),
  );
});

test("an archived agent never starts on a matching task, and unarchiving it lets it start", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      // Archived regardless of enabled: the agent keeps enabled for when it comes back.
      yield* repository.upsertAgent({ ...agentInput("dev"), archivedAt: isoNow() });
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      yield* service.recover;
      yield* Effect.sleep("300 millis");
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 0);
      const unarchived = yield* repository.upsertAgent({ ...agentInput("dev"), archivedAt: null });
      yield* service.scheduleAgentChanged({ agent: unarchived, reason: "upserted" });
      yield* waitFor(
        "run after the agent's unarchive",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );
    }),
  );
});

test("an unarchive keeps its caller's ceiling until the agent starts", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls } = harness;
      const withMode = (runtimeMode: "approval-required" | "full-access") =>
        agentInput("dev", { config: { ...agentInput("dev").config, runtimeMode } });
      yield* repository.upsertAgent(withMode("approval-required"));
      const ceiling = { runtimeMode: "approval-required", interactionMode: "default" } as const;
      // The agent was within the ceiling when the caller unarchived, and became
      // broader before its reconciliation ran.
      yield* repository.upsertAgent(withMode("full-access"));
      const blocked = yield* archiveTask(repository, (yield* repository.upsert(taskInput("t"))).id);
      yield* service.scheduleTaskChanged({
        task: yield* archiveTask(repository, blocked.id, false),
        reason: "unarchived",
        startCeiling: ceiling,
      });
      // Jobs run in order: once the next task's run starts, the first job is done.
      const allowed = yield* repository.upsert(taskInput("u"));
      yield* service.scheduleTaskChanged({ task: allowed, reason: "created" });
      yield* waitFor("run on u", runsOf(repository, "u").pipe(Effect.map((runs) => runs[0])));
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 0);
      NodeAssert.equal(calls.filter((call) => call.type === "thread.create").length, 1);

      // Within the ceiling it starts.
      yield* repository.upsertAgent(withMode("approval-required"));
      yield* service.scheduleTaskChanged({
        task: blocked,
        reason: "unarchived",
        startCeiling: ceiling,
      });
      yield* waitFor("run on t", runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])));
    }),
  );
});

test("task_create with a tasks list starts one run per task created in a start status", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const tools = yield* Effect.provide(
        TaskToolService,
        TaskToolServiceLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(TaskRepository, repository),
              Layer.succeed(TaskAgentService, service),
              Layer.succeed(TaskPromptSettingsStore, {} as never),
              Layer.succeed(TaskToolContextResolver, {
                resolve: () =>
                  Effect.succeed({
                    projects: [],
                    resolvedProject: { project: { id: project, title: "Project" } },
                  } as never),
              }),
              Layer.succeed(ThreadManagementService, {} as never),
              Layer.succeed(ProjectStoreV2, {} as never),
              Layer.succeed(InboxProject, {} as never),
              Layer.succeed(TaskScheduleService, {} as never),
              Layer.succeed(InstructionUpdatesService, {} as never),
              deterministicCrypto(),
            ),
          ),
        ),
      );
      const result = yield* tools.call({
        name: "task_create",
        args: {
          tasks: ["a", "b", "c"].map((id) => ({
            id,
            title: id,
            description: "",
            status: id === "b" ? "Backlog" : "To Do",
            audience: "agent",
          })),
        },
        context: { source: "provider", mutationPolicy: "allow", threadId: ThreadId.make("chat") },
      });
      NodeAssert.equal(result.isError, false, result.text);

      // Jobs run in order: once a later task's run starts, the list's jobs are done.
      const next = yield* repository.upsert(taskInput("z"));
      yield* service.scheduleTaskChanged({ task: next, reason: "created" });
      yield* waitFor("run on z", runsOf(repository, "z").pipe(Effect.map((runs) => runs[0])));
      NodeAssert.equal((yield* runsOf(repository, "a")).length, 1);
      NodeAssert.equal((yield* runsOf(repository, "b")).length, 0);
      NodeAssert.equal((yield* runsOf(repository, "c")).length, 1);
      NodeAssert.equal(calls.filter((call) => call.type === "thread.create").length, 3);
    }),
  );
});

test("an agent made broader just before an agent's unarchive commits keeps the task archived, also after recovery", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls } = harness;
      const withMode = (runtimeMode: "approval-required" | "full-access") =>
        agentInput("dev", { config: { ...agentInput("dev").config, runtimeMode } });
      yield* repository.upsertAgent(withMode("approval-required"));
      const task = yield* archiveTask(repository, (yield* repository.upsert(taskInput("t"))).id);
      // Another writer makes the agent full-access after the tool's own reads
      // and right before the unarchive's transaction opens.
      const racing: TaskRepositoryShape = {
        ...repository,
        withChangeTransaction: (effect) =>
          repository
            .upsertAgent(withMode("full-access"))
            .pipe(Effect.andThen(repository.withChangeTransaction(effect))),
      };
      const tools = yield* Effect.provide(
        TaskToolService,
        TaskToolServiceLive.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(TaskRepository, racing),
              Layer.succeed(TaskAgentService, service),
              Layer.succeed(TaskPromptSettingsStore, {} as never),
              Layer.succeed(TaskToolContextResolver, {} as never),
              Layer.succeed(ThreadManagementService, {} as never),
              Layer.succeed(ProjectStoreV2, {} as never),
              Layer.succeed(InboxProject, {} as never),
              Layer.succeed(TaskScheduleService, {} as never),
              Layer.succeed(InstructionUpdatesService, {} as never),
              deterministicCrypto(),
            ),
          ),
        ),
      );
      const caller: TaskToolInvocationContext = {
        source: "provider",
        mutationPolicy: "allow",
        threadId: ThreadId.make("thread-caller"),
        live: true,
        runtimeMode: "approval-required",
        interactionMode: "default",
      };
      const unarchive = (context: TaskToolInvocationContext) =>
        tools
          .call({ name: "task_unarchive", args: { ids: [task.id] }, context })
          .pipe(Effect.map((result) => JSON.parse(result.text)));

      // The agent is within the caller's modes when the call starts.
      const preview = yield* unarchive({ ...caller, mutationPolicy: "deny" });
      NodeAssert.equal(preview.results[0].outcome, "unarchived");
      const result = yield* unarchive(caller);
      NodeAssert.equal(result.results[0].outcome, "refused");
      NodeAssert.match(result.results[0].reason, /full-access/);
      const stored = () =>
        repository.getById({ id: task.id }).pipe(Effect.map((found) => Option.getOrThrow(found)));
      NodeAssert.notEqual((yield* stored()).archivedAt, null);

      // Jobs run in order: once the next task's run starts, any queued job is done.
      const next = yield* repository.upsert(taskInput("u"));
      yield* service.scheduleTaskChanged({ task: next, reason: "created" });
      yield* waitFor("run on u", runsOf(repository, "u").pipe(Effect.map((runs) => runs[0])));
      // A restart reconciles every task without a ceiling: it starts the
      // full-access agent on an active task, but not on the archived one.
      yield* repository.upsert(taskInput("w"));
      yield* service.recover;
      NodeAssert.equal((yield* runsOf(repository, "w")).length, 1);
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 0);
      NodeAssert.equal(calls.filter((call) => call.type === "thread.create").length, 2);
      NodeAssert.notEqual((yield* stored()).archivedAt, null);
    }),
  );
});

test("after the upgrade, finished work in a start status is not replayed and unstarted work still starts", async () => {
  const at = (minute: number) => `2026-09-30T10:${String(minute).padStart(2, "0")}:00.000Z`;
  await withScheduler(
    (harness) =>
      Effect.gen(function* () {
        const { repository, service } = harness;
        yield* service.recover;
        yield* waitFor(
          "the never-run task to start",
          runsOf(repository, "fresh").pipe(Effect.map((runs) => runs[0])),
        );
        yield* Effect.sleep("300 millis");
        NodeAssert.equal(
          (yield* runsOf(repository, "finished")).length,
          1,
          "a completed run edited later is not replayed",
        );
        NodeAssert.equal(
          (yield* runsOf(repository, "failed")).length,
          1,
          "a failed run is not replayed",
        );
        NodeAssert.equal(
          Option.getOrThrow(yield* repository.getById({ id: TaskId.make("finished") }))
            .triggerChangedAt,
          at(5),
        );
        NodeAssert.equal(
          (yield* runsOf(repository, "shared")).length,
          2,
          "an agent that finished before another agent on the same task is not replayed",
        );
      }),
    (db) => {
      db.prepare(`INSERT INTO task_agents (id, project_id, name, enabled, start_statuses_json,
        start_tags_json, config_json, concurrency_key, created_at, updated_at)
        VALUES ('dev', 'project-1', 'Dev', 1, '["To Do"]', '[]', ?, 'legacy-key', ?, ?)`).run(
        JSON.stringify({ role: "Dev", modelSelection, instructions: "Work." }),
        at(0),
        at(0),
      );
      const task = db.prepare(`INSERT INTO tasks (id, rank, project_id, title, description, output,
        status, priority, created_by, assignee_worker_id, source_thread_id, source_run_id,
        metadata_json, created_at, updated_at, closed_at)
        VALUES (?, ?, 'project-1', ?, '', NULL, 'To Do', NULL, 'test', NULL, NULL, NULL, 'null', ?, ?, NULL)`);
      const run = db.prepare(`INSERT INTO task_agent_runs (id, task_id, agent_id, thread_id,
        model_selection_json, status, started_at, completed_at)
        VALUES (?, ?, 'dev', ?, ?, ?, ?, ?)`);
      // Finished at :05, then its output was edited at :09.
      task.run("finished", "0000000100000000", "Finished", at(1), at(9));
      run.run(
        "run-finished",
        "finished",
        "thread-finished",
        JSON.stringify(modelSelection),
        "completed",
        at(2),
        at(5),
      );
      // Failed before claiming, still in To Do.
      task.run("failed", "0000000200000000", "Failed", at(1), at(6));
      run.run(
        "run-failed",
        "failed",
        "thread-failed",
        JSON.stringify(modelSelection),
        "failed",
        at(3),
        at(6),
      );
      task.run("fresh", "0000000300000000", "Fresh", at(1), at(1));
      // Two agents worked on one task: the developer finished at :04, the reviewer at :05.
      db.prepare(`INSERT INTO task_agents (id, project_id, name, enabled, start_statuses_json,
        start_tags_json, config_json, concurrency_key, created_at, updated_at)
        VALUES ('reviewer', 'project-1', 'Reviewer', 1, '["To Do"]', '["shared"]', ?, NULL, ?, ?)`).run(
        JSON.stringify({ role: "Reviewer", modelSelection, instructions: "Review." }),
        at(0),
        at(0),
      );
      task.run("shared", "0000000400000000", "Shared", at(1), at(5));
      db.prepare("INSERT INTO task_tags (task_id, tag) VALUES ('shared', 'shared')").run();
      run.run(
        "run-shared-dev",
        "shared",
        "thread-shared-dev",
        JSON.stringify(modelSelection),
        "completed",
        at(2),
        at(4),
      );
      db.prepare(`INSERT INTO task_agent_runs (id, task_id, agent_id, thread_id,
        model_selection_json, status, started_at, completed_at)
        VALUES ('run-shared-reviewer', 'shared', 'reviewer', 'thread-shared-reviewer', ?, 'completed', ?, ?)`).run(
        JSON.stringify(modelSelection),
        at(4),
        at(5),
      );
    },
  );
});

test("the V1 cutover's tool-name rewrite does not replay completed work on the first v2 start", async () => {
  const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls } = harness;
      // A V1 agent naming V1 tools, with finished work on tasks still in its start status.
      yield* repository.upsertAgent(
        agentInput("dev", {
          config: {
            role: "Dev",
            modelSelection,
            tools: ["thread_search"],
            instructions: "Claim with mcp__cue_tasks__task_update.",
          },
          createdAt: minutesAgo(30),
          updatedAt: minutesAgo(30),
        }),
      );
      for (const id of ["done-1", "done-2"]) {
        yield* repository.upsert(
          taskInput(id, { createdAt: minutesAgo(20), updatedAt: minutesAgo(20) }),
        );
        yield* repository.createAgentRun(
          runInput(`run-${id}`, id, "dev", {
            status: "completed",
            startedAt: minutesAgo(15),
            completedAt: minutesAgo(10),
          }),
        );
      }

      const report = yield* runTaskV1Cutover({ now: minutesAgo(1) }).pipe(
        Effect.provide(
          TaskPromptSettingsStoreLive.pipe(
            Layer.provide(AllChatsInstructionsLive),
            Layer.provide(ServerSettings.layerTest()),
            Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      NodeAssert.deepEqual(
        report.rewrittenAgents.map((agent) => agent.agentId),
        ["dev"],
      );
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentById({ id: TaskAgentId.make("dev") })).config
          .instructions,
        "Claim with mcp__t3-code__task_update.",
      );

      yield* service.recover;
      yield* Effect.sleep("300 millis");
      NodeAssert.equal((yield* runsOf(repository, "done-1")).length, 1);
      NodeAssert.equal((yield* runsOf(repository, "done-2")).length, 1);
      NodeAssert.deepEqual(calls, []);
    }),
  );
});

test("a person interrupting the turn stops the run after its grace period without triggering run-status agents", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls, endRun } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      yield* repository.upsertAgent(
        agentInput("doctor", { startStatuses: [], startRunStatuses: ["failed", "interrupted"] }),
      );
      for (const id of ["interrupted", "interrupted-recently", "failed"]) {
        yield* service.scheduleTaskChanged({
          task: yield* repository.upsert(taskInput(id)),
          reason: "created",
        });
      }
      const devRun = (taskId: string) =>
        Effect.gen(function* () {
          const run = yield* waitFor(
            `run on ${taskId}`,
            runsOf(repository, taskId).pipe(Effect.map((runs) => runs[0])),
          );
          yield* waitFor(
            `first turn on ${taskId}`,
            Effect.sync(() => (turnsTo(calls, run.threadId).length > 0 ? true : undefined)),
          );
          return run;
        });
      const ended = (taskId: string) =>
        waitFor(
          `run on ${taskId} to end`,
          runsOf(repository, taskId).pipe(
            Effect.map((runs) =>
              runs.find((run) => run.agentId === "dev" && run.completedAt !== null),
            ),
          ),
        );

      // The person interrupted the turn and did not continue it within the grace period.
      endRun((yield* devRun("interrupted")).threadId, "interrupted", { endedAt: pastGrace() });
      NodeAssert.equal((yield* ended("interrupted")).status, "stopped");

      // A provider failure is a failure, and the run-status agent handles it.
      endRun((yield* devRun("failed")).threadId, "failed", { lastError: "interrupt failed" });
      NodeAssert.equal((yield* ended("failed")).status, "failed");
      yield* waitFor(
        "the doctor for the real failure",
        runsOf(repository, "failed").pipe(
          Effect.map((runs) => runs.find((run) => run.agentId === "doctor")),
        ),
      );

      // Within the grace period a person may still continue the thread.
      const recent = yield* devRun("interrupted-recently");
      endRun(recent.threadId, "interrupted");
      yield* Effect.sleep("1300 millis");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: recent.id })).completedAt,
        null,
      );
      for (const id of ["interrupted", "interrupted-recently"]) {
        NodeAssert.deepEqual(
          (yield* runsOf(repository, id)).map(({ agentId }) => agentId),
          ["dev"],
        );
      }
    }),
  );
});

test("an abandoned result finalization is replayed or rolled back by recovery, and stop resolves it", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, endRun } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const started = new Map<string, TaskAgentRun>();
      for (const id of ["replayed", "rolled-back", "stopped"]) {
        const task = yield* repository.upsert(taskInput(id));
        yield* service.scheduleTaskChanged({ task, reason: "created" });
        started.set(
          id,
          yield* waitFor(
            `the ${id} run to start`,
            runsOf(repository, id).pipe(Effect.map((runs) => runs[0])),
          ),
        );
      }
      // The state a crash leaves between claiming the result and committing it.
      for (const run of started.values()) {
        NodeAssert.ok(
          yield* repository.claimAgentRunFinalization({
            id: run.id,
            finalizingStatus: "finalizing:result",
          }),
        );
      }
      endRun(started.get("replayed")!.threadId, "completed", {
        reply: { status: "Needs Review", summary: "replayed result" },
      });
      // Ended long ago without a result: nothing to replay.
      endRun(started.get("rolled-back")!.threadId, "completed", { endedAt: pastGrace() });

      yield* service.recover;
      const runStatus = (id: string) =>
        repository
          .getAgentRunById({ id: started.get(id)!.id })
          .pipe(Effect.map((run) => Option.getOrThrow(run)));
      const replayed = yield* waitFor(
        "the replayed result",
        runStatus("replayed").pipe(Effect.map((run) => (run.completedAt ? run : undefined))),
      );
      NodeAssert.equal(replayed.status, "completed");
      const replayedTask = Option.getOrThrow(
        yield* repository.getById({ id: TaskId.make("replayed") }),
      );
      NodeAssert.equal(replayedTask.status, "Needs Review");
      NodeAssert.equal(replayedTask.output, "replayed result");
      NodeAssert.equal(replayedTask.assigneeAgentRunId, null);

      const rolledBack = yield* waitFor(
        "the rolled-back run",
        runStatus("rolled-back").pipe(Effect.map((run) => (run.completedAt ? run : undefined))),
      );
      NodeAssert.equal(rolledBack.status, "failed");
      NodeAssert.match(
        Option.getOrThrow(yield* repository.getById({ id: TaskId.make("rolled-back") })).output ??
          "",
        /didn't update the task or report a result/,
      );

      // Still running in v2: a person's stop ends it.
      NodeAssert.equal((yield* runStatus("stopped")).status, "finalizing:result");
      const stopped = yield* service.stopRun({ id: started.get("stopped")!.id });
      NodeAssert.equal(Option.getOrThrow(stopped).status, "stopped");
      NodeAssert.notEqual(Option.getOrThrow(stopped).completedAt, null);
    }),
  );
});

/** An agent no task state starts, so every run in these tests is explicit. */
const idleAgent = (id: string, overrides: Partial<TaskAgent> = {}) =>
  agentInput(id, { startStatuses: ["Never"], ...overrides });

test("messaging an active run sends its next turn and creates no run", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls } = harness;
      yield* repository.upsertAgent(idleAgent("dev"));
      yield* repository.upsert(taskInput("t"));
      const run = yield* repository.createAgentRun(runInput("r1", "t", "dev"));

      const result = yield* service.messageRun({ id: run.id, text: "Also check the docs." });
      NodeAssert.deepEqual(result, { ok: true, run, continued: false });
      NodeAssert.deepEqual(turnsTo(calls, run.threadId), ["Also check the docs."]);
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 1);
    }),
  );
});

test("messaging an ended run continues it in its thread, and its own result finishes the continuation", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls, endRun, seedRun } = harness;
      yield* repository.upsertAgent(idleAgent("dev"));
      const before = "2026-01-01T00:00:00.000Z";
      const previous = new Map<string, TaskAgentRun>();
      const taskBefore = new Map<string, Task>();
      for (const status of ["completed", "failed", "stopped"] as const) {
        // notBefore gates trigger starts only, never an explicit message.
        const created = yield* repository.upsert(
          taskInput(status, {
            notBefore: new Date(Date.now() + 3_600_000).toISOString(),
            // As the server leaves a task whose run failed while holding it.
            ...(status === "failed" ? { status: "Failed" } : {}),
          }),
        );
        taskBefore.set(status, created);
        const run = yield* repository.createAgentRun(runInput(`${status}-1`, status, "dev"));
        yield* finish(repository, run, status);
        previous.set(status, run);
      }
      // How each previous run left its thread; none of it may end the continuation.
      seedRun(previous.get("completed")!.threadId, "completed", {
        reply: { status: "Needs Review", summary: "old result" },
        endedAt: before,
      });
      seedRun(previous.get("failed")!.threadId, "failed", {
        lastError: "usage limit",
        endedAt: before,
      });
      seedRun(previous.get("stopped")!.threadId, "interrupted", { endedAt: before });
      yield* tick;

      const continuations = new Map<string, TaskAgentRun>();
      for (const [status, run] of previous) {
        const result = yield* service.messageRun({ id: run.id, text: "The limit reset; go on." });
        NodeAssert.ok(result.ok, status);
        NodeAssert.equal(result.continued, true);
        NodeAssert.equal(result.run.threadId, run.threadId, "same thread");
        NodeAssert.equal(result.run.continuesRunId, run.id);
        NodeAssert.equal(result.run.triggerRunId, null);
        NodeAssert.equal(result.run.status, "running");
        const [turn] = turnsTo(calls, run.threadId);
        NodeAssert.match(turn!, new RegExp(`agentRunId: ${result.run.id}`));
        NodeAssert.match(turn!, /The limit reset; go on\.$/);
        NodeAssert.equal(
          Option.getOrThrow(yield* repository.getAgentRunById({ id: run.id })).status,
          status,
          "the messaged run keeps its status",
        );
        // A continued Failed task is back in progress; no trigger moves.
        const continuedTask = Option.getOrThrow(
          yield* repository.getById({ id: TaskId.make(status) }),
        );
        NodeAssert.equal(continuedTask.status, status === "failed" ? "In Progress" : "To Do");
        NodeAssert.equal(continuedTask.triggerChangedAt, taskBefore.get(status)!.triggerChangedAt);
        continuations.set(status, result.run);
      }

      // Reconciliation ticks see only the continuation's own v2 run: it keeps running.
      yield* Effect.sleep("1300 millis");
      for (const [status, run] of continuations) {
        NodeAssert.equal(
          Option.getOrThrow(yield* repository.getAgentRunById({ id: run.id })).completedAt,
          null,
          `${status} continuation still running`,
        );
      }

      for (const [status, run] of continuations) {
        endRun(run.threadId, "completed", {
          reply: { status: "Needs Review", summary: `continued ${status}` },
        });
      }
      for (const [status, run] of continuations) {
        const finished = yield* waitFor(
          `${status} continuation result`,
          repository.getAgentRunById({ id: run.id }).pipe(
            Effect.map((found) => {
              const current = Option.getOrThrow(found);
              return current.completedAt ? current : undefined;
            }),
          ),
        );
        NodeAssert.equal(finished.status, "completed");
        const task = Option.getOrThrow(yield* repository.getById({ id: TaskId.make(status) }));
        NodeAssert.equal(task.status, "Needs Review");
        NodeAssert.equal(task.output, `continued ${status}`);
      }
    }),
  );
});

test("messaging refuses another active run of the agent, an archived task, and a disabled agent", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls } = harness;
      yield* repository.upsertAgent(idleAgent("dev"));
      yield* repository.upsert(taskInput("t"));
      const ended = yield* repository.createAgentRun(runInput("r1", "t", "dev"));
      yield* finish(repository, ended, "failed");
      yield* tick;
      const active = yield* repository.createAgentRun(runInput("r2", "t", "dev"));

      const busy = yield* service.messageRun({ id: ended.id, text: "go" });
      NodeAssert.ok(!busy.ok);
      NodeAssert.equal(busy.activeRunId, active.id);
      NodeAssert.match(busy.error, /Message that run instead \(run r2,/);

      yield* finish(repository, active, "completed");
      yield* archiveTask(repository, TaskId.make("t"));
      const archived = yield* service.messageRun({ id: ended.id, text: "go" });
      NodeAssert.ok(!archived.ok);
      NodeAssert.match(archived.error, /is archived/);

      yield* archiveTask(repository, TaskId.make("t"), false);
      yield* repository.upsertAgent(idleAgent("dev", { enabled: false }));
      const disabled = yield* service.messageRun({ id: ended.id, text: "go" });
      NodeAssert.ok(!disabled.ok);
      NodeAssert.match(disabled.error, /is disabled/);

      yield* repository.upsertAgent(idleAgent("dev", { archivedAt: isoNow() }));
      const archivedAgent = yield* service.messageRun({ id: ended.id, text: "go" });
      NodeAssert.ok(!archivedAgent.ok);
      NodeAssert.match(archivedAgent.error, /Agent 'dev' \(dev\) is archived/);

      const missing = yield* service.messageRun({ id: TaskAgentRunId.make("nope"), text: "go" });
      NodeAssert.ok(!missing.ok);
      NodeAssert.match(missing.error, /'nope' was not found/);

      NodeAssert.equal((yield* runsOf(repository, "t")).length, 2, "no run was created");
      NodeAssert.equal(calls.length, 0, "no turn was sent");
    }),
  );
});

test("a failed continuation triggers a run-status agent once", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, endRun } = harness;
      yield* repository.upsertAgent(idleAgent("dev"));
      yield* repository.upsertAgent(
        agentInput("doctor", { startStatuses: [], startRunStatuses: ["failed"] }),
      );
      yield* repository.upsert(taskInput("t"));
      yield* tick;
      const run = yield* repository.createAgentRun(runInput("r1", "t", "dev"));
      yield* finish(repository, run, "completed");

      const result = yield* service.messageRun({ id: run.id, text: "One more thing." });
      NodeAssert.ok(result.ok);
      const continuation = result.run;
      endRun(continuation.threadId, "failed", { lastError: "usage limit" });
      const doctorRun = yield* waitFor(
        "doctor run",
        runsOf(repository, "t").pipe(
          Effect.map((runs) => runs.find((candidate) => candidate.agentId === "doctor")),
        ),
      );
      NodeAssert.equal(doctorRun.triggerRunId, continuation.id);
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: continuation.id })).status,
        "failed",
      );

      yield* finish(repository, doctorRun, "completed");
      yield* service.scheduleTaskChanged({
        task: Option.getOrThrow(yield* repository.getById({ id: TaskId.make("t") })),
        reason: "run-finished",
      });
      yield* Effect.sleep("300 millis");
      NodeAssert.equal(
        (yield* runsOf(repository, "t")).filter((candidate) => candidate.agentId === "doctor")
          .length,
        1,
      );
    }),
  );
});

test("a queued change uses the stored task, so archiving or disabling before it is processed starts nothing", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, calls } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      // The job carries the task as it was when queued; the task is archived before it runs.
      const queued = yield* repository.upsert(taskInput("closed-later"));
      yield* archiveTask(repository, queued.id);
      yield* service.scheduleTaskChanged({ task: queued, reason: "created" });
      yield* Effect.sleep("300 millis");
      NodeAssert.equal((yield* runsOf(repository, "closed-later")).length, 0);
      // Same for an agent disabled after the change was queued.
      const open = yield* repository.upsert(taskInput("agent-disabled-later"));
      yield* repository.upsertAgent({ ...agentInput("dev"), enabled: false });
      yield* service.scheduleTaskChanged({ task: open, reason: "created" });
      yield* Effect.sleep("300 millis");
      NodeAssert.equal((yield* runsOf(repository, "agent-disabled-later")).length, 0);
      NodeAssert.equal(
        calls.filter((call) => call.type === "thread.create").length,
        0,
        "no provider thread starts",
      );
    }),
  );
});

test("a delayed duplicate stop of a finished run leaves the continuation on its thread alone", async () => {
  const gate = { release: () => {}, paused: false };
  const released = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  let pauseNextStopClaim = false;
  await withScheduler(
    (harness) =>
      Effect.gen(function* () {
        const { repository, service, calls } = harness;
        yield* repository.upsertAgent(agentInput("dev"));
        const task = yield* repository.upsert(taskInput("t"));
        yield* service.scheduleTaskChanged({ task, reason: "created" });
        const first = yield* waitFor(
          "first run",
          runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
        );
        yield* waitFor(
          "the first turn",
          Effect.sync(() => (turnsTo(calls, first.threadId).length > 0 ? true : undefined)),
        );

        // Stop A claims finalization and pauses; stop B (same claim kind) and a
        // continuation message arrive meanwhile. They must wait for A, so neither
        // can be undone by A's late interrupt.
        pauseNextStopClaim = true;
        const stopA = yield* Effect.forkChild(service.stopRun({ id: first.id }));
        yield* waitFor(
          "stop A to pause",
          Effect.sync(() => (gate.paused ? true : undefined)),
        );
        const stopB = yield* Effect.forkChild(service.stopRun({ id: first.id }));
        const message = yield* Effect.forkChild(
          service.messageRun({ id: first.id, text: "Continue." }),
        );
        yield* Effect.sleep("100 millis");
        NodeAssert.equal(
          calls.filter((call) => call.type === "turn").length,
          1,
          "the continuation waits for the finalizer that holds the thread",
        );

        gate.release();
        yield* Fiber.join(stopA);
        yield* Fiber.join(stopB);
        const continued = yield* Fiber.join(message);
        NodeAssert.equal(continued.ok, true);
        const startIndex = calls.findLastIndex((call) => call.type === "turn");
        NodeAssert.deepEqual(
          calls.slice(startIndex + 1).map(({ type }) => type),
          [],
          "no interrupt after the continuation's turn",
        );
        const runs = yield* runsOf(repository, "t");
        NodeAssert.equal(runs.filter((run) => run.completedAt === null).length, 1);
      }),
    undefined,
    (repository) => ({
      ...repository,
      claimAgentRunFinalization: (input) =>
        repository.claimAgentRunFinalization(input).pipe(
          Effect.tap(() =>
            pauseNextStopClaim && input.finalizingStatus === "finalizing:stopped"
              ? Effect.promise(() => {
                  pauseNextStopClaim = false;
                  gate.paused = true;
                  return released;
                })
              : Effect.void,
          ),
        ),
    }),
  );
});

test("an archive, postponement, agent archive or agent deletion between the start checks and the run insert prevents the start", async () => {
  const pause: { taskId: string | null; reached: boolean; release: () => void } = {
    taskId: null,
    reached: false,
    release: () => {},
  };
  await withScheduler(
    (harness) =>
      Effect.gen(function* () {
        const { repository, service, calls } = harness;
        const cases = [
          {
            id: "archived-meanwhile",
            cancel: (taskId: TaskId) => archiveTask(repository, taskId),
          },
          {
            id: "postponed-meanwhile",
            cancel: (taskId: TaskId) =>
              repository.update({
                actor,
                id: taskId,
                notBefore: new Date(Date.now() + 3_600_000).toISOString(),
              }),
          },
          {
            id: "agent-archived-meanwhile",
            cancel: () => repository.upsertAgent({ ...agentInput("dev"), archivedAt: isoNow() }),
          },
          {
            id: "agent-deleted-meanwhile",
            cancel: () => repository.deleteAgent({ id: TaskAgentId.make("dev") }),
          },
        ] as const;
        for (const { id, cancel } of cases) {
          yield* repository.upsertAgent(agentInput("dev"));
          const task = yield* repository.upsert(taskInput(id));
          const released = new Promise<void>((resolve) => {
            pause.release = resolve;
          });
          pause.taskId = id;
          pause.reached = false;
          yield* service.scheduleTaskChanged({ task, reason: "created" });
          // The scheduler passed its eligibility checks and is about to insert the run.
          yield* waitFor(
            `start of ${id} to pause`,
            Effect.sync(() => (pause.reached ? true : undefined)),
          );
          yield* cancel(task.id);
          pause.release();
          yield* Effect.sleep("200 millis");
          NodeAssert.equal((yield* runsOf(repository, id)).length, 0, id);
          void released;
        }
        NodeAssert.equal(calls.filter((call) => call.type === "thread.create").length, 0);
      }),
    undefined,
    (repository) => ({
      ...repository,
      // The history lookup runs after the eligibility checks and before the insert.
      searchAgentRuns: (input) =>
        repository.searchAgentRuns(input).pipe(
          Effect.tap(() =>
            pause.taskId !== null && input.taskId === pause.taskId
              ? Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      pause.reached = true;
                      pause.taskId = null;
                      const release = pause.release;
                      pause.release = () => {
                        release();
                        resolve();
                      };
                    }),
                )
              : Effect.void,
          ),
        ),
    }),
  );
});

test("an archive, disable or agent deletion just before a continuation is inserted refuses the message", async () => {
  const pause: { armed: boolean; reached: boolean; release: () => void } = {
    armed: false,
    reached: false,
    release: () => {},
  };
  await withScheduler(
    (harness) =>
      Effect.gen(function* () {
        const { repository, service, calls } = harness;
        const cases = [
          {
            id: "archived-before-continue",
            cancel: (taskId: TaskId) => archiveTask(repository, taskId),
          },
          {
            id: "disabled-before-continue",
            cancel: () => repository.upsertAgent({ ...agentInput("dev"), enabled: false }),
          },
          {
            id: "deleted-before-continue",
            cancel: () => repository.deleteAgent({ id: TaskAgentId.make("dev") }),
          },
        ] as const;
        for (const { id, cancel } of cases) {
          yield* repository.upsertAgent(agentInput("dev"));
          const task = yield* repository.upsert(taskInput(id));
          yield* service.scheduleTaskChanged({ task, reason: "created" });
          const first = yield* waitFor(
            `run on ${id}`,
            runsOf(repository, id).pipe(Effect.map((runs) => runs[0])),
          );
          yield* service.stopRun({ id: first.id });
          const turnsBefore = calls.filter((call) => call.type === "turn").length;

          pause.armed = true;
          pause.reached = false;
          const message = yield* Effect.forkChild(
            service.messageRun({ id: first.id, text: "Continue." }),
          );
          // The message passed its checks and is about to insert the continuation.
          yield* waitFor(
            `message on ${id} to pause`,
            Effect.sync(() => (pause.reached ? true : undefined)),
          );
          yield* cancel(task.id);
          pause.release();
          const result = yield* Fiber.join(message);
          NodeAssert.equal(result.ok, false, id);
          NodeAssert.equal((yield* runsOf(repository, id)).length, 1, id);
          NodeAssert.equal(
            calls.filter((call) => call.type === "turn").length,
            turnsBefore,
            `${id}: no turn sent`,
          );
        }
      }),
    undefined,
    (repository) => ({
      ...repository,
      // messageRun looks for another active run right before inserting.
      findActiveAgentRunForTaskAgent: (input) =>
        repository.findActiveAgentRunForTaskAgent(input).pipe(
          Effect.tap(() =>
            pause.armed
              ? Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      pause.armed = false;
                      pause.reached = true;
                      pause.release = resolve;
                    }),
                )
              : Effect.void,
          ),
        ),
    }),
  );
});

/**
 * Jobs run in order: once an agent task queued after `pending` has a run, the
 * jobs before it are done. Lets a test assert that nothing started.
 */
const settled = (harness: Harness, probeId: string, overrides: Partial<Task> = {}) =>
  Effect.gen(function* () {
    const probe = yield* harness.repository.upsert(taskInput(probeId, overrides));
    yield* harness.service.scheduleTaskChanged({ task: probe, reason: "created" });
    yield* waitFor(
      `run on ${probeId}`,
      runsOf(harness.repository, probeId).pipe(Effect.map((runs) => runs[0])),
    );
  });

test("audience, kind and project changes are trigger changes", async () => {
  const layer = await database();
  await Effect.runPromise(
    Effect.gen(function* () {
      const repository = yield* TaskRepository;
      const created = yield* repository.upsert(taskInput("t", { audience: "person" }));
      NodeAssert.equal(created.audience, "person");
      NodeAssert.equal(created.kind, "task");
      let last = created.triggerChangedAt;
      for (const [label, patch] of [
        ["audience", { audience: "agent" }],
        ["project", { projectId: ProjectId.make("project-2") }],
        ["kind", { audience: "person", kind: "routine" }],
      ] as const) {
        yield* tick;
        const changed = yield* repository.update({ actor, id: created.id, ...patch });
        NodeAssert.ok(
          Date.parse(changed.triggerChangedAt) > Date.parse(last),
          `${label} must count`,
        );
        last = changed.triggerChangedAt;
      }
      // Keeping them is not a change; an update without them keeps them.
      yield* tick;
      const same = yield* repository.update({
        actor,
        id: created.id,
        kind: "routine",
        output: "x",
      });
      NodeAssert.equal(same.triggerChangedAt, last);
      NodeAssert.deepEqual([same.audience, same.kind], ["person", "routine"]);
      // A routine must stay a person task.
      yield* Effect.flip(repository.update({ actor, id: created.id, audience: "agent" }));
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getById({ id: created.id })).audience,
        "person",
      );
    }).pipe(Effect.provide(layer)),
  );
});

test("a person task never starts a status-only or catch-all agent; adding its tags hands it to a tagged agent", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("status-only"));
      yield* repository.upsertAgent(agentInput("catch-all", { startStatuses: [] }));
      yield* repository.upsertAgent(agentInput("tagged", { startTags: ["dev"] }));
      const task = yield* repository.upsert(taskInput("mine", { audience: "person" }));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      yield* settled(harness, "probe");
      NodeAssert.equal((yield* runsOf(repository, "mine")).length, 0);
      NodeAssert.deepEqual(
        (yield* repository.listTriggerCandidates()).map(({ id }) => id),
        ["probe"],
        "an untagged person task is not a candidate",
      );

      const tagged = yield* repository.addTag({ taskId: task.id, tag: "dev", updatedAt: isoNow() });
      yield* service.scheduleTaskChanged({ task: tagged, reason: "tag-added" });
      const [run] = yield* waitFor(
        "the tagged agent's run",
        runsOf(repository, "mine").pipe(Effect.map((runs) => (runs.length > 0 ? runs : undefined))),
      );
      NodeAssert.equal(run!.agentId, "tagged");
      // Recovery goes over the candidates and starts no other agent on it.
      yield* service.recover;
      yield* settled(harness, "probe-2");
      NodeAssert.deepEqual(
        (yield* runsOf(repository, "mine")).map(({ agentId }) => agentId),
        ["tagged"],
      );
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getById({ id: task.id })).audience,
        "person",
        "the task stays the person's",
      );
    }),
  );
});

test("setting audience to agent starts a status-only agent, and setting it back does not stop the run", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const task = yield* repository.upsert(taskInput("t", { audience: "person" }));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      yield* settled(harness, "probe");
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 0);

      yield* change(harness, yield* repository.update({ actor, id: task.id, audience: "agent" }));
      const run = yield* waitFor(
        "run after the hand-off",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );

      yield* change(harness, yield* repository.update({ actor, id: task.id, audience: "person" }));
      yield* settled(harness, "probe-2");
      const still = Option.getOrThrow(yield* repository.getAgentRunById({ id: run.id }));
      NodeAssert.equal(still.completedAt, null);
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 1);
    }),
  );
});

test("a routine never starts an agent, not even one whose tags it carries", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(
        agentInput("tagged", { startStatuses: [], startTags: ["dev"] }),
      );
      yield* repository.upsertAgent(agentInput("status-only"));
      const routine = yield* repository.upsert(
        taskInput("routine", { audience: "person", kind: "routine", tags: ["dev"] }),
      );
      yield* service.scheduleTaskChanged({ task: routine, reason: "created" });
      yield* service.recover;
      yield* settled(harness, "probe");
      NodeAssert.equal((yield* runsOf(repository, "routine")).length, 0);
      NodeAssert.ok(
        !(yield* repository.listTriggerCandidates()).some(({ id }) => id === "routine"),
      );
    }),
  );
});

test("moving a task to another project starts that project's agent", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(
        agentInput("other", { projectId: ProjectId.make("project-2") }),
      );
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      yield* settled(harness, "probe", { projectId: ProjectId.make("project-2") });
      NodeAssert.equal((yield* runsOf(repository, "t")).length, 0);
      yield* change(
        harness,
        yield* repository.update({ actor, id: task.id, projectId: ProjectId.make("project-2") }),
      );
      const run = yield* waitFor(
        "run in the new project",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );
      NodeAssert.equal(run.agentId, "other");
    }),
  );
});

test("an audience or kind change between the start checks and the run insert prevents the start", async () => {
  const pause: { taskId: string | null; reached: boolean; release: () => void } = {
    taskId: null,
    reached: false,
    release: () => {},
  };
  await withScheduler(
    (harness) =>
      Effect.gen(function* () {
        const { repository, service, calls } = harness;
        yield* repository.upsertAgent(agentInput("dev"));
        const cases = [
          { id: "to-person", patch: { audience: "person" } },
          { id: "to-routine", patch: { audience: "person", kind: "routine" } },
        ] as const;
        for (const { id, patch } of cases) {
          const task = yield* repository.upsert(taskInput(id));
          pause.taskId = id;
          pause.reached = false;
          yield* service.scheduleTaskChanged({ task, reason: "created" });
          yield* waitFor(
            `start of ${id} to pause`,
            Effect.sync(() => (pause.reached ? true : undefined)),
          );
          yield* repository.update({ actor, id: task.id, ...patch });
          pause.release();
          yield* settled(harness, `probe-${id}`);
          NodeAssert.equal((yield* runsOf(repository, id)).length, 0, id);
        }
        NodeAssert.equal(
          calls.filter((call) => call.type === "thread.create").length,
          cases.length,
          "only the probes started",
        );
      }),
    undefined,
    (repository) => ({
      ...repository,
      // The history lookup runs after the eligibility checks and before the insert.
      searchAgentRuns: (input) =>
        repository.searchAgentRuns(input).pipe(
          Effect.tap(() =>
            pause.taskId !== null && input.taskId === pause.taskId
              ? Effect.promise(
                  () =>
                    new Promise<void>((resolve) => {
                      pause.reached = true;
                      pause.taskId = null;
                      pause.release = resolve;
                    }),
                )
              : Effect.void,
          ),
        ),
    }),
  );
});

test("the planner's Restore starts no agent: an agent task is Restored before it is unarchived", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service } = harness;
      yield* repository.upsertAgent(agentInput("dev", { startTags: ["dev"] }));
      const archived = yield* repository.upsert(
        taskInput("archived", { tags: ["dev"], audience: "agent", archivedAt: isoNow() }),
      );
      const done = yield* repository.upsert(
        taskInput("done", { tags: ["dev"], audience: "agent", status: "Done" }),
      );
      // The planner's order: the status first, then the unarchive.
      for (const { id } of [archived, done]) {
        yield* change(
          harness,
          yield* repository.update({ actor, id, status: AGENT_RESTORED_STATUS }),
        );
      }
      yield* service.scheduleTaskChanged({
        task: yield* archiveTask(repository, archived.id, false),
        reason: "unarchived",
      });
      yield* settled(harness, "probe", { tags: ["dev"] });
      for (const id of ["archived", "done"]) {
        NodeAssert.equal((yield* runsOf(repository, id)).length, 0, `${id} starts nothing`);
        const task = Option.getOrThrow(yield* repository.getById({ id: TaskId.make(id) }));
        NodeAssert.deepEqual([task.status, task.archivedAt], [AGENT_RESTORED_STATUS, null]);
      }
    }),
  );
});

test("a finished run releases its thread's provider sessions", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, endRun, calls } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const run = yield* waitFor(
        "the run to start",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );
      const releases = () =>
        calls.filter((call) => call.type === "release" && call.threadId === run.threadId);

      // A periodic pass while the provider still works releases nothing.
      yield* Effect.sleep("1200 millis");
      NodeAssert.equal(releases().length, 0);

      endRun(run.threadId, "completed", {
        reply: { status: "Needs Review", summary: "done" },
      });
      yield* waitFor(
        "the provider sessions to be released",
        Effect.sync(() => releases()[0]),
      );
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: run.id })).status,
        "completed",
      );
    }),
  );
});

test("pending delegates keep a task-agent run alive and restart the grace window when cleared", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const {
        repository,
        service,
        endRun,
        setPendingBackgroundTasks,
        setDelegatedTaskResultPending,
      } = harness;
      yield* repository.upsertAgent(agentInput("dev"));
      const task = yield* repository.upsert(taskInput("t"));
      yield* service.scheduleTaskChanged({ task, reason: "created" });
      const run = yield* waitFor(
        "the run to start",
        runsOf(repository, "t").pipe(Effect.map((runs) => runs[0])),
      );

      setPendingBackgroundTasks(run.threadId, [{ taskId: "delegate-1", kind: "subagent" }]);
      endRun(run.threadId, "completed", {
        endedAt: new Date(Date.now() - 5 * 60 * 1_000).toISOString(),
      });

      yield* Effect.sleep("1200 millis");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: run.id })).status,
        "running",
      );

      // Even after pendingBackgroundTasks clears, an undelivered delegate wake-up holds the run.
      setPendingBackgroundTasks(run.threadId, []);
      setDelegatedTaskResultPending(run.threadId, true);
      yield* Effect.sleep("1200 millis");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: run.id })).status,
        "running",
      );

      // Clearing all pending work starts a fresh 2-minute grace window so the parent wake turn can land.
      setDelegatedTaskResultPending(run.threadId, false);
      yield* Effect.sleep("1200 millis");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getAgentRunById({ id: run.id })).status,
        "running",
      );

      // A fully rolled-back run must still stop after the grace window even if delegatedTaskResultPending reports true.
      setDelegatedTaskResultPending(run.threadId, true);
      endRun(run.threadId, "rolled_back", {
        endedAt: new Date(Date.now() - 5 * 60 * 1_000).toISOString(),
      });
      yield* waitFor(
        "the rolled-back run to stop",
        repository
          .getAgentRunById({ id: run.id })
          .pipe(
            Effect.map((found) =>
              Option.isSome(found) && found.value.status === "stopped" ? found.value : undefined,
            ),
          ),
      );
    }),
  );
});

test("server promotes the bottom queued task only on To Do worker completion, pauses on crash, ignores stale/postponed tasks, and skips reviewers", async () => {
  await withScheduler((harness) =>
    Effect.gen(function* () {
      const { repository, service, endRun } = harness;
      yield* repository.upsertAgent(
        agentInput("dev", { startStatuses: ["To Do"], startTags: ["dev"] }),
      );
      yield* repository.upsertAgent(
        agentInput("reviewer", { startStatuses: ["To Verify"], startTags: ["dev"] }),
      );
      // Stale In Progress and postponed To Do tasks must not jam the queue.
      yield* repository.upsert(
        taskInput("stale", { status: "In Progress", tags: ["dev"], audience: "agent" }),
      );
      yield* repository.upsert(
        taskInput("later", {
          status: "To Do",
          tags: ["dev"],
          audience: "agent",
          notBefore: new Date(Date.now() + 60 * 60 * 1_000).toISOString(),
        }),
      );
      // New tasks go to the top; queues run from the bottom, so q1 is below q2.
      const q1 = yield* repository.upsert(
        taskInput("q1", { status: "Queued", tags: ["dev"], audience: "agent" }),
      );
      const q2 = yield* repository.upsert(
        taskInput("q2", { status: "Queued", tags: ["dev"], audience: "agent" }),
      );
      const broken = yield* repository.upsert(
        taskInput("broken", { status: "To Do", tags: ["dev"], audience: "agent" }),
      );
      yield* service.scheduleTaskChanged({ task: broken, reason: "created" });

      const brokenRun = yield* waitFor(
        "broken run to start",
        runsOf(repository, "broken").pipe(Effect.map((runs) => runs[0])),
      );

      // A crash must pause the queue instead of burning through Queued tasks.
      endRun(brokenRun.threadId, "failed", { lastError: "usage limit" });
      yield* waitFor(
        "broken run to fail",
        repository
          .getAgentRunById({ id: brokenRun.id })
          .pipe(
            Effect.map((found) =>
              Option.isSome(found) && found.value.status === "failed" ? found.value : undefined,
            ),
          ),
      );
      yield* Effect.sleep("200 millis");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getById({ id: q1.id })).status,
        "Queued",
      );
      NodeAssert.equal((yield* runsOf(repository, "q1")).length, 0);

      // A reviewer starting on To Verify sharing tag "dev" must never pull Queued work into To Verify.
      const reviewTask = yield* repository.upsert(
        taskInput("review-me", { status: "To Verify", tags: ["dev"], audience: "agent" }),
      );
      yield* service.scheduleTaskChanged({ task: reviewTask, reason: "created" });
      const reviewRun = yield* waitFor(
        "reviewer run to start",
        runsOf(repository, "review-me").pipe(Effect.map((runs) => runs[0])),
      );
      endRun(reviewRun.threadId, "completed", {
        reply: { status: "Done", summary: "reviewed" },
      });
      yield* waitFor(
        "reviewer run to complete",
        repository
          .getAgentRunById({ id: reviewRun.id })
          .pipe(
            Effect.map((found) =>
              Option.isSome(found) && found.value.status === "completed" ? found.value : undefined,
            ),
          ),
      );
      yield* Effect.sleep("200 millis");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getById({ id: q1.id })).status,
        "Queued",
      );

      // Normal completion promotes q1 even if the finished task stays To Do and a postponed To Do task exists.
      const okTask = yield* repository.upsert(
        taskInput("ok", { status: "To Do", tags: ["dev"], audience: "agent" }),
      );
      yield* service.scheduleTaskChanged({ task: okTask, reason: "created" });
      const okRun = yield* waitFor(
        "ok run to start",
        runsOf(repository, "ok").pipe(Effect.map((runs) => runs[0])),
      );
      endRun(okRun.threadId, "completed", {
        reply: { status: "To Do", summary: "ok done" },
      });
      yield* waitFor(
        "bottom queued task q1 to be promoted and started",
        runsOf(repository, "q1").pipe(Effect.map((runs) => runs[0])),
      );
      NodeAssert.equal(Option.getOrThrow(yield* repository.getById({ id: q1.id })).status, "To Do");
      NodeAssert.equal(
        Option.getOrThrow(yield* repository.getById({ id: q2.id })).status,
        "Queued",
      );
    }),
  );
});
