import * as NodeOS from "node:os";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointRef,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  PipelineDefinition,
  PipelineError,
  PipelineRun,
  PipelineRunStartInput,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ServerCommand,
  type OrchestrationV2ThreadShell,
  type PipelineRunId,
  type PipelineRunSummary,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  parseThreadSegmentFromAttachmentId,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import type { ThreadLaunchInput } from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import type {
  ThreadManagementSendInput,
  ThreadManagementWaitResult,
} from "../orchestration-v2/ThreadManagementService.ts";
import * as ResourceCleanupService from "../orchestration-v2/ResourceCleanupService.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as PipelineService from "./PipelineService.ts";
import * as PipelineStore from "./PipelineStore.ts";
import { beforeRestoreRef } from "./pipelineWorkspace.ts";

const decodeDefinition = Schema.decodeSync(PipelineDefinition);
const decodeRun = Schema.decodeSync(PipelineRun);
const decodeStart = Schema.decodeSync(PipelineRunStartInput);
const decodeThreadId = Schema.decodeSync(ThreadId);
const decodeRunId = Schema.decodeSync(Schema.String) as (id: string) => PipelineRunId;
const decodeCheckpointRef = Schema.decodeSync(CheckpointRef);

const TEST_WORKTREES_DIR = "/t3-test-worktrees";
const ATTACHMENTS_DIR = `${NodeOS.tmpdir()}/t3-pipeline-attachments-${process.pid}`;
/** Worktrees the server manages: a folder per repository below its worktrees directory. */
const MANAGED_ROOT = `${TEST_WORKTREES_DIR}/repo`;

const NOW = "2026-10-28T10:00:00.000Z";
const PIPELINE_ID = "pipeline-1";

