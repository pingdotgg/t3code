import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ClaudeSettings } from "@t3tools/contracts/settings";
import {
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderThread,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";

import type { ClaudeModelCatalog } from "../../provider/ClaudeModelCatalog.ts";
import type * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapterV2 from "./ClaudeAdapterV2.ts";
import {
  type FakeClaudeQueryController,
  type FakeClaudeQueryOptions,
  makeFakeClaudeQueryRunner,
} from "./ClaudeQueryFake.testkit.ts";
import { ClaudeSdkFrames as F } from "./ClaudeSdkFrames.testkit.ts";

export { ClaudeSdkFrames as F } from "./ClaudeSdkFrames.testkit.ts";

export const layerAdapterTest = AdapterHarness.testLayer();

export const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
export const AUTO_COMPACT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  autoCompactWindow: "300000",
});
export const ALIAS_CUSTOM_MODEL_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({
  customModels: ["haiku", "sonnet"],
});
export const CLAUDE_TEST_MODEL_SELECTION: ModelSelection = {
  instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
  model: "claude-sonnet-4-6",
  options: [{ id: "effort", value: "ultrathink" }],
};
export const CLAUDE_TEST_RESTART_MODEL_SELECTION: ModelSelection = {
  ...CLAUDE_TEST_MODEL_SELECTION,
  model: "claude-haiku-4-5-20251001",
  options: [{ id: "thinking", value: false }],
};
export const CLAUDE_TEST_RUNTIME_POLICY = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
  runtimeMode: "full-access",
  interactionMode: "default",
  cwd: "/workspace",
});
export const NATIVE_SESSION = "11111111-1111-4111-8111-111111111111";
export const WAKE_TASK_ID = "bdqirlcyw";
export const WAKE_TOOL_USE_ID = "toolu_01Rs6JNNf5SqHRxpq5DeJHrW";
export const WAKE_TASK_DESCRIPTION = "Background sleep test";
export const WAKE_SUMMARY = 'Background command "Background sleep test" completed (exit code 0)';
export const WAKE_ASSISTANT_TEXT = "WAKE_DONE";

export const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const providerThreadJson = Schema.fromJsonString(
  Schema.toCodecJson(OrchestrationV2ProviderThread),
);
export const encodeProviderThreadJson = Schema.encodeEffect(providerThreadJson);
export const decodeProviderThreadJson = Schema.decodeUnknownEffect(providerThreadJson);

export const wakeTaskStarted = F.taskStarted({
  taskId: WAKE_TASK_ID,
  toolUseId: WAKE_TOOL_USE_ID,
  description: WAKE_TASK_DESCRIPTION,
  isBackgrounded: true,
  taskType: "local_bash",
});
export const turnOneResult = F.result({ result: "Kicked off the build in the background." });
export const wakeNotification = F.taskNotification({
  taskId: WAKE_TASK_ID,
  toolUseId: WAKE_TOOL_USE_ID,
  summary: WAKE_SUMMARY,
});
export const wakeAssistant = F.assistantText(WAKE_ASSISTANT_TEXT);
export const wakeTurnInit = F.init();
export const wakeResult = F.result({
  result: WAKE_ASSISTANT_TEXT,
  origin: { kind: "task-notification" },
});

export interface ClaudeHarnessOptions {
  readonly settings?: ClaudeSettings;
  readonly environment?: NodeJS.ProcessEnv;
  readonly modelCatalog?: Effect.Effect<ClaudeModelCatalog>;
  readonly routeModelCatalog?: ClaudeAdapterV2.ClaudeAdapterV2Options["routeModelCatalog"];
  readonly onSessionInit?: ClaudeAdapterV2.ClaudeAdapterV2Options["onSessionInit"];
  readonly installationGate?: ProviderInstallationGate.ProviderInstallationGate["Service"];
  readonly fileSystem?: FileSystem.FileSystem;
  readonly query?: FakeClaudeQueryOptions;
  readonly threadId?: ThreadId;
  readonly title?: string;
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy>;
  readonly promptSuggestions?: Effect.Effect<boolean>;
}

