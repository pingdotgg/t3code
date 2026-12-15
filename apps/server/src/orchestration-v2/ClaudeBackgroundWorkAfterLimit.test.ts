import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CommandId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2DomainEvent,
  type ServerProvider,
} from "@t3tools/contracts";
import type * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { checkpointWorkspace } from "@t3tools/provider-testing/replayWorkspace";

import * as ClaudeAdapter from "./Adapters/ClaudeAdapter.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as UsageLimitRecoveryWorker from "./UsageLimitRecoveryWorker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

const nativeSession = "native-session-1";
const instanceId = ProviderInstanceId.make("claudeAgent");
const threadId = ThreadId.make("thread:background-after-limit");
const decodeClaudeSettings = Schema.decodeSync(ClaudeSettings);

/** The Claude CLI process the adapter opened, and whether it was closed. */
interface FakeCli {
  readonly messages: Queue.Queue<SDKMessage, Cause.Done>;
  readonly closed: Ref.Ref<boolean>;
}

const backgroundTasks = (tasks: ReadonlyArray<{ task_id: string; description: string }>) =>
  ({
    type: "system",
    subtype: "background_tasks_changed",
    tasks: tasks.map((task) => ({ ...task, task_type: "local_bash" })),
    uuid: `roster-${tasks.length}`,
    session_id: nativeSession,
  }) as unknown as SDKMessage;

const usageLimitResult = {
  type: "result",
  subtype: "success",
  uuid: "limited",
  session_id: nativeSession,
  is_error: true,
  num_turns: 1,
  result: "You've hit your limit",
  stop_reason: "end_turn",
  terminal_reason: "blocking_limit",
  permission_denials: [],
  duration_ms: 1,
  duration_api_ms: 1,
  total_cost_usd: 0,
  usage: { input_tokens: 1, output_tokens: 1 },
  modelUsage: {},
} as unknown as SDKMessage;

const subagent = { task_id: "agent-audit", tool_use_id: "toolu_agent_audit" } as const;
const limitText = "You've hit your session limit · resets 1:00am (UTC)";

// The test clock starts at the epoch, so this window resets an hour in.
const rejectedLimit = (uuid: string) =>
  ({
    type: "rate_limit_event",
    rate_limit_info: {
      status: "rejected",
      resetsAt: 3_600,
      rateLimitType: "five_hour",
      overageStatus: "rejected",
      isUsingOverage: false,
    },
    uuid,
    session_id: nativeSession,
  }) as unknown as SDKMessage;

const subagentStarted = {
  type: "system",
  subtype: "task_started",
  ...subagent,
  description: "Audit recent commits",
  subagent_type: "general-purpose",
  is_backgrounded: true,
  task_type: "local_agent",
  prompt: "Audit the last five commits.",
  uuid: "agent-started",
  session_id: nativeSession,
} as unknown as SDKMessage;

/**
 * What the CLI sent on a live host when a background subagent failed on the limit: it wakes the
 * root for the notification, then ends that turn without calling the model.
 */