const step = (id: string, promptTemplate: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Step ${id}`,
  modelSelection: { instanceId: "codex", model: "gpt-5" },
  runtimeMode: "full-access" as const,
  skills: [],
  promptTemplate,
  pauseBefore: false,
  ...extra,
});

const definition = (steps: ReadonlyArray<ReturnType<typeof step>>) =>
  decodeDefinition({ id: PIPELINE_ID, name: "Review", steps, createdAt: NOW, updatedAt: NOW });

const twoSteps = (extraBuild: Record<string, unknown> = {}) => [
  step("plan", "{{input}}", { skills: ["plan-skill"] }),
  step("build", "Build from: {{previous.output}}", extraBuild),
];

const startInput = (
  commandId: string,
  input = "Fix the bug\nwith details",
  workspaceStrategy: typeof PipelineRunStartInput.Encoded.workspaceStrategy = { type: "root" },
) =>
  decodeStart({
    commandId,
    pipelineId: PIPELINE_ID,
    projectId: "project-1",
    input,
    workspaceStrategy,
  });

type RunStatus = "completed" | "failed" | "interrupted";

interface CannedOutput {
  readonly reply?: string;
  readonly error?: string;
}

/** Mocks for the launch and thread-management seams; every wait is a Deferred the test settles. */
const makeHarness = Effect.gen(function* () {
  const launches = yield* Queue.unbounded<{ input: ThreadLaunchInput; threadId: ThreadId }>();
  const waitsStarted = yield* Queue.unbounded<ThreadId>();
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const cleanedAttachments = yield* Queue.unbounded<ReadonlyArray<string>>();
  const interrupted = yield* Deferred.make<ThreadId>();
  const subscriptions = yield* Queue.unbounded<number>();
  const subscribed = yield* Deferred.make<void>();
  const stopStarted = yield* Queue.unbounded<ThreadId>();
  const stopGate = yield* Deferred.make<void>();
  const sendGate = yield* Deferred.make<void>();
  const launchGate = yield* Deferred.make<void>();
  const idleChecks = yield* Queue.unbounded<ThreadId>();
  const deletes = yield* Queue.unbounded<ThreadId>();
  const providerEnabled = yield* Ref.make(true);
  const compactions =
    yield* Queue.unbounded<Extract<OrchestrationV2ServerCommand, { type: "message.dispatch" }>>();
  /** Launches and compactions in the order they happened. */
  const trace: Array<string> = [];
  /** What the projection reports about a step thread when a compaction decides; eligible by default. */
  const compactionState = new Map<ThreadId, { usedTokens?: number | null; latestText?: string }>();
  const behavior = {
    providerCompacts: true,
    failCompactDispatch: false,
    holdStops: false,
    holdSends: false,
    holdLaunches: false,
    failFirstSubscription: false,
    failParentCreate: false,
    failIssueLink: false,
    subscriptionCount: 0,
    worktreeRoot: "/wt",
    restoreFails: false,
    /** Threads run in a task folder: a repository scope sits under the root scope. */
    repositoryScopes: false,
    /** Threads run in a task folder with tracked repositories, whether or not a scope recorded one. */
    taskFolderRepositories: false,
    /** A completed settle first hands off the thread's reply, as a step agent would. */
    autoHandoff: true,
  };
  /** Threads whose agent is still stopping: their shell reports an active run. */
  const activeRuns = new Set<ThreadId>();
  const checkpointOps: Array<{ op: "has" | "capture" | "restore"; cwd: string; ref: string }> = [];
  /** Threads whose shell has no workspace, as after a failed worktree setup. */
  const unrecordedWorkspaces = new Set<ThreadId>();
  const deletedThreads = new Set<ThreadId>();
  const archivedThreads = new Set<ThreadId>();
  /** Threads whose agent watches pull request 7; ending the watch removes them. */
  const watchedThreads = new Set<ThreadId>();
  const commands: Array<OrchestrationV2ServerCommand> = [];
  /** Each issue link asked for, and whether its thread had been created by then. */
  const issueLinks: Array<{
    readonly input: ThreadIssueService.LinkThreadIssueInput;
    readonly threadCreated: boolean;
  }> = [];
  /** Keyed by the run a wait names, else by its thread. */
  const waits = new Map<string, Deferred.Deferred<ThreadManagementWaitResult>>();
  const sentMessages = yield* Queue.unbounded<{
    input: ThreadManagementSendInput;
    runId: string;
  }>();
  /** Keyed by a run id, else by a thread for all its runs. */
  const outputs = new Map<string, CannedOutput>();

  const runFor = (
    threadId: ThreadId,
    status: RunStatus,
    runId?: string,
    { ordinal = 1, userMessageId = `message-of:${runId ?? threadId}` } = {},
  ) =>
    ({
      id: runId ?? `run-of:${threadId}`,
      status,
      ordinal,
      userMessageId,
    }) as unknown as OrchestrationV2Run;

  const waitFor = (key: string) => {
    const existing = waits.get(key);
    if (existing !== undefined) return existing;
    const created = Deferred.makeUnsafe<ThreadManagementWaitResult>();
    waits.set(key, created);
    return created;
  };

  /**
   * Settles the thread's next (or current) wait, or the wait for one run of it; a later call
   * replaces an already settled one.
   */
  const settle = Effect.fn("harness.settle")(function* (
    threadId: ThreadId,
    status: RunStatus,
    runId?: string,
  ) {
    const run = runFor(threadId, status, runId);
    yield* resolveWait(runId ?? threadId, { threadId, run, timedOut: false, resultRun: run });
  });

  const resolveWait = Effect.fn("harness.resolveWait")(function* (
    key: string,
    result: ThreadManagementWaitResult,
  ) {
    const current = waitFor(key);
    if (yield* Deferred.isDone(current)) {
      const replacement = Deferred.makeUnsafe<ThreadManagementWaitResult>();
      waits.set(key, replacement);
      yield* Deferred.succeed(replacement, result);
    } else {
      yield* Deferred.succeed(current, result);
    }
  });

  /** Settles the thread's wait after a monitor, by default a pull request watch, woke it. */
  const settleAfterWake = Effect.fn("harness.settleAfterWake")(function* (
    threadId: ThreadId,
    wakeRunId: string,
    userMessageId = "message:pr-watch:wake",
  ) {
    yield* resolveWait(threadId, {
      threadId,
      run: runFor(threadId, "completed", wakeRunId, { ordinal: 2, userMessageId }),
      timedOut: false,
      resultRun: runFor(threadId, "completed"),
    });
  });

  /** Delegated work a thread still has, as the projection reports it. */
  const delegatedWork = new Map<
    ThreadId,
    {
      backgroundTasks: ReadonlyArray<{ taskId: string; description?: string }>;
      subagents: ReadonlyArray<
        Pick<OrchestrationV2Subagent, "status"> &
          Partial<Pick<OrchestrationV2Subagent, "title" | "completionDelivery">>
      >;
    }
  >();

  const recordsFor = (threadId: ThreadId, runId = `run-of:${threadId}`) => {
    const work = delegatedWork.get(threadId);
    const output = outputs.get(runId) ?? outputs.get(threadId) ?? {};
    const turnItems: Array<Record<string, unknown>> = [];
    if (output.reply !== undefined) {
      turnItems.push({
        type: "assistant_message",
        runId,
        ordinal: 1,
        text: output.reply,
        messageId: "message-1",
      });
    }
    if (output.error !== undefined) {
      turnItems.push({ type: "error", runId, ordinal: 3, failure: { message: output.error } });
    }
    const messages =
      output.reply === undefined
        ? []
        : [{ id: "message-1", runId, role: "assistant", text: output.reply }];
    return {
      runs: [],
      messages,
      turnItems,
      subagents: (work?.subagents ?? []).map((subagent) => ({
        title: null,
        prompt: "Look into it",
        ...subagent,
      })),
      providerThreads: [{ pendingBackgroundTasks: work?.backgroundTasks ?? [] }],
      providerTurns: [],
    };
  };

  const compactionRecordsFor = (threadId: ThreadId, fields: ReadonlyArray<string>) => {
    const state = compactionState.get(threadId) ?? {};
    const runId = `run-of:${threadId}`;
    if (fields.join() === "messages") {
      return {
        messages: [
          {
            id: "user-message",
            runId,
            role: "user",
            text: state.latestText ?? "Do the work",
            attachments: [],
          },
        ],
      };
    }
    return {
      thread: {
        id: threadId,
        projectId: "project-1",
        providerInstanceId: "codex",
        activeProviderThreadId: "provider-thread",
        deletedAt: null,
        archivedAt: archivedThreads.has(threadId) ? NOW : null,
      },
      runs: [
        {
          id: runId,
          ordinal: 1,
          status: "completed",
          userMessageId: "user-message",
          providerThreadId: "provider-thread",
          providerInstanceId: "codex",
        },
      ],
      providerThreads: [
        {
          id: "provider-thread",
          providerInstanceId: "codex",
          pendingBackgroundTasks: delegatedWork.get(threadId)?.backgroundTasks ?? [],
        },
      ],
      providerTurns:
        state.usedTokens === null
          ? []
          : [
              {
                providerThreadId: "provider-thread",
                tokenUsage: { usedTokens: state.usedTokens ?? 120_000, updatedAt: NOW },
              },
            ],
      runtimeRequests: [],
      turnItems: [],
      contextTransfers: [],
    };
  };

  const shellFor = (threadId: ThreadId) => {
    const recorded = threadId.startsWith("thread-of:") && !unrecordedWorkspaces.has(threadId);
    return {
      id: threadId,
      branch: recorded ? "feature" : null,
      worktreePath: recorded ? `${behavior.worktreeRoot}/${threadId}` : null,
      activeRunId: activeRuns.has(threadId) ? "run-active" : null,
      deletedAt: deletedThreads.has(threadId) ? "2026-10-28T10:00:00.000Z" : null,
      archivedAt: archivedThreads.has(threadId) ? "2026-10-28T10:00:00.000Z" : null,
      ...(watchedThreads.has(threadId)
        ? {
            pullRequests: [
              {
                host: "github.com",
                repository: "t3tools/t3code",
                number: 7,
                source: "agent",
                watch: { startedAt: "2026-10-28T10:00:00.000Z" },
              },
            ],
          }
        : {}),
    } as unknown as OrchestrationV2ThreadShell;
  };

  const layer = Layer.mergeAll(
    Layer.mock(TaskFolderStore.TaskFolderStore)({
      findContaining: (cwd) =>
        Effect.succeed(
          behavior.taskFolderRepositories
            ? ({
                root: cwd,
                repositories: [{ repositoryPath: "/projects/api", worktreePath: `${cwd}/api` }],
              } as never)
            : null,
        ),
    }),
    Layer.mock(ThreadLaunchService.ThreadLaunchService)({
      launch: (input) => {
        const threadId = decodeThreadId(`thread-of:${input.commandId}`);
        trace.push(`launch:${threadId}`);
        return Queue.offer(launches, { input, threadId }).pipe(
          Effect.andThen(behavior.holdLaunches ? Deferred.await(launchGate) : Effect.void),
          Effect.as({ threadId, projection: {} as never, resumed: false }),
        );
      },
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (command) =>
        Effect.gen(function* () {
          if (command.type === "thread.create" && behavior.failParentCreate) {
            return yield* Effect.fail(new Error("parent boom") as never);
          }
          if (command.type === "message.dispatch" && behavior.failCompactDispatch) {
            trace.push(`compact-failed:${command.threadId}`);
            return yield* Effect.fail(new Error("compact boom") as never);
          }
          commands.push(command);
          if (command.type === "thread.delete") yield* Queue.offer(deletes, command.threadId);
          if (command.type === "message.dispatch") {
            trace.push(`compact:${command.threadId}`);
            yield* Queue.offer(compactions, command);
          }
          // Like the orchestrator, Stop ends the thread's watches too.
          if (
            (command.type === "thread.pull-request.watch" && !command.watching) ||
            command.type === "thread.stop"
          ) {
            watchedThreads.delete(command.threadId);
          }
          if (command.type === "thread.stop") {
            yield* Queue.offer(stopStarted, command.threadId);
            if (behavior.holdStops) yield* Deferred.await(stopGate);
          }
          return { sequence: 0, storedEvents: [] };
        }),
      sendToThread: (input) =>
        Effect.gen(function* () {
          const runId = `turn-of:${input.messageId}`;
          yield* Queue.offer(sentMessages, { input, runId });
          if (behavior.holdSends) yield* Deferred.await(sendGate);
          return { run: { id: runId } } as never;
        }),
      waitForThread: (input) =>
        Queue.offer(waitsStarted, input.threadId).pipe(
          Effect.andThen(Deferred.await(waitFor(input.runId ?? input.threadId))),
          Effect.onInterrupt(() => Deferred.succeed(interrupted, input.threadId)),
        ),
      getProjectThreadRecords: (input, fields, filter) =>
        Effect.succeed(
          fields.length === 0 || filter?.includeLatestRun === true || fields.join() === "messages"
            ? compactionRecordsFor(input.threadId, fields)
            : recordsFor(input.threadId, filter?.messageRunIds?.[0]),
        ) as never,
      // A recovery sweep that reads a parent before the deletion watcher subscribed would wait forever.
      getThreadShell: (threadId) =>
        (threadId.startsWith("parent-") ? Deferred.await(subscribed) : Effect.void).pipe(
          Effect.andThen(
            activeRuns.has(threadId) ? Queue.offer(idleChecks, threadId) : Effect.void,
          ),
          Effect.as(shellFor(threadId)),
        ),
      getCheckpointContext: (threadId) => {
        const { worktreePath } = shellFor(threadId);
        return Effect.succeed({
          runs: [{ id: `run-of:${threadId}`, ordinal: 1, status: "failed" }],
          checkpoints: [],
          checkpointScopes:
            worktreePath === null
              ? []
              : [
                  {
                    id: `scope-of:${threadId}`,
                    runId: `run-of:${threadId}`,
                    kind: "root_run",
                    cwd: worktreePath,
                  },
                  ...(behavior.repositoryScopes
                    ? [
                        {
                          id: `repository-scope-of:${threadId}`,
                          runId: `run-of:${threadId}`,
                          kind: "manual",
                          cwd: `${worktreePath}/api`,
                          repositoryPath: "/projects/api",
                        },
                      ]
                    : []),
                ],
        }) as never;
      },
      isProviderInstanceEnabledForProject: () => Ref.get(providerEnabled),
      streamDomainEvents: Stream.unwrap(
        Effect.gen(function* () {
          behavior.subscriptionCount += 1;
          yield* Queue.offer(subscriptions, behavior.subscriptionCount);
          if (behavior.failFirstSubscription && behavior.subscriptionCount === 1) {
            return yield* Effect.fail(new Error("stream boom") as never);
          }
          yield* Deferred.succeed(subscribed, undefined);
          return Stream.fromQueue(events);
        }),
      ),
    }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({
      link: (input) =>
        behavior.failIssueLink
          ? Effect.fail(new Error("link boom") as never)
          : Effect.sync(() => {
              issueLinks.push({
                input,
                threadCreated: commands.some(
                  (command) =>
                    command.type === "thread.create" && command.threadId === input.threadId,
                ),
              });
              return { alreadyLinked: false };
            }),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.sync(
        () =>
          [
            {
              instanceId: "codex",
              slashCommands: behavior.providerCompacts ? [{ name: "compact" }] : [],
            },
          ] as never,
      ),
    }),
    Layer.mock(CheckpointStore.CheckpointStore)({
      hasCheckpointRef: ({ cwd, checkpointRef }) =>
        Effect.sync(() => {
          checkpointOps.push({ op: "has", cwd, ref: checkpointRef });
          return true;
        }),
      captureCheckpoint: ({ cwd, checkpointRef }) =>
        Effect.sync(() => {
          checkpointOps.push({ op: "capture", cwd, ref: checkpointRef });
          return null;
        }),
      restoreCheckpoint: ({ cwd, checkpointRef }) =>
        behavior.restoreFails
          ? Effect.fail(new Error("git boom") as never)
          : Effect.sync(() => {
              checkpointOps.push({ op: "restore", cwd, ref: checkpointRef });
              return true;
            }),
    }),
    // Only the worktrees directory is read, to tell managed worktrees from other folders.
    Layer.succeed(ServerConfig.ServerConfig, {
      worktreesDir: TEST_WORKTREES_DIR,
      attachmentsDir: ATTACHMENTS_DIR,
    } as ServerConfig.ServerConfig["Service"]),
    Layer.mock(DocumentText.DocumentText)({ ensure: () => Effect.undefined }),
    Layer.succeed(ResourceCleanupService.ResourceCleanupService, {
      cleanupScheduledTasks: () => Effect.void,
      cleanupTerminals: () => Effect.void,
      cleanupPreviews: () => Effect.void,
      cleanupDevices: () => Effect.void,
      cleanupAttachments: (ids) => Queue.offer(cleanedAttachments, ids),
    }),
    IdAllocator.layer,
    NodeServices.layer,
    ServerSettings.layerTest(),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));

  return {
    layer,
    launches,
    sentMessages,
    waitsStarted,
    events,
    cleanedAttachments,
    interrupted,
    providerEnabled,
    commands,
    issueLinks,
    deletes,
    compactions,
    compactionState,
    trace,
    outputs,
    delegatedWork,
    settle,
    settleAfterWake,
    subscriptions,
    stopStarted,
    stopGate,
    sendGate,
    launchGate,
    idleChecks,
    activeRuns,
    checkpointOps,
    behavior,
    unrecordedWorkspaces,
    deletedThreads,
    archivedThreads,
    watchedThreads,
  };
});

const baseLayer = PipelineStore.layer.pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

/** Runs a test body against a fresh harness and the real service over an in-memory database. */
const withService = <A, E>(
  body: (
    harness: Effect.Success<typeof makeHarness>,
    service: PipelineService.PipelineService["Service"],
    store: PipelineStore.PipelineStore["Service"],
  ) => Effect.Effect<A, E, PipelineStore.PipelineStore>,
  seed?: (
    store: PipelineStore.PipelineStore["Service"],
    harness: Effect.Success<typeof makeHarness>,
  ) => Effect.Effect<void, PipelineError>,
) =>
  Effect.gen(function* () {
    const harness = yield* makeHarness;
    const store = yield* PipelineStore.PipelineStore;
    yield* store.insertDefinition(definition(twoSteps()));
    if (seed !== undefined) yield* seed(store, harness);
    return yield* Effect.gen(function* () {
      const service = yield* PipelineService.PipelineService;
      const settle = harness.settle;
      harness.settle = (threadId, status, runId) =>
        (status === "completed" && harness.behavior.autoHandoff
          ? handoffOnceRecorded(
              service,
              threadId,
              (runId === undefined ? undefined : harness.outputs.get(runId))?.reply ??
                harness.outputs.get(threadId)?.reply ??
                "",
            )
          : Effect.void
        ).pipe(Effect.andThen(settle(threadId, status, runId)));
      return yield* body(harness, service, store);
    }).pipe(
      Effect.provide(
        PipelineService.layer.pipe(Layer.provide(harness.layer), Layer.provide(baseLayer)),
      ),
    );
  }).pipe(Effect.provide(baseLayer));

/** A launched prompt without the handoff instructions every step gets appended. */
const promptBody = (text: string | undefined) => text?.split("\n\nPipeline handoff:\n")[0];

/** Run id, step id and attempt inside `thread-of:pipeline-run:<runId>:<stepId>:<attempt>`. */
const parseStepThread = (threadId: ThreadId) => {
  const parts = threadId.slice("thread-of:pipeline-run:".length).split(":");
  return {
    runId: parts.slice(0, -2).join(":") as PipelineRunId,
    stepId: parts.at(-2),
    attempt: Number(parts.at(-1)),
  };
};

/**
 * Hands off like a step agent mid-turn. The launch is visible before the run records its thread,
 * so this first waits for that write; a stale attempt's thread is ignored.
 */
const handoffOnceRecorded = (
  service: PipelineService.PipelineService["Service"],
  threadId: ThreadId,
  output: string,
) =>
  Effect.gen(function* () {
    if (!threadId.startsWith("thread-of:pipeline-run:")) return;
    const { runId, stepId, attempt } = parseStepThread(threadId);
    yield* awaitRun(service, runId, (run) => {
      const current = run.steps.find((candidate) => candidate.stepId === stepId);
      return (
        current === undefined ||
        current.childThreadId === threadId ||
        current.attempt > attempt ||
        run.status === "cancelled" ||
        run.status === "completed"
      );
    });
    yield* Effect.ignore(service.handoffStep({ runId, threadId, output }));
  }).pipe(Effect.orDie);

const awaitRun = (
  service: PipelineService.PipelineService["Service"],
  runId: PipelineRunId,
  predicate: (run: PipelineRun) => boolean,
) =>
  service.subscribeRun({ runId }).pipe(
    Stream.filter((result) => predicate(result.run)),
    Stream.runHead,
    Effect.map((head) => Option.getOrThrow(head).run),
  );

const commandOfType = <T extends OrchestrationV2ServerCommand["type"]>(
  commands: ReadonlyArray<OrchestrationV2ServerCommand>,
  type: T,
) =>
  commands.filter(
    (command): command is Extract<OrchestrationV2ServerCommand, { readonly type: T }> =>
      command.type === type,
  );

it.effect("start creates the parent thread and launches step 0 with the skill prefix", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-1"));
      assert.strictEqual(run.id, "pipeline-run:cmd-1");
      assert.strictEqual(run.status, "running");

      const launched = yield* Queue.take(harness.launches);
      assert.strictEqual(launched.input.commandId, `pipeline-run:${run.id}:plan:1`);
      assert.strictEqual(launched.input.title, "Review · Step plan");
      assert.strictEqual(
        promptBody(launched.input.initialMessage?.text),
        "$plan-skill\n\nFix the bug\nwith details",
      );
      assert.strictEqual(launched.input.pipeline?.stepId, "plan");
      assert.strictEqual(launched.input.interactionMode, "default");
      assert.strictEqual(launched.input.pipeline?.runId, run.id);
      assert.deepStrictEqual(launched.input.workspaceStrategy, { type: "root" });

      const [parent] = commandOfType(harness.commands, "thread.create");
      assert.strictEqual(parent?.commandId, `pipeline-run:${run.id}:parent`);
      assert.strictEqual(parent?.threadId, run.parentThreadId);
      assert.strictEqual(parent?.title, "Fix the bug");
      assert.strictEqual(parent?.interactionMode, "default");
      assert.deepStrictEqual(parent?.pipeline, { runId: run.id, stepId: null });
      // The parent is titled like a chat, from the run's input.
      const titleRequests = commandOfType(harness.commands, "thread.metadata.update").filter(
        (command) => command.regenerateTitle === true,
      );
      assert.strictEqual(titleRequests.length, 1);
      assert.strictEqual(titleRequests[0]?.threadId, run.parentThreadId);
      assert.strictEqual(titleRequests[0]?.titleSource, "Fix the bug\nwith details");

      // A replayed commandId resolves to the same run and creates nothing more.
      const replay = yield* service.start(startInput("cmd-1"));
      assert.strictEqual(replay.run.id, run.id);
      assert.strictEqual(commandOfType(harness.commands, "thread.create").length, 1);
      assert.strictEqual(
        commandOfType(harness.commands, "thread.metadata.update").filter(
          (command) => command.regenerateTitle === true,
        ).length,
        1,
      );
    }),
  ),
);

it.effect("a finished step feeds the next one in its workspace, and the last step completes", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-2"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "first reply" });
      yield* harness.settle(first.threadId, "completed");

      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(second.input.commandId, `pipeline-run:${run.id}:build:1`);
      assert.strictEqual(promptBody(second.input.initialMessage?.text), "Build from: first reply");
      assert.deepStrictEqual(second.input.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: `/wt/${first.threadId}`,
        branch: "feature",
      });
      const [sync] = commandOfType(harness.commands, "thread.metadata.update").filter(
        (command) => command.regenerateTitle !== true,
      );
      assert.strictEqual(sync?.threadId, run.parentThreadId);
      assert.strictEqual(sync?.worktreePath, `/wt/${first.threadId}`);

      harness.outputs.set(second.threadId, { reply: "done" });
      yield* harness.settle(second.threadId, "completed");
      const finished = yield* awaitRun(
        service,
        run.id,
        (current) => current.status === "completed",
      );
      assert.isNotNull(finished.completedAt);
      assert.deepStrictEqual(
        finished.steps.map((current) => [current.status, current.outputPreview]),
        [
          ["completed", "first reply"],
          ["completed", "done"],
        ],
      );
    }),
  ),
);

it.effect("pauseBefore pauses the run and Continue re-captures the feeding output", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(definition(twoSteps({ pauseBefore: true })));
      const { run } = yield* service.start(startInput("cmd-3"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "first draft" });
      yield* harness.settle(first.threadId, "completed");

      const paused = yield* awaitRun(service, run.id, (current) => current.status === "paused");
      assert.strictEqual(paused.pauseReason, "awaiting_continue");
      assert.strictEqual(paused.currentStepIndex, 1);
      assert.strictEqual(yield* Queue.size(harness.launches), 0);
      // Rerunning the step the run is paused before would start it without Continue.
      const notRun = yield* Effect.flip(service.rerunFromStep({ runId: run.id, stepIndex: 1 }));
      assert.include(notRun.message, "has not run yet");
      harness.delegatedWork.set(first.threadId, {
        backgroundTasks: [{ taskId: "bg-1" }],
        subagents: [],
      });
      const refused = yield* Effect.flip(
        service.handoffStep({ runId: run.id, threadId: first.threadId, output: "refined draft" }),
      );
      assert.include(refused.message, "1 background task(s) still running (bg-1)");
      harness.delegatedWork.delete(first.threadId);

      // The user refines step 0 in its thread, then continues.
      harness.outputs.set(first.threadId, { reply: "refined draft" });
      yield* harness.settle(first.threadId, "completed");
      yield* service.continueRun({ runId: run.id, stepIndex: 1 });
      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(
        promptBody(second.input.initialMessage?.text),
        "Build from: refined draft",
      );
    }),
  ),
);

it.effect("a failed step pauses; retry relaunches, skip advances, stale indexes are rejected", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-4"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { error: "boom" });
      yield* harness.settle(first.threadId, "failed");
      const failed = yield* awaitRun(service, run.id, (current) => current.status === "paused");
      assert.strictEqual(failed.pauseReason, "step_failed");
      assert.strictEqual(failed.error, "boom");
      assert.strictEqual(failed.steps[0]?.status, "failed");
      assert.strictEqual(failed.steps[0]?.error, "boom");

      const stale = yield* Effect.flip(service.retryStep({ runId: run.id, stepIndex: 1 }));
      assert.instanceOf(stale, PipelineError);

      yield* service.retryStep({ runId: run.id, stepIndex: 0 });
      const retried = yield* Queue.take(harness.launches);
      assert.strictEqual(retried.input.commandId, `pipeline-run:${run.id}:plan:2`);
      assert.strictEqual(retried.input.title, "Review · Step plan (attempt 2)");
      // The retry joins the first attempt's workspace instead of creating it again.
      assert.deepStrictEqual(retried.input.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: `/wt/${first.threadId}`,
        branch: "feature",
      });

      harness.outputs.set(retried.threadId, { error: "boom again" });
      yield* harness.settle(retried.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.steps[0]?.error === "boom again");
      const skipped = yield* service.skipStep({ runId: run.id, stepIndex: 0 });
      assert.strictEqual(skipped.run.steps[0]?.status, "skipped");
      assert.strictEqual(skipped.run.currentStepIndex, 1);

      const next = yield* Queue.take(harness.launches);
      assert.strictEqual(next.input.commandId, `pipeline-run:${run.id}:build:1`);
      assert.strictEqual(promptBody(next.input.initialMessage?.text), "Build from: ");
      const outdated = yield* Effect.flip(service.skipStep({ runId: run.id, stepIndex: 0 }));
      assert.instanceOf(outdated, PipelineError);
    }),
  ),
);

it.effect("an interrupted result run pauses with step_stopped", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-5"));
      const first = yield* Queue.take(harness.launches);
      yield* harness.settle(first.threadId, "interrupted");
      const paused = yield* awaitRun(service, run.id, (current) => current.status === "paused");
      assert.strictEqual(paused.pauseReason, "step_stopped");
      assert.strictEqual(paused.steps[0]?.status, "stopped");
    }),
  ),
);

it.effect("cancel stops the child and the driver, and retry resumes from cancelled", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-6"));
      const first = yield* Queue.take(harness.launches);
      // The driver is now parked in the wait.
      assert.strictEqual(yield* Queue.take(harness.waitsStarted), first.threadId);

      const cancelled = yield* service.cancel({ runId: run.id });
      assert.strictEqual(cancelled.run.status, "cancelled");
      assert.strictEqual(cancelled.run.steps[0]?.status, "cancelled");
      assert.strictEqual(yield* Deferred.await(harness.interrupted), first.threadId);
      const [stop] = commandOfType(harness.commands, "thread.stop");
      assert.strictEqual(stop?.commandId, `pipeline-run:${run.id}:cancel:plan:1`);
      assert.strictEqual(stop?.threadId, first.threadId);

      yield* service.retryStep({ runId: run.id, stepIndex: 0 });
      const retried = yield* Queue.take(harness.launches);
      assert.strictEqual(retried.input.commandId, `pipeline-run:${run.id}:plan:2`);
      const resumed = yield* service.getRun(run.id);
      assert.strictEqual(resumed.status, "running");
    }),
  ),
);

const seedRun = (
  store: PipelineStore.PipelineStore["Service"],
  id: string,
  parent: string,
  stepPatch?: Parameters<PipelineStore.PipelineStore["Service"]["updateStep"]>[2],
) => {
  const { steps: _steps, ...run } = decodeRun({
    id,
    pipelineId: PIPELINE_ID,
    definition: { name: "Review", steps: twoSteps() },
    projectId: "project-1",
    parentThreadId: parent,
    input: "Fix",
    workspaceStrategy: { type: "root" },
    status: "running",
    pauseReason: null,
    error: null,
    currentStepIndex: 0,
    steps: [],
    createdBy: "user",
    creationSource: "web",
    createdAt: NOW,
    updatedAt: NOW,
    completedAt: null,
  });
  return store
    .insertRunWithSteps(run, [
      { index: 0, stepId: "plan" as never, pauseBefore: false },
      { index: 1, stepId: "build" as never, pauseBefore: false },
    ])
    .pipe(
      Effect.andThen(
        stepPatch === undefined ? Effect.void : store.updateStep(run.id, 0, stepPatch),
      ),
    );
};

it.effect("startup recovery re-waits running steps and relaunches unlaunched ones", () => {
  return withService(
    Effect.fn(function* (harness) {
      // Run "a" waits on its existing child; "b" never launched; "c" stopped between write and launch;
      // "d" was revising into its existing child.
      const launched = [yield* Queue.take(harness.launches), yield* Queue.take(harness.launches)];
      assert.sameMembers(
        launched.map((entry) => entry.input.commandId),
        ["pipeline-run:run-b:plan:1", "pipeline-run:run-c:plan:1"],
      );
      // The interrupted launch resumes from what its running write saved, not from a rebuild.
      const resumed = launched.find((entry) => entry.input.commandId.includes("run-c"));
      assert.strictEqual(resumed?.input.initialMessage?.text, "saved prompt");
      assert.deepStrictEqual(resumed?.input.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: "/saved/wt",
      });
      const waiting = [
        yield* Queue.take(harness.waitsStarted),
        yield* Queue.take(harness.waitsStarted),
        yield* Queue.take(harness.waitsStarted),
        yield* Queue.take(harness.waitsStarted),
      ];
      assert.include(waiting, decodeThreadId("child-a"));
      assert.include(waiting, decodeThreadId("child-d"));
      // The revision goes out once, with the ids a replay would reuse.
      const sent = yield* Queue.take(harness.sentMessages);
      assert.deepStrictEqual(
        [sent.input.threadId, sent.input.messageId, sent.input.commandId, sent.input.text],
        [
          "child-d",
          "pipeline-run-message:run-d:plan:2",
          "pipeline-run:run-d:revise-message:plan:2",
          "saved revision",
        ],
      );
      assert.strictEqual(yield* Queue.size(harness.sentMessages), 0);
      assert.strictEqual(yield* Queue.size(harness.launches), 0);
    }),
    (store) =>
      seedRun(store, "run-a", "parent-a", {
        status: "running",
        attempt: 1,
        childThreadId: decodeThreadId("child-a"),
      }).pipe(
        Effect.andThen(seedRun(store, "run-b", "parent-b")),
        Effect.andThen(
          seedRun(store, "run-c", "parent-c", {
            status: "running",
            attempt: 1,
            prompt: "saved prompt",
            workspaceStrategy: { type: "existing_worktree", worktreePath: "/saved/wt" },
          }),
        ),
        Effect.andThen(
          seedRun(store, "run-d", "parent-d", {
            status: "running",
            attempt: 2,
            childThreadId: decodeThreadId("child-d"),
            prompt: "saved revision",
            workspaceStrategy: { type: "root" },
            revising: true,
          }),
        ),
      ),
  );
});

it.effect(
  "start clamps step runtime modes to the caller's limit and names unavailable providers",
  () =>
    withService(
      Effect.fn(function* (harness, service) {
        const { run } = yield* service.start(startInput("cmd-9"), {
          createdBy: "agent",
          modeLimit: { runtimeMode: "approval-required", interactionMode: "plan" },
        });
        assert.deepStrictEqual(
          run.definition.steps.map((current) => current.runtimeMode),
          ["approval-required", "approval-required"],
        );
        assert.strictEqual(run.createdBy, "agent");
        const launched = yield* Queue.take(harness.launches);
        assert.strictEqual(launched.input.runtimeMode, "approval-required");
        assert.strictEqual(launched.input.interactionMode, "default");

        yield* Ref.set(harness.providerEnabled, false);
        const refused = yield* Effect.flip(service.start(startInput("cmd-9b")));
        assert.include(refused.message, '"Step plan" (codex)');
        assert.include(refused.message, '"Step build" (codex)');
      }),
    ),
);

it.effect("deleting the parent thread cancels the run and deletes its steps", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-10"));
      const first = yield* Queue.take(harness.launches);
      // The driver is parked in the wait before the delete lands.
      yield* Queue.take(harness.waitsStarted);
      yield* Queue.offer(harness.events, {
        type: "thread.deleted",
        threadId: run.parentThreadId,
      } as unknown as OrchestrationV2DomainEvent);
      const cancelled = yield* awaitRun(
        service,
        run.id,
        (current) => current.status === "cancelled",
      );
      assert.strictEqual(cancelled.steps[0]?.status, "cancelled");
      assert.strictEqual(yield* Deferred.await(harness.interrupted), first.threadId);
      assert.strictEqual(yield* Queue.take(harness.deletes), first.threadId);
    }),
  ),
);

it.effect("a step joins an earlier thread's workspace only when that thread recorded one", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const worktree = { type: "worktree", baseRef: "main" } as const;
      const { run } = yield* service.start(startInput("cmd-11", undefined, worktree));
      const first = yield* Queue.take(harness.launches);
      assert.deepStrictEqual(first.input.workspaceStrategy, worktree);
      // The worktree setup failed, so the thread has no path; the root checkout is not a substitute.
      harness.unrecordedWorkspaces.add(first.threadId);
      yield* harness.settle(first.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.status === "paused");

      yield* service.retryStep({ runId: run.id, stepIndex: 0 });
      const retried = yield* Queue.take(harness.launches);
      assert.deepStrictEqual(retried.input.workspaceStrategy, worktree);
      harness.unrecordedWorkspaces.add(retried.threadId);
      yield* harness.settle(retried.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.status === "paused");

      yield* service.skipStep({ runId: run.id, stepIndex: 0 });
      const next = yield* Queue.take(harness.launches);
      assert.deepStrictEqual(next.input.workspaceStrategy, worktree);
    }),
  ),
);

it.effect("a completed step without an answer feeds an empty string to the next prompt", () =>
  withService(
    Effect.fn(function* (harness, service) {
      yield* service.start(startInput("cmd-12"));
      const first = yield* Queue.take(harness.launches);
      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(promptBody(second.input.initialMessage?.text), "Build from: ");
    }),
  ),
);

it.effect("retry and skip stop the old thread and are refused without a parent thread", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-13"));
      const first = yield* Queue.take(harness.launches);
      yield* harness.settle(first.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.status === "paused");

      harness.deletedThreads.add(run.parentThreadId);
      for (const action of [service.retryStep, service.skipStep]) {
        const refused = yield* Effect.flip(action({ runId: run.id, stepIndex: 0 }));
        assert.include(refused.message, "parent thread no longer exists");
      }
      assert.strictEqual((yield* service.getRun(run.id)).status, "paused");
      assert.strictEqual(commandOfType(harness.commands, "thread.stop").length, 0);
      harness.deletedThreads.delete(run.parentThreadId);

      yield* service.retryStep({ runId: run.id, stepIndex: 0 });
      const retried = yield* Queue.take(harness.launches);
      yield* harness.settle(retried.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.steps[0]?.attempt === 2);
      yield* awaitRun(service, run.id, (current) => current.status === "paused");
      yield* service.skipStep({ runId: run.id, stepIndex: 0 });
      assert.deepStrictEqual(
        commandOfType(harness.commands, "thread.stop").map((stop) => [
          stop.commandId,
          stop.threadId,
        ]),
        [
          [`pipeline-run:${run.id}:retry:plan:1`, first.threadId],
          [`pipeline-run:${run.id}:skip:plan:2`, retried.threadId],
        ],
      );
    }),
  ),
);

it.effect("an interrupted retry still stops the old thread and relaunches", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-14"));
      const first = yield* Queue.take(harness.launches);
      yield* harness.settle(first.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.status === "paused");

      harness.behavior.holdStops = true;
      const retrying = yield* Effect.forkChild(service.retryStep({ runId: run.id, stepIndex: 0 }));
      assert.strictEqual(yield* Queue.take(harness.stopStarted), first.threadId);
      // A client disconnect lands in the middle of the action.
      const interrupting = yield* Effect.forkChild(Fiber.interrupt(retrying));
      yield* Deferred.succeed(harness.stopGate, undefined);
      yield* Fiber.join(interrupting);
      const retried = yield* Queue.take(harness.launches);
      assert.strictEqual(retried.input.commandId, `pipeline-run:${run.id}:plan:2`);
    }),
  ),
);

it.effect("only steps after the current one can change their pause gate", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-15"));
      yield* Queue.take(harness.launches);
      const [current, later] = run.steps;
      const refused = yield* Effect.flip(
        service.setStepPauseBefore({ runId: run.id, stepId: current!.stepId, pauseBefore: true }),
      );
      assert.include(refused.message, "after the current one");
      const updated = yield* service.setStepPauseBefore({
        runId: run.id,
        stepId: later!.stepId,
        pauseBefore: true,
      });
      assert.isTrue(updated.run.steps[1]?.pauseBefore);
    }),
  ),
);

it.effect("start refuses a saved definition that today's rules would reject", () =>
  withService(
    Effect.fn(function* (_harness, service, store) {
      yield* store.updateDefinition(
        definition([step("plan", "{{steps.build.output}}"), step("build", "x")]),
      );
      const refused = yield* Effect.flip(service.start(startInput("cmd-16")));
      assert.include(refused.message, "does not run before");
      assert.include(refused.message, '"Review"');
    }),
  ),
);

it.effect("an empty start needs an optional prompt, and {{input}} becomes the default prompt", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      const refused = yield* Effect.flip(service.start(startInput("cmd-empty-1", "")));
      assert.include(refused.message, "Enter a prompt");

      yield* store.updateDefinition({
        ...definition(twoSteps()),
        promptOptional: true,
        defaultPrompt: "all",
      });
      const { run } = yield* service.start(startInput("cmd-empty-2", ""));
      assert.strictEqual(run.input, "");
      const launched = yield* Queue.take(harness.launches);
      assert.strictEqual(promptBody(launched.input.initialMessage?.text), "$plan-skill\n\nall");
    }),
  ),
);

it.effect("a start replay resumes a run that has no driver and repeats a failed start", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* seedRun(store, "pipeline-run:cmd-17", "parent-replay");
      // The run row exists but the process died before it got a parent or a driver.
      yield* service.start(startInput("cmd-17"));
      const launched = yield* Queue.take(harness.launches);
      assert.strictEqual(launched.input.commandId, "pipeline-run:pipeline-run:cmd-17:plan:1");
      assert.strictEqual(commandOfType(harness.commands, "thread.create").length, 1);

      harness.behavior.failParentCreate = true;
      const failed = yield* Effect.flip(service.start(startInput("cmd-18")));
      assert.strictEqual(failed.message, "parent boom");
      const replayed = yield* Effect.flip(service.start(startInput("cmd-18")));
      assert.strictEqual(replayed.message, "parent boom");
    }),
  ),
);

it.effect(
  "a start from an issue links its parent thread once created; a failed link keeps the run",
  () =>
    withService(
      Effect.fn(function* (harness, service) {
        const issue = {
          projectId: "project-1",
          tracker: "jira",
          host: "acme.atlassian.net",
          scope: "ENG",
          key: "ENG-7",
          url: "https://acme.atlassian.net/browse/ENG-7",
          displayKey: "ENG-7",
          title: "Crash on save",
        };
        const fromIssue = (commandId: string) =>
          decodeStart({
            commandId,
            pipelineId: PIPELINE_ID,
            projectId: "project-1",
            input: "Fix the bug",
            workspaceStrategy: { type: "root" },
            issue,
          });
        const { run } = yield* service.start(fromIssue("cmd-issue"), { createdBy: "agent" });
        assert.deepStrictEqual(harness.issueLinks, [
          {
            input: {
              threadId: run.parentThreadId,
              ref: {
                projectId: "project-1",
                tracker: "jira",
                host: "acme.atlassian.net",
                scope: "ENG",
                key: "ENG-7",
              },
              url: issue.url,
              displayKey: "ENG-7",
              title: "Crash on save",
              source: "agent",
            },
            threadCreated: true,
          },
        ]);

        harness.behavior.failIssueLink = true;
        const unlinked = yield* service.start(fromIssue("cmd-issue-2"));
        assert.strictEqual(unlinked.run.status, "running");
        assert.strictEqual(harness.issueLinks.length, 1);
      }),
    ),
);

it.effect("pipelineRuns live stream lists running and paused runs and drops finished ones", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(definition(twoSteps({ pauseBefore: true })));
      const awaitLive = (predicate: (runs: ReadonlyArray<PipelineRunSummary>) => boolean) =>
        service.subscribeLiveRuns().pipe(
          Stream.filter((result) => predicate(result.runs)),
          Stream.runHead,
          Effect.map((head) => Option.getOrThrow(head).runs),
        );

      const { run } = yield* service.start(startInput("cmd-19"));
      const [started] = yield* awaitLive((runs) => runs.length === 1);
      assert.strictEqual(started?.id, run.id);
      assert.strictEqual(started?.name, "Review");
      assert.strictEqual(started?.parentThreadId, run.parentThreadId);
      assert.deepStrictEqual(
        started?.steps.map((entry) => [entry.stepId, entry.name]),
        [
          ["plan", "Step plan"],
          ["build", "Step build"],
        ],
      );

      const first = yield* Queue.take(harness.launches);
      yield* harness.settle(first.threadId, "completed");
      const [paused] = yield* awaitLive((runs) => runs[0]?.status === "paused");
      assert.strictEqual(paused?.pauseReason, "awaiting_continue");

      yield* service.cancel({ runId: run.id });
      assert.deepStrictEqual(yield* awaitLive((runs) => runs.length === 0), []);

      const second = yield* service.start(startInput("cmd-20"));
      const firstOfSecond = yield* Queue.take(harness.launches);
      yield* harness.settle(firstOfSecond.threadId, "completed");
      yield* awaitRun(service, second.run.id, (current) => current.status === "paused");
      yield* service.continueRun({ runId: second.run.id, stepIndex: 1 });
      const last = yield* Queue.take(harness.launches);
      yield* harness.settle(last.threadId, "completed");
      assert.deepStrictEqual(yield* awaitLive((runs) => runs.length === 0), []);
    }),
  ),
);

it.effect("the deletion watcher resubscribes after its stream fails", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-21"));
      yield* Queue.take(harness.launches);
      assert.strictEqual(yield* Queue.take(harness.subscriptions), 1);
      yield* TestClock.adjust("1 second");
      assert.strictEqual(yield* Queue.take(harness.subscriptions), 2);
      yield* Queue.offer(harness.events, {
        type: "thread.deleted",
        threadId: run.parentThreadId,
      } as unknown as OrchestrationV2DomainEvent);
      yield* awaitRun(service, run.id, (current) => current.status === "cancelled");
    }),
    (_store, harness) =>
      Effect.sync(() => {
        harness.behavior.failFirstSubscription = true;
      }),
  ),
);

it.effect(
  "a restore-retry puts back the first attempt's starting files after saving the failed ones",
  () =>
    withService(
      Effect.fn(function* (harness, service, store) {
        harness.behavior.worktreeRoot = MANAGED_ROOT;
        const { run } = yield* service.start(startInput("cmd-22"));
        const first = yield* Queue.take(harness.launches);
        yield* harness.settle(first.threadId, "failed");
        const failed = yield* awaitRun(service, run.id, (current) => current.status === "paused");
        assert.isTrue(failed.steps[0]?.canRestoreWorkspace);
        const start = yield* store.getStepStartCheckpoint(run.id, 0);
        assert.strictEqual(start?.cwd, `${MANAGED_ROOT}/${first.threadId}`);
        assert.match(start?.ref ?? "", /^refs\/t3\/orchestration-v2\/checkpoints\/.+\/ordinal\/0$/);

        yield* service.retryStep({ runId: run.id, stepIndex: 0, restoreWorkspace: true });
        assert.deepStrictEqual(
          harness.checkpointOps.filter((entry) => entry.op !== "has"),
          [
            { op: "capture", cwd: start!.cwd, ref: beforeRestoreRef(run.id, 0, 1) },
            { op: "restore", cwd: start!.cwd, ref: start!.ref },
          ],
        );
        const retried = yield* Queue.take(harness.launches);
        assert.strictEqual(retried.input.commandId, `pipeline-run:${run.id}:plan:2`);

        // A later attempt's baseline holds the failed attempt's leftovers, so it is never recorded.
        const checked = harness.checkpointOps.length;
        yield* harness.settle(retried.threadId, "failed");
        yield* awaitRun(
          service,
          run.id,
          (current) => current.steps[0]?.attempt === 2 && current.status === "paused",
        );
        assert.strictEqual(harness.checkpointOps.length, checked);
        assert.deepStrictEqual(yield* store.getStepStartCheckpoint(run.id, 0), start);
      }),
    ),
);

it.effect(
  "a restore never touches a workspace outside the managed worktrees; a plain retry restores nothing",
  () =>
    withService(
      Effect.fn(function* (harness, service, store) {
        const { run } = yield* service.start(startInput("cmd-23"));
        const first = yield* Queue.take(harness.launches);
        yield* harness.settle(first.threadId, "failed");
        const failed = yield* awaitRun(service, run.id, (current) => current.status === "paused");
        // The root checkout is not recorded as restorable.
        assert.isFalse(failed.steps[0]?.canRestoreWorkspace);
        const unsaved = yield* Effect.flip(
          service.retryStep({ runId: run.id, stepIndex: 0, restoreWorkspace: true }),
        );
        assert.include(unsaved.message, "were not saved");

        // Even a stored snapshot is refused when its folder is not a managed worktree.
        const ref = decodeCheckpointRef("refs/t3/orchestration-v2/checkpoints/x/ordinal/0");
        yield* store.updateStep(run.id, 0, { startCheckpoint: { cwd: "/projects/app", ref } });
        const refused = yield* Effect.flip(
          service.retryStep({ runId: run.id, stepIndex: 0, restoreWorkspace: true }),
        );
        assert.include(refused.message, "did not run in a T3 Code worktree");
        assert.deepStrictEqual(harness.checkpointOps, []);
        const unchanged = yield* service.getRun(run.id);
        assert.strictEqual(unchanged.status, "paused");
        assert.strictEqual(unchanged.steps[0]?.status, "failed");
        assert.strictEqual(unchanged.steps[0]?.attempt, 1);
        assert.strictEqual(yield* Queue.size(harness.launches), 0);

        yield* service.retryStep({ runId: run.id, stepIndex: 0 });
        const retried = yield* Queue.take(harness.launches);
        assert.strictEqual(retried.input.commandId, `pipeline-run:${run.id}:plan:2`);
        assert.deepStrictEqual(harness.checkpointOps, []);
      }),
    ),
);

it.effect.each(["a recorded repository scope", "the task folder alone"] as const)(
  "a task folder with tracked repositories never offers or performs a start restore (%s)",
  (signal) =>
    withService(
      Effect.fn(function* (harness, service, store) {
        harness.behavior.worktreeRoot = MANAGED_ROOT;
        if (signal === "a recorded repository scope") harness.behavior.repositoryScopes = true;
        else harness.behavior.taskFolderRepositories = true;
        const { run } = yield* service.start(startInput("cmd-multi-repo"));
        const first = yield* Queue.take(harness.launches);
        yield* harness.settle(first.threadId, "failed");
        const failed = yield* awaitRun(service, run.id, (current) => current.status === "paused");
        assert.isFalse(failed.steps[0]?.canRestoreWorkspace);
        assert.isNull(yield* store.getStepStartCheckpoint(run.id, 0));
        const refused = yield* Effect.flip(
          service.retryStep({ runId: run.id, stepIndex: 0, restoreWorkspace: true }),
        );
        assert.include(refused.message, "were not saved");
        assert.deepStrictEqual(
          harness.checkpointOps.filter((entry) => entry.op !== "has"),
          [],
        );

        yield* service.retryStep({ runId: run.id, stepIndex: 0 });
        const retried = yield* Queue.take(harness.launches);
        assert.strictEqual(retried.input.commandId, `pipeline-run:${run.id}:plan:2`);
      }),
    ),
);

it.effect("a failed restore or an agent that is still stopping leaves the run paused", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.worktreeRoot = MANAGED_ROOT;
      const { run } = yield* service.start(startInput("cmd-24"));
      const first = yield* Queue.take(harness.launches);
      yield* harness.settle(first.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.status === "paused");
      const assertUnchanged = Effect.gen(function* () {
        const current = yield* service.getRun(run.id);
        assert.strictEqual(current.status, "paused");
        assert.strictEqual(current.steps[0]?.status, "failed");
        assert.strictEqual(current.steps[0]?.attempt, 1);
        assert.strictEqual(yield* Queue.size(harness.launches), 0);
      });

      harness.behavior.restoreFails = true;
      const failedRestore = yield* Effect.flip(
        service.retryStep({ runId: run.id, stepIndex: 0, restoreWorkspace: true }),
      );
      assert.include(failedRestore.message, "Could not restore the step's starting files");
      // The failed files were saved before the restore was attempted.
      assert.deepStrictEqual(
        harness.checkpointOps.filter((entry) => entry.op !== "has").map((entry) => entry.op),
        ["capture"],
      );
      yield* assertUnchanged;

      harness.behavior.restoreFails = false;
      harness.activeRuns.add(first.threadId);
      const operations = harness.checkpointOps.length;
      const retrying = yield* Effect.forkChild(
        Effect.flip(service.retryStep({ runId: run.id, stepIndex: 0, restoreWorkspace: true })),
      );
      yield* Queue.take(harness.idleChecks);
      yield* TestClock.adjust("20 seconds");
      const stopping = yield* Fiber.join(retrying);
      assert.include(stopping.message, "still stopping");
      assert.strictEqual(harness.checkpointOps.length, operations);
      yield* assertUnchanged;
    }),
  ),
);

it.effect("every step's prompt ends with the handoff instructions for its position", () =>
  withService(
    Effect.fn(function* (harness, service) {
      yield* service.start(startInput("cmd-handoff-prompt"));
      const first = yield* Queue.take(harness.launches);
      const text = first.input.initialMessage?.text ?? "";
      assert.include(text, "\n\nPipeline handoff:\n");
      assert.include(text, 'You are step 1 of 2 ("Step plan")');
      assert.include(text, "`handoff_pipeline_step`");
      assert.include(text, "ask me with your question tool and wait");
    }),
  ),
);

it.effect("the next step gets the handed-off output, not the step's last message", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-handoff-output"));
      const first = yield* Queue.take(harness.launches);
      yield* handoffOnceRecorded(service, first.threadId, "the plan");
      harness.outputs.set(first.threadId, { reply: "Handed off, see the plan." });
      yield* harness.settle(first.threadId, "completed");

      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(promptBody(second.input.initialMessage?.text), "Build from: the plan");
      const current = yield* service.getRun(run.id);
      assert.deepStrictEqual(
        [current.steps[0]?.handedOff, current.steps[0]?.outputPreview],
        [true, "the plan"],
      );
      assert.strictEqual(current.steps[1]?.handedOff, false);
    }),
  ),
);

it.effect("a turn that ends without a handoff pauses; Continue takes the last message", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-no-handoff"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "Part 1 is not pushed yet. Wait?" });
      yield* harness.settle(first.threadId, "completed");

      const paused = yield* awaitRun(service, run.id, (current) => current.status === "paused");
      assert.strictEqual(paused.pauseReason, "awaiting_handoff");
      assert.strictEqual(paused.currentStepIndex, 0);
      assert.deepStrictEqual(
        [paused.steps[0]?.status, paused.steps[0]?.handedOff, paused.steps[0]?.outputPreview],
        ["running", false, "Part 1 is not pushed yet. Wait?"],
      );
      assert.strictEqual(yield* Queue.size(harness.launches), 0);

      // The conversation went on in the thread before the user continued.
      harness.outputs.set(first.threadId, { reply: "Building on main as agreed." });
      yield* harness.settle(first.threadId, "completed");
      yield* service.continueRun({ runId: run.id, stepIndex: 0 });
      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(
        promptBody(second.input.initialMessage?.text),
        "Build from: Building on main as agreed.",
      );
      const advanced = yield* service.getRun(run.id);
      assert.strictEqual(advanced.steps[0]?.status, "completed");
    }),
  ),
);

it.effect("a handoff after the pause resumes the run once the agent's turn ends", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-late-handoff"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "Which base should I use?" });
      yield* harness.settle(first.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
      harness.delegatedWork.set(first.threadId, {
        backgroundTasks: [],
        subagents: [{ status: "running" }],
      });
      const refused = yield* Effect.flip(
        service.handoffStep({ runId: run.id, threadId: first.threadId, output: "plan on main" }),
      );
      assert.include(refused.message, "1 subagent(s) still running");
      assert.strictEqual((yield* service.getRun(run.id)).pauseReason, "awaiting_handoff");
      harness.delegatedWork.delete(first.threadId);

      // The user answered in the thread; the agent finishes and hands off in its next turn.
      const resumed = yield* service.handoffStep({
        runId: run.id,
        threadId: first.threadId,
        output: "plan on main",
      });
      assert.strictEqual(resumed.run.status, "running");
      harness.outputs.set(first.threadId, { reply: "Done." });
      yield* harness.settle(first.threadId, "completed");

      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(promptBody(second.input.initialMessage?.text), "Build from: plan on main");
    }),
  ),
);

it.effect("a handoff from a failed or stopped step's thread resumes the run without Continue", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      for (const [index, ended] of (["failed", "interrupted"] as const).entries()) {
        const { run } = yield* service.start(startInput(`cmd-reopen-${index}`));
        const first = yield* Queue.take(harness.launches);
        harness.outputs.set(first.threadId, { error: "provider unavailable" });
        yield* harness.settle(first.threadId, ended);
        yield* awaitRun(service, run.id, (current) => current.status === "paused");

        // The user fixed the cause in the thread; the agent finishes and hands off.
        const resumed = yield* service.handoffStep({
          runId: run.id,
          threadId: first.threadId,
          output: "plan after fix",
        });
        assert.strictEqual(resumed.run.status, "running");
        assert.strictEqual(resumed.run.steps[0]?.status, "running");
        assert.strictEqual(resumed.run.steps[0]?.error, null);
        harness.outputs.set(first.threadId, { reply: "Done." });
        yield* harness.settle(first.threadId, "completed");

        const second = yield* Queue.take(harness.launches);
        assert.strictEqual(
          promptBody(second.input.initialMessage?.text),
          "Build from: plan after fix",
        );
        yield* service.cancel({ runId: run.id });
      }
    }),
  ),
);

it.effect("a step's pull request watch ends when the step stops being the active one", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-watch-handoff"));
      const first = yield* Queue.take(harness.launches);
      // The agent watches its PR and ends its turn: the run waits as awaiting_handoff.
      harness.watchedThreads.add(first.threadId);
      harness.outputs.set(first.threadId, { reply: "Waiting on checks." });
      yield* harness.settle(first.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
      assert.isTrue(harness.watchedThreads.has(first.threadId));

      // The watch woke the agent; it hands off and the run moves on without the watch.
      yield* service.handoffStep({ runId: run.id, threadId: first.threadId, output: "merged" });
      harness.outputs.set(first.threadId, { reply: "Done." });
      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(promptBody(second.input.initialMessage?.text), "Build from: merged");
      assert.isFalse(harness.watchedThreads.has(first.threadId));

      assert.deepInclude(commandOfType(harness.commands, "thread.pull-request.watch"), {
        type: "thread.pull-request.watch",
        commandId: commandOfType(harness.commands, "thread.pull-request.watch")[0]!.commandId,
        threadId: first.threadId,
        host: "github.com",
        repository: "t3tools/t3code",
        number: 7,
        watching: false,
      });

      // Skipping a waiting step stops its thread, which ends the watch.
      harness.watchedThreads.add(second.threadId);
      yield* harness.settle(second.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
      yield* service.skipStep({ runId: run.id, stepIndex: 1 });
      assert.isFalse(harness.watchedThreads.has(second.threadId));
    }),
  ),
);

it.effect("a rerun or a revision of an earlier step ends a waiting step's watch", () =>
  Effect.forEach(["rerun", "revise"] as const, (action) =>
    withService(
      Effect.fn(function* (harness, service) {
        harness.behavior.autoHandoff = false;
        const { run } = yield* service.start(startInput(`cmd-watch-${action}`));
        const first = yield* Queue.take(harness.launches);
        yield* service.handoffStep({ runId: run.id, threadId: first.threadId, output: "plan" });
        yield* harness.settle(first.threadId, "completed");
        const second = yield* Queue.take(harness.launches);
        harness.watchedThreads.add(second.threadId);
        yield* harness.settle(second.threadId, "completed");
        yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
        if (action === "rerun") {
          yield* service.rerunFromStep({ runId: run.id, stepIndex: 0 });
        } else {
          yield* service.reviseStep({ runId: run.id, stepIndex: 0, feedback: "x", author: "user" });
        }
        assert.isFalse(harness.watchedThreads.has(second.threadId), action);
      }),
    ),
  ),
);

it.effect("cancelling a run ends its current step's pull request watch, failed or running", () =>
  Effect.forEach(["running", "failed"] as const, (state) =>
    withService(
      Effect.fn(function* (harness, service) {
        const { run } = yield* service.start(startInput(`cmd-watch-cancel-${state}`));
        const first = yield* Queue.take(harness.launches);
        harness.watchedThreads.add(first.threadId);
        if (state === "failed") {
          yield* harness.settle(first.threadId, "failed");
          yield* awaitRun(service, run.id, (current) => current.pauseReason === "step_failed");
        }
        yield* service.cancel({ runId: run.id });
        assert.isFalse(harness.watchedThreads.has(first.threadId), state);
      }),
    ),
  ),
);

it.effect(
  "Continue after a watch woke the step passes on its latest answer and ends the watch",
  () =>
    Effect.forEach(
      [
        ["message:pr-watch:wake", "Checks are green."],
        // Another monitor's wake, such as a dev server's watchdog, is not the step's answer.
        ["message:monitor:dev-server", "Waiting on checks."],
      ] as const,
      ([wakeMessageId, expected]) =>
        withService(
          Effect.fn(function* (harness, service) {
            harness.behavior.autoHandoff = false;
            const { run } = yield* service.start(startInput(`cmd-watch-continue:${wakeMessageId}`));
            const first = yield* Queue.take(harness.launches);
            harness.watchedThreads.add(first.threadId);
            harness.outputs.set(first.threadId, { reply: "Waiting on checks." });
            yield* harness.settle(first.threadId, "completed");
            yield* awaitRun(
              service,
              run.id,
              (current) => current.pauseReason === "awaiting_handoff",
            );
            harness.outputs.set("wake-run", { reply: "Checks are green." });
            yield* harness.settleAfterWake(first.threadId, "wake-run", wakeMessageId);
            yield* service.continueRun({ runId: run.id, stepIndex: 0 });
            const second = yield* Queue.take(harness.launches);
            assert.strictEqual(
              promptBody(second.input.initialMessage?.text),
              `Build from: ${expected}`,
            );
            assert.isFalse(harness.watchedThreads.has(first.threadId));
          }),
        ),
    ),
);

it.effect("a handoff is refused while the step's thread has background work", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-handoff-background"));
      const first = yield* Queue.take(harness.launches);
      const before = yield* awaitRun(
        service,
        run.id,
        (current) => current.steps[0]?.childThreadId === first.threadId,
      );
      // An accepted handoff would stamp a later updatedAt.
      yield* TestClock.adjust("1 second");

      const refuse = Effect.fn(function* (work: Parameters<typeof harness.delegatedWork.set>[1]) {
        harness.delegatedWork.set(first.threadId, work);
        const refused = yield* Effect.flip(
          service.handoffStep({ runId: run.id, threadId: first.threadId, output: "the plan" }),
        );
        assert.include(refused.message, "Stop or finish your background work");
        const current = yield* service.getRun(run.id);
        assert.deepStrictEqual(
          [current.status, current.steps[0]?.handedOff, current.updatedAt],
          ["running", false, before.updatedAt],
        );
        return refused;
      });

      const task = yield* refuse({
        backgroundTasks: [{ taskId: "bg-1", description: "pnpm run test" }],
        subagents: [],
      });
      assert.include(task.message, "1 background task(s) still running (pnpm run test [bg-1])");
      const subagent = yield* refuse({
        backgroundTasks: [],
        subagents: [{ status: "running", title: "Explore the API" }],
      });
      assert.include(subagent.message, "1 subagent(s) still running (Explore the API)");

      // A finished subagent whose result delivery is still settling does not block.
      harness.delegatedWork.set(first.threadId, {
        backgroundTasks: [],
        subagents: [
          { status: "completed", completionDelivery: { state: "pending", observedByRunId: null } },
        ],
      });
      yield* service.handoffStep({ runId: run.id, threadId: first.threadId, output: "the plan" });
      yield* harness.settle(first.threadId, "completed");

      const second = yield* Queue.take(harness.launches);
      assert.strictEqual(promptBody(second.input.initialMessage?.text), "Build from: the plan");
    }),
  ),
);

it.effect("only the current attempt's thread can hand off, and only while it may", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-handoff-guard"));
      const first = yield* Queue.take(harness.launches);
      const stranger = yield* Effect.flip(
        service.handoffStep({
          runId: run.id,
          threadId: decodeThreadId("thread-elsewhere"),
          output: "x",
        }),
      );
      assert.include(stranger.message, "not the latest attempt");

      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      // Step 1 finished and the run moved on without a pause: its agent can no longer hand off.
      yield* awaitRun(service, run.id, (current) => current.steps[1]?.childThreadId !== null);
      const late = yield* Effect.flip(
        service.handoffStep({ runId: run.id, threadId: first.threadId, output: "late" }),
      );
      assert.include(late.message, "cannot hand off now");
      yield* harness.settle(second.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.status === "completed");
    }),
  ),
);

it.effect(
  "a step's escalation reaches the coordinator as the step, and fails when it is gone",
  () =>
    withService(
      Effect.fn(function* (harness, service) {
        const { run } = yield* service.start(startInput("cmd-escalate"));
        const first = yield* Queue.take(harness.launches);
        const input = {
          runId: run.id,
          threadId: first.threadId,
          stepLink: "<t3-thread://step>",
          request: "Fix the button",
          reason: "this step does not change code",
        };

        const stranger = yield* Effect.flip(
          service.escalateToCoordinator({ ...input, threadId: decodeThreadId("thread-elsewhere") }),
        );
        assert.include(stranger.message, "not the latest attempt");
        assert.strictEqual(yield* Queue.size(harness.sentMessages), 0);

        const result = yield* service.escalateToCoordinator(input);
        assert.strictEqual(result.coordinatorThreadId, run.parentThreadId);
        const sent = yield* Queue.take(harness.sentMessages);
        assert.strictEqual(sent.input.threadId, run.parentThreadId);
        assert.strictEqual(sent.input.mode, "queue");
        assert.strictEqual(sent.input.createdBy, "agent");
        assert.strictEqual(sent.input.senderThreadId, first.threadId);
        assert.isTrue(
          sent.input.text.startsWith(
            `From step ${run.definition.steps[0]?.name} (<t3-thread://step>): `,
          ),
        );
        assert.include(sent.input.text, "> Fix the button");
        assert.include(sent.input.text, "this step does not change code");

        harness.archivedThreads.add(run.parentThreadId);
        const archived = yield* Effect.flip(service.escalateToCoordinator(input));
        assert.include(archived.message, "is archived");
        harness.archivedThreads.delete(run.parentThreadId);
        harness.deletedThreads.add(run.parentThreadId);
        const deleted = yield* Effect.flip(service.escalateToCoordinator(input));
        assert.include(deleted.message, "no longer exists");
        harness.deletedThreads.delete(run.parentThreadId);

        const long = yield* Effect.flip(
          service.escalateToCoordinator({ ...input, request: "x".repeat(300_000) }),
        );
        assert.include(long.message, "Summarize it more briefly");
        assert.strictEqual(yield* Queue.size(harness.sentMessages), 0);

        // A finished run still takes requests, and escalating never moves the run itself.
        assert.strictEqual(yield* Queue.take(harness.waitsStarted), first.threadId);
        yield* service.cancel({ runId: run.id });
        yield* service.escalateToCoordinator(input);
        assert.strictEqual(
          (yield* Queue.take(harness.sentMessages)).input.threadId,
          run.parentThreadId,
        );
        const after = yield* service.getRun(run.id);
        assert.strictEqual(after.status, "cancelled");
        assert.strictEqual(yield* Queue.size(harness.launches), 0);
      }),
    ),
);