export interface ClaudeTurnOptions {
  readonly attemptId?: RunAttemptId;
  readonly runId?: RunId;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
  readonly title?: string;
  readonly attachments?: ProviderAdapter.ProviderAdapterV2TurnMessage["attachments"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy>;
  readonly providerThread?: OrchestrationV2ProviderThread;
  readonly appThread?: Partial<OrchestrationV2AppThread>;
  readonly appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
  readonly inlineContextLength?: number;
  readonly createdBy?: ProviderAdapter.ProviderAdapterV2TurnMessage["createdBy"];
  readonly creationSource?: ProviderAdapter.ProviderAdapterV2TurnMessage["creationSource"];
}

// A Claude home holding a saved conversation for each id, so resumeThread accepts them.
export const makeClaudeHarness = Effect.fn("ClaudeAdapterV2.test.makeHarness")(function* (
  options: ClaudeHarnessOptions = {},
) {
  const fileSystem = options.fileSystem ?? (yield* FileSystem.FileSystem);
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const attachmentsDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-v2-" });
  const fake = yield* makeFakeClaudeQueryRunner({
    sessionId: NATIVE_SESSION,
    manual: true,
    ...options.query,
  });

  const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const continuationChanges = yield* PubSub.unbounded<void>();
  const adapter = yield* ClaudeAdapterV2.makeClaudeAdapterV2({
    instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
    settings: options.settings ?? DEFAULT_CLAUDE_SETTINGS,
    environment: options.environment ?? {},
    attachmentsDir,
    fileSystem,
    path,
    random,
    idAllocator,
    queryRunner: fake.runner,
    ...(options.modelCatalog === undefined ? {} : { modelCatalog: options.modelCatalog }),
    ...(options.routeModelCatalog === undefined
      ? {}
      : { routeModelCatalog: options.routeModelCatalog }),
    ...(options.onSessionInit === undefined ? {} : { onSessionInit: options.onSessionInit }),
    ...(options.installationGate === undefined
      ? {}
      : { installationGate: options.installationGate }),
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => {
          continuationRequests.push(request);
        }).pipe(Effect.andThen(PubSub.publish(continuationChanges, undefined)), Effect.asVoid),
    },
  });