const limitedWakeTurn = [
  rejectedLimit("wake-limit"),
  {
    type: "assistant",
    message: {
      model: "<synthetic>",
      id: "msg_wake_limit",
      type: "message",
      role: "assistant",
      content: [{ type: "text", text: limitText }],
      stop_reason: "stop_sequence",
      stop_sequence: "",
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    parent_tool_use_id: subagent.tool_use_id,
    error: "rate_limit",
    uuid: "agent-limited",
    session_id: nativeSession,
  },
  {
    type: "system",
    subtype: "task_notification",
    ...subagent,
    status: "failed",
    output_file: "",
    summary: `Agent terminated early due to an API error: ${limitText}`,
    uuid: "agent-failed",
    session_id: nativeSession,
  },
  { type: "system", subtype: "init", uuid: "wake-init", session_id: nativeSession },
  {
    type: "result",
    subtype: "success",
    uuid: "wake-result",
    session_id: nativeSession,
    is_error: false,
    num_turns: 0,
    result: "",
    stop_reason: null,
    origin: { kind: "task-notification" },
    permission_denials: [],
    duration_ms: 0,
    duration_api_ms: 0,
    total_cost_usd: 0,
    usage: { input_tokens: 0, output_tokens: 0 },
    modelUsage: {},
  },
] as unknown as ReadonlyArray<SDKMessage>;

const layerIds = IdAllocator.layer.pipe(Layer.provideMerge(NodeCrypto.layer));
const layerSettings = ServerSettings.layerTest({
  promptSuggestionsEnabled: false,
  responseStreamingMode: "turn",
}).pipe(Layer.orDie);

/** The orchestration runtime with the real Claude adapter behind a fake CLI. */
const runtime = (
  cli: Ref.Ref<FakeCli | undefined>,
  cwd: string,
  options: {
    readonly otherAccounts?: ReadonlyArray<ProviderInstanceId>;
  } = {},
) =>
  ProviderReplayHarness.layerWithRegistry(
    { name: "claude-background-after-limit" },
    ProviderAdapterRegistry.layerFromAdaptersEffect(
      Effect.forEach([instanceId, ...(options.otherAccounts ?? [])], (account) =>
        Effect.gen(function* () {
          return yield* ClaudeAdapter.makeClaudeAdapter({
            instanceId: account,
            settings: decodeClaudeSettings({}),
            environment: {},
            attachmentsDir: cwd,
            fileSystem: yield* FileSystem.FileSystem,
            path: yield* Path.Path,
            random: yield* SecureRandom.SecureRandom,
            idAllocator: yield* IdAllocator.IdAllocatorV2,
            continuationRequests: yield* ProviderContinuationRequests.ProviderContinuationRequests,
            queryRunner: {
              allocateSessionId: Effect.succeed(nativeSession),
              open: () =>
                Effect.gen(function* () {
                  const messages = yield* Queue.unbounded<SDKMessage, Cause.Done>();
                  const closed = yield* Ref.make(false);
                  yield* Ref.set(cli, { messages, closed });
                  // Closing the CLI ends its process, and the background shells it runs.
                  const close = Ref.set(closed, true).pipe(Effect.andThen(Queue.end(messages)));
                  return {
                    messages: Stream.fromQueue(messages),
                    offer: () => Effect.void,
                    setModel: () => Effect.void,
                    applyFlagSettings: () => Effect.void,
                    setPermissionMode: () => Effect.void,
                    renameSession: () => Effect.void,
                    backgroundTasks: () => Effect.succeed(false),
                    mcpServerStatus: Effect.succeed([]),
                    readMcpResource: () => Effect.die("unexpected MCP resource read"),
                    callMcpTool: () => Effect.die("unexpected MCP tool call"),
                    listPermissionRules: Effect.die("unexpected permission rules read"),
                    mcpAuthenticate: () => Effect.die("unexpected MCP sign-in"),
                    mcpSubmitOAuthCallbackUrl: () => Effect.die("unexpected MCP sign-in"),
                    reconnectMcpServer: () => Effect.die("unexpected MCP reconnect"),
                    stopTask: () => Effect.void,
                    interrupt: Effect.void,
                    close: Effect.asVoid(close),
                  };
                }),
              forkSession: () => Effect.die("unused"),
              subagentLaunchToolUseId: () => Effect.succeed(null),
              subagentModel: () => Effect.succeed(null),
              assertComplete: Effect.void,
            },
          });
        }),
      ),
    ).pipe(Layer.provide(Layer.merge(layerIds, NodeServices.layer))),
    { settingsLayer: layerSettings },
  ).pipe(Layer.provideMerge(layerSettings));

const claudeAccount = (account: ProviderInstanceId, usedPercent: number) =>
  ({
    instanceId: account,
    driver: ProviderDriverKind.make("claudeAgent"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "1970-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "1970-01-01T00:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent,
          resetsAt: "1970-01-01T01:00:00.000Z",
        },
      ],
    },
  }) satisfies ServerProvider;

/**
 * Starts waiting for the first domain event matching `predicate` from now on, and returns the
 * wait. A missing event fails the wait within seconds instead of hanging the test.
 */
const watch = (predicate: (event: OrchestrationV2DomainEvent) => boolean) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const afterSequence = yield* sink.latestSequence();
    const seen = yield* sink.stream({ afterSequence }).pipe(
      Stream.map(({ event }) => event),
      Stream.filter(predicate),
      Stream.take(1),
      Stream.runDrain,
      Effect.forkScoped,
    );
    return Fiber.join(seen).pipe(Effect.timeout("10 seconds"), TestClock.withLive);
  });

/**
 * A shell ending as a limited live CLI reports it: an empty roster level, the task's notification,
 * then the wake turn it ends without calling the model, as `limitedWakeTurn` recorded.
 */
const shellEnded = (taskId: string) => [
  backgroundTasks([]),
  {
    type: "system",
    subtype: "task_notification",
    task_id: taskId,
    status: "completed",
    output_file: `/tmp/claude-background-after-limit/${taskId}.output`,
    summary: "Background command completed",
    uuid: `notification-${taskId}`,
    session_id: nativeSession,
  } as unknown as SDKMessage,
  ...limitedWakeTurn.slice(-2),
];

const rosterCleared = (event: OrchestrationV2DomainEvent) =>
  event.type === "provider-thread.updated" && event.payload.pendingBackgroundTasks?.length === 0;

const devServer = { taskId: "bash-1", kind: "command", description: "bun run dev" } as const;
/** The thread lists the shell with the run that started it, the chat's first. */
const listedDevServer = {
  ...devServer,
  runId: RunId.make("run:thread:thread%3Abackground-after-limit:ordinal:1"),
};