it.effect("rerun from an earlier step keeps its predecessors and runs the rest again", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-rerun"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "approved plan" });
      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      harness.outputs.set(second.threadId, { reply: "nothing to build yet" });
      yield* harness.settle(second.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.status === "completed");

      const notYet = yield* Effect.flip(service.rerunFromStep({ runId: run.id, stepIndex: 2 }));
      assert.include(notYet.message, "has not run yet");

      const { run: rerun } = yield* service.rerunFromStep({ runId: run.id, stepIndex: 1 });
      assert.strictEqual(rerun.status, "running");
      assert.strictEqual(rerun.currentStepIndex, 1);
      assert.isNull(rerun.completedAt);
      assert.deepStrictEqual(
        rerun.steps.map((current) => [current.status, current.outputPreview]),
        [
          ["completed", "approved plan"],
          ["pending", null],
        ],
      );

      const again = yield* Queue.take(harness.launches);
      assert.strictEqual(again.input.commandId, `pipeline-run:${run.id}:build:2`);
      assert.strictEqual(promptBody(again.input.initialMessage?.text), "Build from: approved plan");
      // A completed run's last thread is idle, so nothing is stopped.
      assert.strictEqual(commandOfType(harness.commands, "thread.stop").length, 0);
    }),
  ),
);