  const threadId = options.threadId ?? ThreadId.make("thread-claude-test");
  const baseModelSelection = options.modelSelection ?? CLAUDE_TEST_MODEL_SELECTION;
  const baseRuntimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    ...CLAUDE_TEST_RUNTIME_POLICY,
    ...options.runtimePolicy,
  });

  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-claude-test"),
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
    promptSuggestions: options.promptSuggestions ?? Effect.succeed(false),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: options.title ?? "Claude test thread",
    modelSelection: baseModelSelection,
    runtimePolicy: baseRuntimePolicy,
  });

  let nextOrdinal = 0;
  const buildTurnInput = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const ordinal = opts.providerTurnOrdinal ?? ++nextOrdinal;
      const attemptId = opts.attemptId ?? RunAttemptId.make(`attempt-${threadId}-${ordinal}`);
      const runId = opts.runId ?? RunId.make(`run-${attemptId}`);
      const policy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        ...baseRuntimePolicy,
        ...opts.runtimePolicy,
      });
      const modelSelection = opts.modelSelection ?? baseModelSelection;
      const providerThread = opts.providerThread ?? thread.currentProviderThread();
      const now = yield* DateTime.now;
      const appThread: OrchestrationV2AppThread = {
        ...thread.appThread,
        title: opts.title ?? thread.appThread.title,
        runtimeMode: policy.runtimeMode,
        interactionMode: policy.interactionMode,
        modelSelection,
        activeProviderThreadId: providerThread.id,
        updatedAt: now,
        ...opts.appThread,
      };
      return {
        appThread,
        threadId: appThread.id,
        runId,
        runOrdinal: ordinal,
        providerTurnOrdinal: ordinal,
        attemptId,
        rootNodeId: NodeId.make(`node-${attemptId}`),
        providerThread,
        message: {
          createdBy: opts.createdBy ?? "user",
          creationSource: opts.creationSource ?? "web",
          messageId: MessageId.make(`message-${attemptId}`),
          text,
          attachments: opts.attachments ?? [],
        },
        modelSelection,
        runtimePolicy: policy,
        ...(opts.nativeThreadHasTurns === undefined
          ? {}
          : { nativeThreadHasTurns: opts.nativeThreadHasTurns }),
        ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
        ...(opts.inlineContextLength === undefined
          ? {}
          : { inlineContextLength: opts.inlineContextLength }),
      } satisfies ProviderAdapter.ProviderAdapterV2TurnInput;
    });

  const startTurn = (text: string, opts: ClaudeTurnOptions = {}) =>
    Effect.gen(function* () {
      const input = yield* buildTurnInput(text, opts);
      yield* harness.session.startTurn(input);
      return input;
    });

  const startWakeTurn = (text = "Background task completed.", opts: ClaudeTurnOptions = {}) =>
    startTurn(text, { createdBy: "agent", creationSource: "provider", ...opts });

  const steerTurn = (
    turn: ProviderAdapter.ProviderAdapterV2TurnInput,
    text: string,
    opts: {
      readonly messageId?: MessageId;
      readonly attachments?: ProviderAdapter.ProviderAdapterV2TurnMessage["attachments"];
      readonly modelSelection?: ModelSelection;
      readonly appContext?: ProviderAdapter.ProviderAdapterV2TurnInput["appContext"];
      readonly creationSource?: ProviderAdapter.ProviderAdapterV2TurnMessage["creationSource"];
      readonly scheduledTaskId?: ScheduledTaskId;
      readonly requeuedIfUnread?: boolean;
    } = {},
  ) =>
    harness.session.steerTurn({
      threadId: turn.threadId,
      runId: turn.runId,
      providerThread: turn.providerThread,
      providerTurnId: idAllocator.derive.providerTurn({
        driver: ClaudeAdapterV2.CLAUDE_PROVIDER,
        nativeTurnId: `turn:${turn.attemptId}`,
      }),
      ...(opts.requeuedIfUnread === undefined ? {} : { requeuedIfUnread: opts.requeuedIfUnread }),
      message: {
        createdBy: "user",
        creationSource: opts.creationSource ?? "web",
        ...(opts.scheduledTaskId === undefined ? {} : { scheduledTaskId: opts.scheduledTaskId }),
        messageId:
          opts.messageId ??
          MessageId.make(`steer-${turn.attemptId}-${fake.controller.offers().length}`),
        text,
        attachments: opts.attachments ?? [],
      },
      ...(opts.modelSelection === undefined ? {} : { modelSelection: opts.modelSelection }),
      ...(opts.appContext === undefined ? {} : { appContext: opts.appContext }),
    });

  const awaitTerminal = (count: number) =>
    harness
      .awaitMatchingEvent(() => harness.terminals().length >= count, `terminal #${count}`)
      .pipe(Effect.map(() => harness.terminals()[count - 1]!));

  const awaitContinuation = (count: number) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sub = yield* PubSub.subscribe(continuationChanges);
        while (continuationRequests.length < count) yield* PubSub.take(sub);
        return continuationRequests[count - 1]!;
      }),
    );

  const lastProviderThread = (): OrchestrationV2ProviderThread =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread ??
    thread.currentProviderThread();

  const lastProviderTurn = () => {
    const event = harness.eventsOf("provider_turn.updated").at(-1);
    if (event === undefined) throw new Error("Expected a provider_turn.updated event.");
    return event.providerTurn;
  };

  const publishedRoster = (): ReadonlyArray<OrchestrationV2PendingBackgroundTask> =>
    harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.pendingBackgroundTasks ?? [];

  const finishTurn = (resultText = "Done.") =>
    Effect.gen(function* () {
      const target = harness.terminals().length + 1;
      yield* fake.controller.emitAndWait(F.result({ result: resultText }));
      return yield* awaitTerminal(target);
    });

  return {
    adapter,
    harness,
    runtime: harness.session,
    thread,
    threadId,
    providerThread: thread.currentProviderThread(),
    attachmentsDir,
    claude: fake.controller as FakeClaudeQueryController,
    continuationRequests,
    hasPendingBackgroundWork: harness.session.hasPendingBackgroundWork!,
    buildTurnInput,
    startTurn,
    startWakeTurn,
    steerTurn,
    finishTurn,
    awaitTerminal,
    awaitContinuation,
    lastProviderThread,
    lastProviderTurn,
    publishedRoster,
  };
});