/**
 * Runs a chat whose turn starts background work (a dev server unless `background` says
 * otherwise) and then fails on the usage limit, and hands the test the fake CLI with that work
 * still running.
 */
const limitedChat = (
  cli: Ref.Ref<FakeCli | undefined>,
  cwd: string,
  background: ReadonlyArray<SDKMessage> = [
    backgroundTasks([{ task_id: devServer.taskId, description: devServer.description }]),
  ],
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:background-after-limit"),
      title: "Background after limit",
      modelSelection: { instanceId, model: "claude-sonnet-4-6" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const running = yield* watch(
      (event) => event.type === "provider-turn.updated" && event.payload.status === "running",
    );
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make("first"),
      threadId,
      messageId: MessageId.make("first"),
      text: "Start the dev server in the background.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
    });
    yield* worker.drain();
    yield* running;

    const { messages } = (yield* Ref.get(cli))!;
    const failed = yield* watch(
      (event) => event.type === "run.updated" && event.payload.status === "failed",
    );
    yield* Queue.offerAll(messages, [...background, usageLimitResult]);
    yield* failed;
    yield* worker.drain();
    return (yield* Ref.get(cli))!;
  });

it.layer(NodeServices.layer)("Claude background work after a usage limit", (it) => {
  it.effect("keeps a background shell listed and stoppable after its turn hits the limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-background-after-limit-stop");
        const cli = yield* Ref.make<FakeCli | undefined>(undefined);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const { closed } = yield* limitedChat(cli, cwd);

          const limited = yield* orchestrator.getThreadShell(threadId);
          assert.deepEqual(limited?.pendingBackgroundTasks, [listedDevServer]);

          // Stop, as the background-work banner sends it.
          const cleared = yield* watch(rosterCleared);
          const failedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: failedRun.id,
            holdQueue: true,
          });
          yield* worker.drain();
          yield* cleared;

          assert.isTrue(yield* Ref.get(closed));
          assert.deepEqual(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
            [],
          );
        }).pipe(Effect.provide(runtime(cli, cwd)));
      }),
    ).pipe(Effect.provide(Layer.merge(layerIds, NodeServices.layer))),
  );

  it.effect("clears a background shell that ends after its turn hit the limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-background-after-limit-ends");
        const cli = yield* Ref.make<FakeCli | undefined>(undefined);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const { messages, closed } = yield* limitedChat(cli, cwd);
          assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks, [
            listedDevServer,
          ]);

          const cleared = yield* watch(rosterCleared);
          yield* Queue.offerAll(messages, shellEnded(devServer.taskId));
          yield* cleared;

          assert.isFalse(yield* Ref.get(closed));
          assert.deepEqual(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
            [],
          );
        }).pipe(Effect.provide(runtime(cli, cwd)));
      }),
    ).pipe(Effect.provide(Layer.merge(layerIds, NodeServices.layer))),
  );

  it.effect("Stop clears a shell list the thread kept after missing the shell's end", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-background-after-limit-stale");
        const cli = yield* Ref.make<FakeCli | undefined>(undefined);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const sink = yield* EventSink.EventSinkV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const { messages } = yield* limitedChat(cli, cwd);
          const limitedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          const ended = yield* watch(rosterCleared);
          const wakeEnded = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id !== limitedRun.id &&
              event.payload.status === "completed",
          );
          yield* Queue.offerAll(messages, shellEnded(devServer.taskId));
          yield* ended;
          yield* wakeEnded;
          yield* worker.drain();

          // The run stopped reading just before the shell's end reached the
          // thread, so the thread still lists the shell the CLI no longer runs.
          const [providerThread] = (yield* orchestrator.getThreadProjection(threadId))
            .providerThreads;
          yield* sink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread!.driver,
                providerInstanceId: providerThread!.providerInstanceId,
                occurredAt: providerThread!.updatedAt,
                payload: { ...providerThread!, pendingBackgroundTasks: [devServer] },
              },
            ],
          });
          assert.deepEqual((yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks, [
            devServer,
          ]);

          const failedRun = (yield* orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
          yield* orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("stop"),
            threadId,
            runId: failedRun.id,
            holdQueue: true,
          });
          yield* worker.drain();

          assert.deepEqual(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
            [],
          );
        }).pipe(Effect.provide(runtime(cli, cwd)));
      }),
    ).pipe(Effect.provide(Layer.merge(layerIds, NodeServices.layer))),
  );

  it.effect("clears a background shell when switching accounts releases its session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-background-after-limit-release");
        const cli = yield* Ref.make<FakeCli | undefined>(undefined);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
          const { closed } = yield* limitedChat(cli, cwd);
          const [session] = (yield* orchestrator.getThreadProjection(threadId)).providerSessions;

          // As ProviderAccountSwitch releases the chat's session.
          yield* sessions.release({
            providerSessionId: session!.id,
            reason: "manual_shutdown",
            detail: "Provider account switched.",
          });

          assert.isTrue(yield* Ref.get(closed));
          assert.isTrue(Option.isNone(yield* sessions.get(session!.id)));
          assert.deepEqual(
            (yield* orchestrator.getThreadShell(threadId))?.pendingBackgroundTasks,
            [],
          );
        }).pipe(Effect.provide(runtime(cli, cwd)));
      }),
    ).pipe(Effect.provide(Layer.merge(layerIds, NodeServices.layer))),
  );

  // A limited session can't run the turn that reports its background work done, so waiting for
  // that work would hold the chat until the reset.
  it.effect("moves a limited chat to an account with room while its shell still runs", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-background-after-limit-switch");
        const cli = yield* Ref.make<FakeCli | undefined>(undefined);
        const roomy = ProviderInstanceId.make("claude_roomy");
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const settings = yield* ServerSettings.ServerSettingsService;
          yield* settings.updateSettings({
            autoResumeLimitedThreads: true,
            providerInstances: {
              [roomy]: { driver: ProviderDriverKind.make("claudeAgent"), enabled: true },
            },
          });
          const accounts = Effect.succeed([
            claudeAccount(instanceId, 100),
            claudeAccount(roomy, 10),
          ]);
          const sweep = yield* UsageLimitRecoveryWorker.makeSweep.pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ProviderRegistry.ProviderRegistry)({
                  getProviders: accounts,
                  refresh: () => accounts,
                }),
                // As ThreadManagementService routes the switch to the account with room.
                Layer.mock(ThreadManagement.ThreadManagementService)({
                  dispatch: (command) =>
                    orchestrator.dispatch(
                      command.type === "message.dispatch" && command.modelSelection !== undefined
                        ? {
                            ...command,
                            modelSelection: { ...command.modelSelection, instanceId: roomy },
                          }
                        : command,
                    ),
                }),
              ),
            ),
          );
          const { closed } = yield* limitedChat(cli, cwd, [
            backgroundTasks([{ task_id: devServer.taskId, description: devServer.description }]),
            rejectedLimit("turn-limit"),
          ]);

          const resumed = yield* watch(
            (event) =>
              event.type === "provider-turn.updated" &&
              event.providerInstanceId === roomy &&
              event.payload.status === "running",
          );
          yield* sweep();
          yield* worker.drain();
          yield* resumed;

          const { runs } = yield* orchestrator.getThreadProjection(threadId);
          assert.deepEqual(
            runs.map((run) => run.modelSelection.instanceId),
            [instanceId, roomy],
          );
          assert.isTrue(yield* Ref.get(closed));
        }).pipe(Effect.provide(runtime(cli, cwd, { otherAccounts: [roomy] })));
      }),
    ).pipe(Effect.provide(Layer.merge(layerIds, NodeServices.layer))),
  );

  it.effect("resumes at the reset after a wake turn the limit stopped", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const cwd = yield* checkpointWorkspace("claude-limited-wake-turn");
        const cli = yield* Ref.make<FakeCli | undefined>(undefined);
        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
          const settings = yield* ServerSettings.ServerSettingsService;
          const { continuationPrompt } = yield* settings.updateSettings({
            autoResumeLimitedThreads: true,
          });
          const sweep = yield* UsageLimitRecoveryWorker.makeSweep;
          const { messages } = yield* limitedChat(cli, cwd, [
            subagentStarted,
            rejectedLimit("turn-limit"),
          ]);
          yield* sweep();
          const armed = yield* orchestrator.getThreadProjection(threadId);
          const limitedRun = armed.runs.at(-1)!;
          assert.isTrue(armed.thread.limitRecovery?.autoResume);

          const wakeEnded = yield* watch(
            (event) =>
              event.type === "run.updated" &&
              event.payload.id !== limitedRun.id &&
              (event.payload.status === "completed" || event.payload.status === "failed"),
          );
          yield* Queue.offerAll(messages, limitedWakeTurn);
          yield* wakeEnded;
          yield* worker.drain();
          const sent = orchestrator
            .getThreadProjection(threadId)
            .pipe(Effect.map(({ messages }) => messages.map((message) => message.text)));
          yield* sweep();
          assert.notInclude(yield* sent, continuationPrompt);

          yield* TestClock.adjust("1 hour");
          yield* sweep();
          yield* worker.drain();
          assert.include(yield* sent, continuationPrompt);
        }).pipe(Effect.provide(runtime(cli, cwd)));
      }),
    ).pipe(Effect.provide(Layer.merge(layerIds, NodeServices.layer))),
  );
});