it.effect("rerun is refused while the run is still running", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-rerun-running"));
      yield* Queue.take(harness.launches);
      const refused = yield* Effect.flip(service.rerunFromStep({ runId: run.id, stepIndex: 0 }));
      assert.include(refused.message, "Only a paused, cancelled or completed run");
    }),
  ),
);

/** A completed two-step run whose threads can be revised. */
const completedRun = Effect.fn("completedRun")(function* (
  harness: Effect.Success<typeof makeHarness>,
  service: PipelineService.PipelineService["Service"],
  commandId: string,
  start: PipelineRunStartInput = startInput(commandId),
) {
  const { run } = yield* service.start(start);
  const first = yield* Queue.take(harness.launches);
  harness.outputs.set(first.threadId, { reply: "approved plan" });
  yield* harness.settle(first.threadId, "completed");
  const second = yield* Queue.take(harness.launches);
  harness.outputs.set(second.threadId, { reply: "built it" });
  yield* harness.settle(second.threadId, "completed");
  yield* awaitRun(service, run.id, (current) => current.status === "completed");
  return { run, first, second };
});

it.effect(
  "revise sends feedback into the step's own thread, then pings later steps in theirs",
  () =>
    withService(
      Effect.fn(function* (harness, service) {
        const image = yield* pendingImage(3);
        const { run, first, second } = yield* completedRun(
          harness,
          service,
          "cmd-revise",
          startWithContent("cmd-revise", { input: "Fix the bug", attachments: [image] }),
        );
        harness.behavior.autoHandoff = false;

        const { run: revised } = yield* service.reviseStep({
          runId: run.id,
          stepIndex: 0,
          feedback: "Cover dark mode too",
          quote: "Only light mode is planned",
          author: "user",
        });
        assert.strictEqual(revised.status, "running");
        assert.strictEqual(revised.currentStepIndex, 0);
        assert.isNull(revised.completedAt);
        assert.deepStrictEqual(
          revised.steps.map((current) => [current.status, current.attempt, current.childThreadId]),
          [
            ["running", 2, first.threadId],
            ["pending", 1, second.threadId],
          ],
        );
        assert.strictEqual(revised.revisions.length, 1);
        assert.strictEqual(revised.revisions[0]?.author, "user");
        assert.strictEqual(revised.revisions[0]?.quote, "Only light mode is planned");

        const feedback = yield* Queue.take(harness.sentMessages);
        assert.strictEqual(feedback.input.threadId, first.threadId);
        assert.strictEqual(feedback.input.messageId, `pipeline-run-message:${run.id}:plan:2`);
        assert.strictEqual(
          feedback.input.commandId,
          `pipeline-run:${run.id}:revise-message:plan:2`,
        );
        assert.include(feedback.input.text, "Cover dark mode too");
        assert.include(feedback.input.text, "> Only light mode is planned");
        assert.include(feedback.input.text, "Pipeline handoff:");
        assert.strictEqual(feedback.input.createdBy, "user");
        // The revised step reads {{input}}, so its starting files come with the feedback.
        assert.deepStrictEqual(
          feedback.input.attachments?.map((attachment) => attachment.id),
          run.attachments.map((attachment) => attachment.id),
        );
        // Nobody is launched fresh: both steps keep their threads.
        assert.strictEqual(yield* Queue.size(harness.launches), 0);

        // Only the revision's turn settles the step, not the thread's earlier finished run.
        harness.outputs.set(feedback.runId, { reply: "plan with dark mode" });
        yield* harness.settle(first.threadId, "completed", feedback.runId);
        const answered = yield* awaitRun(
          service,
          run.id,
          (current) => current.pauseReason === "awaiting_handoff",
        );
        assert.strictEqual(answered.steps[0]?.outputPreview, "plan with dark mode");
        yield* service.handoffStep({
          runId: run.id,
          threadId: first.threadId,
          output: "plan with dark mode",
        });

        const ping = yield* Queue.take(harness.sentMessages);
        assert.strictEqual(ping.input.threadId, second.threadId);
        assert.include(ping.input.text, "Something upstream changed");
        assert.include(ping.input.text, "plan with dark mode");
        assert.include(ping.input.text, "Cover dark mode too");
        assert.strictEqual(ping.input.messageId, `pipeline-run-message:${run.id}:build:2`);
        assert.strictEqual(ping.input.createdBy, "user");
        assert.deepStrictEqual(ping.input.attachments, []);

        harness.behavior.autoHandoff = true;
        harness.outputs.set(ping.runId, { reply: "built it again" });
        yield* harness.settle(second.threadId, "completed", ping.runId);
        const done = yield* awaitRun(service, run.id, (current) => current.status === "completed");
        assert.deepStrictEqual(
          done.steps.map((current) => [current.status, current.attempt, current.outputPreview]),
          [
            ["completed", 2, "plan with dark mode"],
            ["completed", 2, "built it again"],
          ],
        );
        assert.strictEqual(yield* Queue.size(harness.launches), 0);
      }),
    ),
);