export type ClaudeHarness = Effect.Success<ReturnType<typeof makeClaudeHarness>>;

export const yieldTicks = (ticks: number): Effect.Effect<void> =>
  Effect.gen(function* () {
    for (let tick = 0; tick < ticks; tick++) yield* Effect.yieldNow;
  });

export const subagentStarted = (input: {
  readonly taskId: string;
  readonly toolUseId?: string;
  readonly description?: string;
  readonly isBackgrounded?: boolean;
  readonly spawnDepth?: number;
  readonly prompt?: string;
  readonly runId?: string;
  readonly skipTranscript?: boolean;
  readonly ambient?: boolean;
}) =>
  F.taskStarted({
    taskId: input.taskId,
    ...(input.toolUseId === undefined ? {} : { toolUseId: input.toolUseId }),
    description: input.description ?? "Audit recent commits",
    subagentType: "general-purpose",
    isBackgrounded: input.isBackgrounded ?? true,
    taskType: "local_agent",
    prompt: input.prompt ?? "Audit the last five commits.",
    ...(input.spawnDepth === undefined ? {} : { spawnDepth: input.spawnDepth }),
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.skipTranscript === undefined ? {} : { skipTranscript: input.skipTranscript }),
    ...(input.ambient === undefined ? {} : { ambient: input.ambient }),
  });

export const subagentAssistant = (input: {
  readonly parentToolUseId: string;
  readonly text?: string;
  readonly bashToolUseId?: string;
  readonly messageId?: string;
  readonly model?: string;
}): ReadonlyArray<SDKMessage> => {
  const frames: Array<SDKMessage> = [];
  if (input.text !== undefined) {
    frames.push(
      F.assistantText(input.text, {
        parentToolUseId: input.parentToolUseId,
        ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
        ...(input.model === undefined ? {} : { model: input.model }),
      }),
    );
  }
  if (input.bashToolUseId !== undefined) {
    frames.push(
      F.assistantToolUse(
        { id: input.bashToolUseId, name: "Bash", input: { command: "git log -5" } },
        { parentToolUseId: input.parentToolUseId },
      ),
    );
  }
  return frames;
};

export const subagentRouting = (
  events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>,
  toolUseIds: ReadonlyArray<string>,
) => {
  const childThreadId = events.find((e) => e.type === "subagent.updated")?.subagent.childThreadId;
  const toolThreadIds = new Map<string, Set<ThreadId | undefined>>();
  for (const id of toolUseIds) toolThreadIds.set(id, new Set());
  for (const e of events) {
    if (e.type !== "turn_item.updated") continue;
    const nativeId = e.turnItem.nativeItemRef?.nativeId;
    if (typeof nativeId === "string" && toolThreadIds.has(nativeId)) {
      toolThreadIds.get(nativeId)!.add(e.turnItem.threadId);
    }
  }
  const assistantTexts = (threadId: ThreadId | null | undefined) => [
    ...new Map(
      events.flatMap((e) =>
        e.type === "message.updated" &&
        e.message.role === "assistant" &&
        e.message.threadId === threadId
          ? [[e.message.id, e.message.text] as const]
          : [],
      ),
    ).values(),
  ];
  return { childThreadId, toolThreadIds, assistantTexts };
};