it.effect("revise stops a running later step first and rejects what cannot be revised", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run } = yield* service.start(startInput("cmd-revise-guards"));
      const first = yield* Queue.take(harness.launches);

      const running = yield* Effect.flip(
        service.reviseStep({ runId: run.id, stepIndex: 0, feedback: "x", author: "user" }),
      );
      assert.include(running.message, "Send it in the step's thread instead");
      const notRun = yield* Effect.flip(
        service.reviseStep({ runId: run.id, stepIndex: 1, feedback: "x", author: "user" }),
      );
      assert.include(notRun.message, "has not run yet");
      const outOfRange = yield* Effect.flip(
        service.reviseStep({ runId: run.id, stepIndex: 7, feedback: "x", author: "user" }),
      );
      assert.include(outOfRange.message, "not part of the run");

      harness.behavior.holdLaunches = true;
      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      // Step 2 runs but has no thread yet: nothing could be stopped, so nothing is revised.
      const starting = yield* Effect.flip(
        service.reviseStep({ runId: run.id, stepIndex: 0, feedback: "x", author: "user" }),
      );
      assert.include(starting.message, "The running step is still starting");
      harness.behavior.holdLaunches = false;
      yield* Deferred.succeed(harness.launchGate, undefined);
      yield* awaitRun(service, run.id, (current) => current.steps[1]?.childThreadId !== null);
      // Too long for the step's thread: refused before the running step is stopped.
      const tooLong = yield* Effect.flip(
        service.reviseStep({
          runId: run.id,
          stepIndex: 0,
          feedback: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
          author: "user",
        }),
      );
      assert.include(tooLong.message, "Shorten the feedback");
      assert.strictEqual(commandOfType(harness.commands, "thread.stop").length, 0);
      assert.strictEqual(yield* Queue.size(harness.sentMessages), 0);
      assert.deepStrictEqual((yield* service.getRun(run.id)).revisions, []);

      yield* service.reviseStep({
        runId: run.id,
        stepIndex: 0,
        feedback: "Redo it",
        author: "user",
      });

      const [stop] = commandOfType(harness.commands, "thread.stop");
      assert.strictEqual(stop?.threadId, second.threadId);
      assert.strictEqual(stop?.commandId, `pipeline-run:${run.id}:revise:build:1`);
      const feedback = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(feedback.input.threadId, first.threadId);
    }),
  ),
);

it.effect(
  "revise launches a later step fresh, with the feedback history, when its thread is gone",
  () =>
    withService(
      Effect.fn(function* (harness, service) {
        const { run, first, second } = yield* completedRun(harness, service, "cmd-revise-fresh");
        harness.deletedThreads.add(second.threadId);

        yield* service.reviseStep({
          runId: run.id,
          stepIndex: 0,
          feedback: "Use the new API",
          author: "coordinator",
        });
        const feedback = yield* Queue.take(harness.sentMessages);
        // The coordinator's feedback is not the user's message.
        assert.strictEqual(feedback.input.createdBy, "agent");
        assert.strictEqual(feedback.input.creationSource, "mcp");
        harness.outputs.set(first.threadId, { reply: "plan v2" });
        yield* harness.settle(first.threadId, "completed", feedback.runId);

        const again = yield* Queue.take(harness.launches);
        assert.strictEqual(again.input.commandId, `pipeline-run:${run.id}:build:2`);
        assert.include(again.input.initialMessage?.text, "Build from: plan v2");
        assert.include(again.input.initialMessage?.text, "Revision feedback:");
        assert.include(again.input.initialMessage?.text, "Use the new API");
        assert.strictEqual(yield* Queue.size(harness.sentMessages), 0);

        // An archived first step relaunches in its old workspace, not a new one.
        yield* harness.settle(again.threadId, "completed");
        yield* awaitRun(service, run.id, (current) => current.status === "completed");
        harness.archivedThreads.add(first.threadId);
        yield* service.reviseStep({
          runId: run.id,
          stepIndex: 0,
          feedback: "Plan it once more",
          author: "user",
        });
        const relaunched = yield* Queue.take(harness.launches);
        assert.strictEqual(relaunched.input.commandId, `pipeline-run:${run.id}:plan:3`);
        assert.include(relaunched.input.initialMessage?.text, "Plan it once more");
        assert.deepStrictEqual(relaunched.input.workspaceStrategy, {
          type: "existing_worktree",
          worktreePath: `/wt/${first.threadId}`,
          branch: "feature",
        });
      }),
    ),
);

it.effect("revise steers the current step while it waits for a handoff, stopping nothing", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-revise-handoff"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "Which base should I use?" });
      yield* harness.settle(first.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");

      const { run: revised } = yield* service.reviseStep({
        runId: run.id,
        stepIndex: 0,
        feedback: "Use main",
        author: "user",
      });
      assert.strictEqual(revised.status, "running");
      assert.deepStrictEqual(
        [revised.steps[0]?.status, revised.steps[0]?.attempt, revised.steps[1]?.status],
        ["running", 2, "pending"],
      );
      const feedback = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(feedback.input.threadId, first.threadId);
      assert.include(feedback.input.text, "Use main");
      assert.strictEqual(commandOfType(harness.commands, "thread.stop").length, 0);
      assert.strictEqual(yield* Queue.size(harness.launches), 0);
    }),
  ),
);

it.effect("a revision that raced another one changes nothing and asks to try again", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run, second } = yield* completedRun(harness, service, "cmd-revise-race");
      harness.behavior.holdStops = true;
      const earlier = yield* Effect.forkChild(
        service.reviseStep({ runId: run.id, stepIndex: 0, feedback: "Plan again", author: "user" }),
      );
      // The first revision is stopping step 2 when the second one revises step 2 itself.
      assert.strictEqual(yield* Queue.take(harness.stopStarted), second.threadId);
      yield* service.reviseStep({
        runId: run.id,
        stepIndex: 1,
        feedback: "Build again",
        author: "user",
      });
      yield* Deferred.succeed(harness.stopGate, undefined);

      const raced = yield* Effect.flip(Fiber.join(earlier));
      assert.include(raced.message, "The run moved on. Try again.");
      const after = yield* service.getRun(run.id);
      assert.deepStrictEqual(
        after.revisions.map((revision) => revision.feedback),
        ["Build again"],
      );
      assert.deepStrictEqual(
        [after.currentStepIndex, after.steps[0]?.attempt, after.steps[1]?.attempt],
        [1, 1, 2],
      );
      const sent = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(sent.input.threadId, second.threadId);
      assert.strictEqual(yield* Queue.size(harness.sentMessages), 0);
    }),
  ),
);

it.effect("a cancel while the revision message is sent still stops its new turn", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run, first, second } = yield* completedRun(harness, service, "cmd-revise-cancel");
      harness.behavior.holdSends = true;
      yield* service.reviseStep({ runId: run.id, stepIndex: 0, feedback: "Redo", author: "user" });
      assert.strictEqual(yield* Queue.take(harness.stopStarted), second.threadId);
      const feedback = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(feedback.input.threadId, first.threadId);

      yield* service.cancel({ runId: run.id });
      assert.strictEqual(yield* Queue.take(harness.stopStarted), first.threadId);
      yield* Deferred.succeed(harness.sendGate, undefined);
      assert.strictEqual(yield* Queue.take(harness.stopStarted), first.threadId);

      // The cancel's stop went out before the turn began, so the second one needs its own id.
      assert.deepStrictEqual(
        commandOfType(harness.commands, "thread.stop")
          .filter((stop) => stop.threadId === first.threadId)
          .map((stop) => stop.commandId),
        [`pipeline-run:${run.id}:cancel:plan:2`, `pipeline-run:${run.id}:superseded:plan:2`],
      );
    }),
  ),
);

it.effect("retry after a failed revision relaunches the step with the feedback", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run, first } = yield* completedRun(harness, service, "cmd-revise-retry");
      yield* service.reviseStep({
        runId: run.id,
        stepIndex: 0,
        feedback: "Cover dark mode too",
        author: "user",
      });
      const feedback = yield* Queue.take(harness.sentMessages);
      harness.outputs.set(feedback.runId, { error: "provider down" });
      yield* harness.settle(first.threadId, "failed", feedback.runId);
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "step_failed");

      yield* service.retryStep({ runId: run.id, stepIndex: 0 });
      const retried = yield* Queue.take(harness.launches);
      assert.strictEqual(retried.input.commandId, `pipeline-run:${run.id}:plan:3`);
      assert.include(retried.input.initialMessage?.text, "Revision feedback:");
      assert.include(retried.input.initialMessage?.text, "Cover dark mode too");
      // The first step's earlier thread still provides the workspace.
      assert.deepStrictEqual(retried.input.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: `/wt/${first.threadId}`,
        branch: "feature",
      });
      assert.strictEqual(yield* Queue.size(harness.sentMessages), 0);
    }),
  ),
);

it.effect("after chained revisions a later step gets every revised output it reads", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(
        definition([
          step("plan", "{{input}}"),
          step("build", "Build from: {{previous.output}}"),
          step("ship", "Ship the plan: {{steps.plan.output}}"),
        ]),
      );
      const { run } = yield* service.start(startInput("cmd-revise-chain"));
      const threads: Array<ThreadId> = [];
      for (const reply of ["plan v1", "build v1", "ship v1"]) {
        const launched = yield* Queue.take(harness.launches);
        threads.push(launched.threadId);
        harness.outputs.set(launched.threadId, { reply });
        yield* harness.settle(launched.threadId, "completed");
      }
      yield* awaitRun(service, run.id, (current) => current.status === "completed");
      const [plan, build, ship] = threads;
      if (plan === undefined || build === undefined || ship === undefined) return;
      harness.behavior.autoHandoff = false;

      // Revise the plan; the build catches up but is revised again before the ship step runs.
      const answer = Effect.fn(function* (threadId: ThreadId, output: string) {
        const sent = yield* Queue.take(harness.sentMessages);
        assert.strictEqual(sent.input.threadId, threadId);
        yield* harness.settle(threadId, "completed", sent.runId);
        yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
        yield* service.handoffStep({ runId: run.id, threadId, output });
      });
      yield* service.reviseStep({
        runId: run.id,
        stepIndex: 0,
        feedback: "Add tests",
        author: "user",
      });
      yield* answer(plan, "plan v2");
      const buildPing = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(buildPing.input.threadId, build);
      yield* harness.settle(build, "completed", buildPing.runId);
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
      yield* service.reviseStep({
        runId: run.id,
        stepIndex: 1,
        feedback: "Faster",
        author: "user",
      });
      yield* answer(build, "build v2");

      const shipPing = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(shipPing.input.threadId, ship);
      assert.include(shipPing.input.text, "plan v2");
    }),
  ),
);

/** Takes waits until the step's own turn is awaited, so its launch and any compaction are over. */
const awaitStepRunning = Effect.fn("awaitStepRunning")(function* (
  harness: Effect.Success<typeof makeHarness>,
  threadId: ThreadId,
) {
  while ((yield* Queue.take(harness.waitsStarted)) !== threadId) {
    // Earlier waits belong to the feeding step.
  }
});

const compactDispatches = (harness: Effect.Success<typeof makeHarness>) =>
  commandOfType(harness.commands, "message.dispatch");

it.effect("a step compacts once the next step has launched, never before", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(definition(twoSteps({ pauseBefore: true })));
      const { run } = yield* service.start(startInput("cmd-compact-1"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "first reply" });
      yield* harness.settle(first.threadId, "completed");

      // Paused before the next step: the user may still refine this one, and the launch waits on it.
      const paused = yield* awaitRun(service, run.id, (current) => current.status === "paused");
      assert.strictEqual(paused.pauseReason, "awaiting_continue");
      assert.strictEqual(compactDispatches(harness).length, 0);

      yield* service.continueRun({ runId: run.id, stepIndex: 1 });
      const second = yield* Queue.take(harness.launches);
      const compact = yield* Queue.take(harness.compactions);
      assert.deepStrictEqual(harness.trace, [
        `launch:${first.threadId}`,
        `launch:${second.threadId}`,
        `compact:${first.threadId}`,
      ]);
      assert.strictEqual(compact.threadId, first.threadId);
      assert.strictEqual(compact.text, "/compact");
      assert.strictEqual(compact.createdBy, "agent");
      assert.strictEqual(compact.creationSource, "server");
      assert.strictEqual(compact.idleCompaction, "beforeCacheExpires");
      assert.deepStrictEqual(compact.dispatchMode, { type: "start_immediately" });
      const key = `${run.id}:plan:1:build:1`;
      assert.strictEqual(compact.commandId, `server:pipeline-compact:${key}`);
      assert.strictEqual(compact.messageId, `pipeline-compact:${key}`);
    }),
  ),
);

it.effect("a retried step builds on the feeding step's answer, not on its compaction", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-compact-retry"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "first reply" });
      yield* harness.settle(first.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
      yield* service.continueRun({ runId: run.id, stepIndex: 0 });
      const second = yield* Queue.take(harness.launches);
      assert.strictEqual((yield* Queue.take(harness.compactions)).threadId, first.threadId);

      // The compaction is now the feeding thread's latest run, and it answers with no real output.
      harness.compactionState.set(first.threadId, { latestText: "/compact" });
      harness.outputs.set(first.threadId, { reply: "compaction summary" });
      harness.outputs.set(second.threadId, { error: "boom" });
      yield* harness.settle(second.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "step_failed");
      yield* service.retryStep({ runId: run.id, stepIndex: 1 });
      const retried = yield* Queue.take(harness.launches);
      assert.strictEqual(promptBody(retried.input.initialMessage?.text), "Build from: first reply");
    }),
  ),
);

it.effect("a run that is paused awaiting a handoff compacts nothing", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.autoHandoff = false;
      const { run } = yield* service.start(startInput("cmd-compact-handoff"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "no handoff" });
      yield* harness.settle(first.threadId, "completed");
      const paused = yield* awaitRun(service, run.id, (current) => current.status === "paused");
      assert.strictEqual(paused.pauseReason, "awaiting_handoff");
      assert.strictEqual(compactDispatches(harness).length, 0);
    }),
  ),
);

it.effect("the last step compacts when the run completes, if it is switched on", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(definition(twoSteps({ compactAfterHandoff: true })));
      const { run, first, second } = yield* completedRun(harness, service, "cmd-compact-2");
      const stepCompaction = yield* Queue.take(harness.compactions);
      assert.strictEqual(stepCompaction.threadId, first.threadId);
      const lastCompaction = yield* Queue.take(harness.compactions);
      assert.strictEqual(lastCompaction.threadId, second.threadId);
      assert.strictEqual(
        lastCompaction.commandId,
        `server:pipeline-compact:${run.id}:build:1:completed`,
      );
    }),
  ),
);

const leavesFirstStepAlone = (
  title: string,
  commandId: string,
  configure: (harness: Effect.Success<typeof makeHarness>, firstThreadId: ThreadId) => void,
  firstExtra: Record<string, unknown> = {},
) =>
  it.effect(title, () =>
    withService(
      Effect.fn(function* (harness, service, store) {
        yield* store.updateDefinition(
          definition([
            step("plan", "{{input}}", firstExtra),
            step("build", "Build from: {{previous.output}}"),
          ]),
        );
        yield* service.start(startInput(commandId));
        const first = yield* Queue.take(harness.launches);
        configure(harness, first.threadId);
        harness.outputs.set(first.threadId, { reply: "first reply" });
        yield* harness.settle(first.threadId, "completed");
        const second = yield* Queue.take(harness.launches);
        yield* awaitStepRunning(harness, second.threadId);
        assert.strictEqual(compactDispatches(harness).length, 0);
      }),
    ),
  );

leavesFirstStepAlone("a step switched off is not compacted", "cmd-compact-off", () => {}, {
  compactAfterHandoff: false,
});
leavesFirstStepAlone(
  "a provider that cannot compact never gets /compact",
  "cmd-compact-no",
  (h) => {
    h.behavior.providerCompacts = false;
  },
);

it.effect("a skipped step never feeds a compaction; the step before it does", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(
        definition([...twoSteps(), step("ship", "Ship: {{previous.output}}")]),
      );
      const { run } = yield* service.start(startInput("cmd-compact-skip"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "approved plan" });
      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      assert.strictEqual((yield* Queue.take(harness.compactions)).threadId, first.threadId);
      harness.outputs.set(second.threadId, { error: "boom" });
      yield* harness.settle(second.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "step_failed");
      yield* service.skipStep({ runId: run.id, stepIndex: 1 });
      yield* Queue.take(harness.launches);
      const again = yield* Queue.take(harness.compactions);
      assert.strictEqual(again.threadId, first.threadId);
      assert.strictEqual(again.commandId, `server:pipeline-compact:${run.id}:plan:1:ship:1`);
    }),
  ),
);

it.effect("a last step switched on is not compacted when the run is cancelled", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(definition(twoSteps({ compactAfterHandoff: true })));
      const { run } = yield* service.start(startInput("cmd-compact-cancel"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "approved plan" });
      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      harness.outputs.set(second.threadId, { error: "boom" });
      yield* harness.settle(second.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "step_failed");
      yield* service.cancel({ runId: run.id });
      yield* awaitRun(service, run.id, (current) => current.status === "cancelled");
      assert.deepStrictEqual(
        compactDispatches(harness).map((command) => command.threadId),
        [first.threadId],
      );
    }),
  ),
);

it.effect("a failed compaction never changes the run", () =>
  withService(
    Effect.fn(function* (harness, service) {
      harness.behavior.failCompactDispatch = true;
      const { run, first, second } = yield* completedRun(harness, service, "cmd-compact-fail");
      const done = yield* awaitRun(service, run.id, (current) => current.status === "completed");
      assert.include(harness.trace, `compact-failed:${first.threadId}`);
      assert.strictEqual(compactDispatches(harness).length, 0);
      assert.strictEqual(done.steps[1]?.childThreadId, second.threadId);
    }),
  ),
);

it.effect("a revised step compacts again once the downstream step caught up", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const { run, first, second } = yield* completedRun(harness, service, "cmd-compact-revise");
      assert.strictEqual((yield* Queue.take(harness.compactions)).threadId, first.threadId);
      harness.behavior.autoHandoff = false;

      yield* service.reviseStep({
        runId: run.id,
        stepIndex: 0,
        feedback: "Cover dark mode too",
        author: "user",
      });
      const feedback = yield* Queue.take(harness.sentMessages);
      // The revision's own message is not a successor starting.
      assert.strictEqual(compactDispatches(harness).length, 1);
      harness.outputs.set(feedback.runId, { reply: "plan with dark mode" });
      yield* harness.settle(first.threadId, "completed", feedback.runId);
      yield* awaitRun(service, run.id, (current) => current.pauseReason === "awaiting_handoff");
      yield* service.handoffStep({
        runId: run.id,
        threadId: first.threadId,
        output: "plan with dark mode",
      });
      const ping = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(ping.input.threadId, second.threadId);

      const again = yield* Queue.take(harness.compactions);
      assert.strictEqual(again.threadId, first.threadId);
      assert.strictEqual(again.commandId, `server:pipeline-compact:${run.id}:plan:2:build:2`);
    }),
  ),
);

it.effect("a later step catching up on a revision compacts the step that fed it", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      yield* store.updateDefinition(
        definition([...twoSteps(), step("ship", "Ship: {{previous.output}}")]),
      );
      const { run } = yield* service.start(startInput("cmd-compact-revise-chain"));
      const first = yield* Queue.take(harness.launches);
      harness.outputs.set(first.threadId, { reply: "approved plan" });
      yield* harness.settle(first.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      harness.outputs.set(second.threadId, { reply: "built it" });
      yield* harness.settle(second.threadId, "completed");
      const third = yield* Queue.take(harness.launches);
      harness.outputs.set(third.threadId, { reply: "shipped" });
      yield* harness.settle(third.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.status === "completed");
      assert.strictEqual((yield* Queue.take(harness.compactions)).threadId, first.threadId);
      assert.strictEqual((yield* Queue.take(harness.compactions)).threadId, second.threadId);

      yield* service.reviseStep({
        runId: run.id,
        stepIndex: 0,
        feedback: "Cover dark mode too",
        author: "user",
      });
      const feedback = yield* Queue.take(harness.sentMessages);
      harness.outputs.set(feedback.runId, { reply: "plan with dark mode" });
      yield* harness.settle(first.threadId, "completed", feedback.runId);
      const buildPing = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(buildPing.input.threadId, second.threadId);
      assert.strictEqual((yield* Queue.take(harness.compactions)).threadId, first.threadId);

      harness.outputs.set(buildPing.runId, { reply: "built it again" });
      yield* harness.settle(second.threadId, "completed", buildPing.runId);
      const shipPing = yield* Queue.take(harness.sentMessages);
      assert.strictEqual(shipPing.input.threadId, third.threadId);
      const again = yield* Queue.take(harness.compactions);
      assert.strictEqual(again.threadId, second.threadId);
      assert.strictEqual(again.commandId, `server:pipeline-compact:${run.id}:build:2:ship:2`);
    }),
  ),
);

const pendingImage = (n: number) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const id = `pending-00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const bytes = `png-bytes-${n}`;
    yield* fileSystem.makeDirectory(ATTACHMENTS_DIR, { recursive: true });
    yield* fileSystem.writeFileString(`${ATTACHMENTS_DIR}/${id}.png`, bytes);
    return {
      type: "image" as const,
      id,
      name: `shot-${n}.png`,
      mimeType: "image/png",
      sizeBytes: bytes.length,
    };
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);

const startWithContent = (
  commandId: string,
  content: {
    readonly attachments?: ReadonlyArray<Effect.Success<ReturnType<typeof pendingImage>>>;
    readonly context?: unknown;
    readonly input?: string;
  },
) =>
  decodeStart({
    commandId,
    pipelineId: PIPELINE_ID,
    projectId: "project-1",
    input: content.input ?? "",
    ...(content.attachments === undefined ? {} : { attachments: content.attachments }),
    ...(content.context === undefined ? {} : { context: content.context as never }),
    workspaceStrategy: { type: "root" },
  });

const imageContext = (attachmentId: string) => ({
  version: 1,
  records: [
    {
      version: 1,
      contextId: "ctx-1",
      label: "shot",
      kind: "image",
      attachmentId,
      name: "shot-1.png",
      mimeType: "image/png",
      sizeBytes: 12,
    },
  ],
});

const storedAttachmentFiles = () =>
  FileSystem.FileSystem.pipe(
    Effect.flatMap((fileSystem) => fileSystem.readDirectory(ATTACHMENTS_DIR)),
    Effect.map((entries) => entries.filter((entry) => !entry.startsWith("pending-"))),
    Effect.provide(NodeServices.layer),
    Effect.orDie,
  );

it.effect("start titles the parent from the prose, not from inline context markers", () =>
  withService(
    Effect.fn(function* (harness, service) {
      yield* service.start(
        startWithContent("cmd-title-1", {
          input:
            "[doc.pdf](t3-context://v1/file/file_1) Report this\n![shot](t3-context://v1/image/ctx-1)",
        }),
      );
      const [parent] = commandOfType(harness.commands, "thread.create");
      assert.strictEqual(parent?.title, "doc.pdf Report this");
      const titleRequests = commandOfType(harness.commands, "thread.metadata.update").filter(
        (command) => command.regenerateTitle === true,
      );
      assert.strictEqual(titleRequests[0]?.titleSource, "doc.pdf Report this");
    }),
  ),
);

it.effect(
  "start claims attachments into the parent thread and only {{input}} steps receive them",
  () =>
    withService(
      Effect.fn(function* (harness, service, store) {
        const image = yield* pendingImage(1);
        const before = (yield* storedAttachmentFiles()).length;
        const { run } = yield* service.start(
          startWithContent("cmd-att-1", {
            attachments: [image],
            context: imageContext(image.id),
          }),
        );
        assert.strictEqual(run.input, "");
        assert.strictEqual(run.attachments.length, 1);
        const claimedId = run.attachments[0]?.id ?? "";
        assert.notStrictEqual(claimedId, image.id);
        assert.strictEqual(
          parseThreadSegmentFromAttachmentId(claimedId),
          toSafeThreadAttachmentSegment(run.parentThreadId),
        );
        assert.strictEqual((yield* storedAttachmentFiles()).length, before + 1);
        // The live run carries only chips; the full context stays on the server.
        assert.deepStrictEqual(
          run.contextChips.map(({ contextId, kind, label }) => [contextId, kind, label]),
          [["ctx-1", "image", "shot"]],
        );
        const context = yield* store.getRunContext(run.id);
        const contextRecord = context?.records[0] as { attachmentId?: string } | undefined;
        assert.strictEqual(contextRecord?.attachmentId, claimedId);

        // With no text, the parent keeps the pipeline's name and asks for no generated title.
        const [parent] = commandOfType(harness.commands, "thread.create");
        assert.strictEqual(parent?.title, "Review");
        assert.strictEqual(
          commandOfType(harness.commands, "thread.metadata.update").filter(
            (command) => command.regenerateTitle === true,
          ).length,
          0,
        );

        const first = yield* Queue.take(harness.launches);
        assert.deepStrictEqual(
          first.input.initialMessage?.attachments.map((attachment) => attachment.id),
          [claimedId],
        );
        assert.deepStrictEqual(first.input.initialMessage?.context, context);

        // The second step's template has no {{input}}: it gets neither.
        harness.outputs.set(first.threadId, { reply: "first reply" });
        yield* harness.settle(first.threadId, "completed");
        const second = yield* Queue.take(harness.launches);
        assert.deepStrictEqual(second.input.initialMessage?.attachments, []);
        assert.isUndefined(second.input.initialMessage?.context);

        // A replay of the same command claims nothing again.
        yield* service.start(
          startWithContent("cmd-att-1", { attachments: [image], context: imageContext(image.id) }),
        );
        assert.strictEqual((yield* storedAttachmentFiles()).length, before + 1);

        // The run's files go with its parent thread.
        yield* Queue.offer(harness.events, {
          type: "thread.deleted",
          threadId: run.parentThreadId,
        } as unknown as OrchestrationV2DomainEvent);
        assert.deepStrictEqual(yield* Queue.take(harness.cleanedAttachments), [claimedId]);
      }),
    ),
);

it.effect("retry and rerun re-send the run's attachments after the pending upload is gone", () =>
  withService(
    Effect.fn(function* (harness, service) {
      const image = yield* pendingImage(2);
      const { run } = yield* service.start(
        startWithContent("cmd-att-2", { attachments: [image], input: "Look at this" }),
      );
      const claimedId = run.attachments[0]?.id ?? "";
      const first = yield* Queue.take(harness.launches);
      // What the pending sweep does once the upload is stale.
      yield* FileSystem.FileSystem.pipe(
        Effect.flatMap((fileSystem) => fileSystem.remove(`${ATTACHMENTS_DIR}/${image.id}.png`)),
        Effect.provide(NodeServices.layer),
        Effect.orDie,
      );

      harness.outputs.set(first.threadId, { error: "boom" });
      yield* harness.settle(first.threadId, "failed");
      yield* awaitRun(service, run.id, (current) => current.status === "paused");
      yield* service.retryStep({ runId: run.id, stepIndex: 0 });
      const retried = yield* Queue.take(harness.launches);
      assert.deepStrictEqual(
        retried.input.initialMessage?.attachments.map((attachment) => attachment.id),
        [claimedId],
      );

      harness.outputs.set(retried.threadId, { reply: "first reply" });
      yield* harness.settle(retried.threadId, "completed");
      const second = yield* Queue.take(harness.launches);
      harness.outputs.set(second.threadId, { reply: "done" });
      yield* harness.settle(second.threadId, "completed");
      yield* awaitRun(service, run.id, (current) => current.status === "completed");
      yield* service.rerunFromStep({ runId: run.id, stepIndex: 0 });
      const rerun = yield* Queue.take(harness.launches);
      assert.deepStrictEqual(
        rerun.input.initialMessage?.attachments.map((attachment) => attachment.id),
        [claimedId],
      );
      assert.include(yield* storedAttachmentFiles(), `${claimedId}.png`);
    }),
  ),
);

it.effect("start rejects content over the attachment limit and creates no run", () =>
  withService(
    Effect.fn(function* (harness, service, store) {
      const attachments = yield* Effect.forEach(
        Array.from({ length: 101 }, (_, index) => 100 + index),
        pendingImage,
      );
      const failure = yield* Effect.flip(
        service.start(startWithContent("cmd-att-3", { attachments })),
      );
      assert.include(failure.message, "up to 100");
      assert.isNull(yield* store.getRun(decodeRunId("pipeline-run:cmd-att-3")));
      assert.strictEqual(commandOfType(harness.commands, "thread.create").length, 0);
    }),
  ),
);
