import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
  ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EMPTY_THREAD_HISTORY_META,
  type ThreadHistoryMeta,
} from "@t3tools/client-runtime/state/threads";
import { resolveThreadListStatus } from "@t3tools/client-runtime/state/thread-status";
import {
  AuthStandardClientScopes,
  botThreadId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  type AuthSessionState,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { useComposerDraftStore } from "~/composerDraftStore";
import { useFloatingBotStore, type FloatingBotSurface } from "~/floatingBotStore";
import { NO_FLOATING_BOT_FEED_FADE } from "~/lib/floatingBotSpring";
import { isMacPlatform } from "~/lib/utils";
import { botEnvironmentIdsAtom, botTargetAtom, botWorkspaceRootAtom } from "~/state/bot";
import { botSync } from "~/state/botSync";
import { useQuietThreadShell } from "~/state/entities";
import {
  primaryServerKeybindingsAtom,
  providersByEnvironmentIgnoringCheckedAtAtom,
  serverEnvironment,
} from "~/state/server";
import { environmentSession } from "~/state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
} from "~/state/threads";
import type { ChatMessage } from "~/types";
import { render, stubGlobal } from "../../../test/render";
import { BotCleanFeed } from "../chat/BotCleanFeed";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { FloatingBotHost } from "../FloatingBotHost";
import { FloatingBotComposer } from "./FloatingBotComposer";
import { FloatingBotFeed } from "./FloatingBotFeed";
import type { FloatingBotOptimisticMessage } from "./floatingBotTimeline";

const ENVIRONMENT_ID = EnvironmentId.make("env-floating-bot-test");
const PROJECT_ID = ProjectId.make("project-floating-bot-test");
const BOT_THREAD_ID = botThreadId(ENVIRONMENT_ID);
const BOT_THREAD_REF = scopeThreadRef(ENVIRONMENT_ID, BOT_THREAD_ID);
const CLAUDE_INSTANCE = ProviderInstanceId.make("claudeAgent");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");
const MODEL_SELECTION = { instanceId: CLAUDE_INSTANCE, model: "claude-opus-4-6" } as const;
const AT = DateTime.makeUnsafe("2026-12-20T07:00:00.000Z");
const ACTIVE_RUN_ID = RunId.make("bot-run-active");
const INITIAL_USER_MESSAGE_ID = MessageId.make("bot-user-initial");

const STEERABLE_CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: true,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: true,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: true,
  },
  turns: {
    exposesNativeTurnId: true,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: true,
    supportsActiveSteering: true,
    supportsSteeringByInterruptRestart: true,
    supportsQueuedMessages: true,
    terminalStatusQuality: "strong",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: true,
    streamsToolOutput: true,
    streamsPlanText: true,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: true,
    emitsToolStarted: true,
    emitsToolCompleted: true,
    emitsToolOutput: true,
    supportsMcpTools: true,
    supportsDynamicToolCallbacks: true,
  },
  approvals: {
    supportsCommandApproval: true,
    supportsFileReadApproval: true,
    supportsFileChangeApproval: true,
    supportsApplyPatchApproval: true,
    approvalsHaveNativeRequestIds: true,
    approvalCallbacksAreLiveOnly: false,
    approvalsCanOriginateFromSubagents: true,
  },
  planning: {
    emitsPlanUpdated: true,
    emitsTodoList: true,
    emitsProposedPlan: false,
    supportsStructuredQuestions: true,
    planDeltasHaveItemIds: true,
  },
  subagents: {
    supportsSubagents: true,
    exposesSubagentThreadIds: true,
    emitsSubagentLifecycle: true,
    canWaitForSubagents: true,
    canCloseSubagents: true,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: true,
    acceptsDeveloperContext: true,
    acceptsSyntheticUserContext: true,
    canGenerateSummaries: true,
    canConsumeHandoffSummaries: true,
    supportsDeltaHandoff: true,
    supportsFullThreadHandoff: true,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: true,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "strong",
    nativeTurnIds: "strong",
    nativeItemIds: "strong",
    nativeRequestIds: "strong",
  },
  runtimePolicy: { enforcement: "native" },
};

function makeRawBotShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return {
    id: BOT_THREAD_ID,
    projectId: PROJECT_ID,
    title: "Bot",
    providerInstanceId: CLAUDE_INSTANCE,
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: ProviderThreadId.make("bot-provider-thread"),
    lineage: {
      rootThreadId: BOT_THREAD_ID,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: ACTIVE_RUN_ID,
    activeRunId: ACTIVE_RUN_ID,
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: AT,
    hasActionableProposedPlan: false,
    itemCount: 1,
    visibleItemCount: 1,
    createdAt: AT,
    updatedAt: AT,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: AT,
    deletedAt: null,
    ...overrides,
  };
}

function makeBotShell(overrides: Partial<OrchestrationV2ThreadShell> = {}): EnvironmentThreadShell {
  return presentThreadShell(ENVIRONMENT_ID, makeRawBotShell(overrides));
}

function makeBotProjection(options: {
  readonly rawShell?: OrchestrationV2ThreadShell;
  readonly runStatus?: ThreadStructure["runs"][number]["status"];
  readonly initialText?: string;
  readonly stopRequested?: boolean;
}): EnvironmentThreadStructure {
  const rawShell = options.rawShell ?? makeRawBotShell();
  const runStatus = options.runStatus ?? "running";
  const initialText = options.initialText ?? "check deployment status";
  const sessionId = ProviderSessionId.make("bot-session-1");
  const providerThreadId = ProviderThreadId.make("bot-provider-thread");
  const initialUserItem: ThreadStructure["turnItems"][number] = {
    id: TurnItemId.make("bot-item-user-1"),
    threadId: BOT_THREAD_ID,
    runId: ACTIVE_RUN_ID,
    nodeId: null,
    providerThreadId,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
    type: "user_message",
    messageId: INITIAL_USER_MESSAGE_ID,
    text: initialText,
    attachments: [],
    inputIntent: "turn_start",
    createdBy: "user",
    creationSource: "web",
  };
  const stopItem: ThreadStructure["turnItems"][number] | null = options.stopRequested
    ? {
        id: TurnItemId.make("bot-item-stop-1"),
        threadId: BOT_THREAD_ID,
        runId: ACTIVE_RUN_ID,
        nodeId: null,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: null,
        startedAt: AT,
        completedAt: null,
        updatedAt: AT,
        type: "run_interrupt_request",
        message: "Stopped by user",
      }
    : null;
  const turnItems = stopItem === null ? [initialUserItem] : [initialUserItem, stopItem];
  return {
    environmentId: ENVIRONMENT_ID,
    projection: {
      thread: {
        id: rawShell.id,
        projectId: rawShell.projectId,
        title: rawShell.title,
        providerInstanceId: rawShell.providerInstanceId,
        modelSelection: rawShell.modelSelection,
        runtimeMode: rawShell.runtimeMode,
        interactionMode: rawShell.interactionMode,
        branch: rawShell.branch,
        worktreePath: rawShell.worktreePath,
        activeProviderThreadId: providerThreadId,
        lineage: rawShell.lineage,
        forkedFrom: null,
        createdBy: rawShell.createdBy,
        creationSource: rawShell.creationSource,
        createdAt: AT,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        deletedAt: null,
      },
      runs: [
        {
          id: ACTIVE_RUN_ID,
          threadId: BOT_THREAD_ID,
          ordinal: 1,
          providerInstanceId: CLAUDE_INSTANCE,
          modelSelection: MODEL_SELECTION,
          providerThreadId,
          userMessageId: INITIAL_USER_MESSAGE_ID,
          rootNodeId: null,
          activeAttemptId: null,
          status: runStatus,
          requestedAt: AT,
          startedAt: runStatus === "preparing" ? null : AT,
          completedAt: runStatus === "completed" ? AT : null,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [
        {
          id: sessionId,
          driver: CLAUDE_DRIVER,
          providerInstanceId: CLAUDE_INSTANCE,
          cwd: "/bot",
          model: MODEL_SELECTION.model,
          status: "running",
          capabilities: STEERABLE_CAPABILITIES,
          lastError: null,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      providerThreads: [
        {
          id: providerThreadId,
          driver: CLAUDE_DRIVER,
          providerInstanceId: CLAUDE_INSTANCE,
          providerSessionId: sessionId,
          appThreadId: BOT_THREAD_ID,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "active",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          pendingBackgroundTasks: [],
          contextUsage: null,
          nativeMetadata: null,
          goal: null,
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      providerTurns: [],
      runtimeRequests: [],
      messages: [
        {
          id: INITIAL_USER_MESSAGE_ID,
          threadId: BOT_THREAD_ID,
          runId: ACTIVE_RUN_ID,
          nodeId: null,
          role: "user",
          text: initialText,
          attachments: [],
          streaming: false,
          createdBy: "user",
          creationSource: "web",
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      plans: [],
      turnItems,
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: turnItems.map((item, position) => ({
        position,
        visibility: "local",
        sourceThreadId: BOT_THREAD_ID,
        sourceItemId: item.id,
        item,
      })),
    },
  };
}

const AUTHENTICATED_SESSION = AsyncResult.success({
  authenticated: true as const,
  auth: {
    policy: "loopback-browser" as const,
    bootstrapMethods: ["one-time-token" as const],
    sessionMethods: ["browser-session-cookie" as const],
    sessionCookieName: "t3_session",
  },
  scopes: AuthStandardClientScopes,
});

const AUTHENTICATED_SESSION_ATOM =
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, unknown>>(AUTHENTICATED_SESSION);
const NULL_CONFIG_ATOM =
  Atom.make<
    ReturnType<typeof serverEnvironment.configValueAtom> extends Atom.Atom<infer A> ? A : never
  >(null);
const NULL_SETTINGS_ATOM =
  Atom.make<
    ReturnType<typeof serverEnvironment.settingsValueAtom> extends Atom.Atom<infer A> ? A : never
  >(null);

function createComposerRegistry() {
  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(providersByEnvironmentIgnoringCheckedAtAtom, new Map())],
  });
  registry.mount(providersByEnvironmentIgnoringCheckedAtAtom);
  return registry;
}

function FloatingBotComposerHarness({
  threadRef,
  onError,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onError: (message: string) => void;
}) {
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const shell = useQuietThreadShell(threadRef);
  const status = shell === null ? null : resolveThreadListStatus(shell);
  const [optimistic, setOptimistic] = useState<ReadonlyArray<FloatingBotOptimisticMessage>>([]);

  return (
    <FloatingBotComposer
      threadRef={threadRef}
      status={status}
      optimisticMessages={optimistic}
      editorRef={editorRef}
      draggable={false}
      dragHandlers={{}}
      menu={null}
      closeButton={null}
      onOptimisticMessage={(_key, message) => {
        setOptimistic((current) => [...current, message]);
      }}
      onRemoveOptimisticMessage={(_key, messageId) => {
        setOptimistic((current) => current.filter((item) => item.id !== messageId));
      }}
      onExpandImage={() => {}}
      onOpenFile={() => {}}
      onError={onError}
      onGeometryChange={() => {}}
    />
  );
}

type CapturedTurnInput = Parameters<typeof startComposerTurn.run>[1]["input"];

async function mountComposerTest(options: {
  readonly shell: EnvironmentThreadShell;
  readonly projection: EnvironmentThreadStructure | null;
}) {
  useComposerDraftStore.getState().clearComposerContent(BOT_THREAD_REF);
  const stack = new AsyncDisposableStack();
  const captured: CapturedTurnInput[] = [];
  const errors: string[] = [];
  const shellAtom = Atom.make<EnvironmentThreadShell | null>(options.shell);
  const projectionAtom = Atom.make<EnvironmentThreadStructure | null>(options.projection);
  stack.use(vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(projectionAtom));
  stack.use(
    vi
      .spyOn(environmentSession, "sessionStateAtom")
      .mockReturnValue(
        AUTHENTICATED_SESSION_ATOM as ReturnType<typeof environmentSession.sessionStateAtom>,
      ),
  );
  stack.use(vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(NULL_CONFIG_ATOM));
  stack.use(vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(NULL_SETTINGS_ATOM));
  stack.use(
    vi.spyOn(startComposerTurn, "run").mockImplementation((_registry, target) => {
      captured.push(target.input);
      return Effect.succeed({ sequence: captured.length });
    }),
  );

  const registry = createComposerRegistry();
  stack.defer(() => registry.dispose());

  const screen = await render(
    <RegistryContext value={registry}>
      <FloatingBotComposerHarness
        threadRef={BOT_THREAD_REF}
        onError={(message) => errors.push(message)}
      />
    </RegistryContext>,
    // Standalone composer test does not navigate routes.
    { router: false },
  );
  stack.use(screen);

  const editor = page.getByRole("textbox", { name: "Message Bot" });
  await expect.element(editor).toBeVisible();
  await vi.waitFor(() => {
    expect(editor.element().getAttribute("contenteditable")).toBe("true");
  });

  const updateState = (next: {
    readonly shell: EnvironmentThreadShell;
    readonly projection: EnvironmentThreadStructure | null;
  }) => {
    registry.set(shellAtom, next.shell);
    registry.set(projectionAtom, next.projection);
  };

  return {
    editor,
    captured,
    errors,
    updateState,
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it("steers when the floating bot just opened before thread detail hydrates", async () => {
  await using harness = await mountComposerTest({
    shell: makeBotShell({ status: "starting", activeRunId: ACTIVE_RUN_ID }),
    projection: null,
  });

  await harness.editor.click();
  await userEvent.type(harness.editor, "switch to plan B{Enter}");

  await vi.waitFor(() => expect(harness.captured).toHaveLength(1));
  expect(harness.errors).toEqual([]);
  expect(harness.captured[0]?.dispatchMode).toBe("steer");
});

it("steers a running bot whose list status is masked by a pending question or wait state", async () => {
  const maskedRaw = makeRawBotShell({
    status: "running",
    activeRunId: ACTIVE_RUN_ID,
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("req-question-1"),
      kind: "user_input",
      createdAt: AT,
    },
  });
  await using harness = await mountComposerTest({
    shell: presentThreadShell(ENVIRONMENT_ID, maskedRaw),
    projection: makeBotProjection({ rawShell: maskedRaw, runStatus: "running" }),
  });

  await harness.editor.click();
  await userEvent.type(harness.editor, "skip the question and check logs{Enter}");

  await vi.waitFor(() => expect(harness.captured).toHaveLength(1));
  expect(harness.captured[0]?.dispatchMode).toBe("steer");
});

it("reads live running state after attachment preparation instead of stale idle closure", async () => {
  const idleRaw = makeRawBotShell({ status: "completed", activeRunId: null });
  const idleProjection = makeBotProjection({ rawShell: idleRaw, runStatus: "completed" });
  await using harness = await mountComposerTest({
    shell: presentThreadShell(ENVIRONMENT_ID, idleRaw),
    projection: idleProjection,
  });

  let readStartedResolve = () => {};
  const readStarted = new Promise<void>((resolve) => {
    readStartedResolve = resolve;
  });
  let releaseRead = () => {};
  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });

  const originalReadAsDataUrl = FileReader.prototype.readAsDataURL;
  using _reader = vi.spyOn(FileReader.prototype, "readAsDataURL").mockImplementation(function (
    this: FileReader,
    blob: Blob,
  ) {
    readStartedResolve();
    void readGate.then(() => {
      originalReadAsDataUrl.call(this, blob);
    });
  });

  const imageFile = new File([new Uint8Array([137, 80, 78, 71])], "diagram.png", {
    type: "image/png",
  });
  useComposerDraftStore.getState().addImages(BOT_THREAD_REF, [
    {
      type: "image",
      id: "att-floating-test-1",
      name: "diagram.png",
      mimeType: "image/png",
      sizeBytes: imageFile.size,
      previewUrl: "blob:test-diagram",
      file: imageFile,
    },
  ]);

  await harness.editor.click();
  await userEvent.type(harness.editor, "use this screenshot{Enter}");
  await readStarted;

  const nextRunId = RunId.make("bot-run-next");
  harness.updateState({
    shell: makeBotShell({ status: "running", latestRunId: nextRunId, activeRunId: nextRunId }),
    projection: idleProjection,
  });
  releaseRead();

  await vi.waitFor(() => expect(harness.captured).toHaveLength(1));
  expect(harness.captured[0]?.dispatchMode).toBe("steer");
});

it("steers a rapid second send while the first message is still unprojected", async () => {
  const idleRaw = makeRawBotShell({ status: "completed", activeRunId: null });
  await using harness = await mountComposerTest({
    shell: presentThreadShell(ENVIRONMENT_ID, idleRaw),
    projection: makeBotProjection({ rawShell: idleRaw, runStatus: "completed" }),
  });

  await harness.editor.click();
  await userEvent.type(harness.editor, "first message{Enter}");
  await vi.waitFor(() => expect(harness.captured).toHaveLength(1));

  await harness.editor.click();
  await userEvent.type(harness.editor, "immediate follow-up{Enter}");
  await vi.waitFor(() => expect(harness.captured).toHaveLength(2));

  expect(harness.captured[0]?.dispatchMode).toBe("auto");
  expect(harness.captured[1]?.dispatchMode).toBe("steer");
});

it("keeps idle sends auto and queues when steering is unavailable (compact or stop in flight)", async () => {
  const idleRaw = makeRawBotShell({ status: "completed", activeRunId: null });
  {
    await using harness = await mountComposerTest({
      shell: presentThreadShell(ENVIRONMENT_ID, idleRaw),
      projection: makeBotProjection({ rawShell: idleRaw, runStatus: "completed" }),
    });

    await harness.editor.click();
    await userEvent.type(harness.editor, "fresh idle prompt{Enter}");

    await vi.waitFor(() => expect(harness.captured).toHaveLength(1));
    expect(harness.captured[0]?.dispatchMode).toBe("auto");
  }

  const stoppingRaw = makeRawBotShell({ status: "running", activeRunId: ACTIVE_RUN_ID });
  {
    await using harness = await mountComposerTest({
      shell: presentThreadShell(ENVIRONMENT_ID, stoppingRaw),
      projection: makeBotProjection({
        rawShell: stoppingRaw,
        runStatus: "running",
        stopRequested: true,
      }),
    });

    await harness.editor.click();
    await userEvent.type(harness.editor, "after stop{Enter}");

    await vi.waitFor(() => expect(harness.captured).toHaveLength(1));
    expect(harness.captured[0]?.dispatchMode).toBe("queue");
  }

  const compactRaw = makeRawBotShell({ status: "running", activeRunId: ACTIVE_RUN_ID });
  {
    await using harness = await mountComposerTest({
      shell: presentThreadShell(ENVIRONMENT_ID, compactRaw),
      projection: makeBotProjection({
        rawShell: compactRaw,
        runStatus: "running",
        initialText: "/compact",
      }),
    });

    await harness.editor.click();
    await userEvent.type(harness.editor, "after compact{Enter}");

    await vi.waitFor(() => expect(harness.captured).toHaveLength(1));
    expect(harness.captured[0]?.dispatchMode).toBe("queue");
  }
});

function makeBotConversationItems(
  threadRef: ScopedThreadRef,
  pairCount: number,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  const rows: OrchestrationV2ProjectedTurnItem[] = [];
  for (let i = 0; i < pairCount; i += 1) {
    const runId = RunId.make(`scroll-run-${i}`);
    const userItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`scroll-user-${i}`),
      threadId: threadRef.threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: i * 2 + 1,
      status: "completed",
      title: null,
      startedAt: AT,
      completedAt: AT,
      updatedAt: AT,
      type: "user_message",
      messageId: MessageId.make(`scroll-user-msg-${i}`),
      text: `Sample message ${i}: verifying scroll preservation with multiple lines of placeholder conversation content.`,
      attachments: [],
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "web",
    };
    const replyText = `Sample reply ${i}: placeholder bot response content to fill the scroll viewport cleanly.`;
    const replyItem: OrchestrationV2TurnItem = {
      id: TurnItemId.make(`scroll-reply-${i}`),
      threadId: threadRef.threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: i * 2 + 2,
      status: "completed",
      title: null,
      startedAt: AT,
      completedAt: AT,
      updatedAt: AT,
      type: "dynamic_tool",
      toolName: "send_message",
      input: { message: replyText, emotion: { label: "happy" as const }, final: true },
      output: { sentMessage: replyText, emotion: { label: "happy" as const }, final: true },
    };
    rows.push(
      {
        position: rows.length,
        visibility: "local",
        sourceThreadId: threadRef.threadId,
        sourceItemId: userItem.id,
        item: userItem,
      },
      {
        position: rows.length + 1,
        visibility: "local",
        sourceThreadId: threadRef.threadId,
        sourceItemId: replyItem.id,
        item: replyItem,
      },
    );
  }
  return rows;
}

function makeBotReplyRow(
  threadRef: ScopedThreadRef,
  id: string,
  ordinal: number,
  text: string,
  final: boolean,
): OrchestrationV2ProjectedTurnItem {
  const item: OrchestrationV2TurnItem = {
    id: TurnItemId.make(id),
    threadId: threadRef.threadId,
    runId: RunId.make("scroll-stream-run"),
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed",
    title: null,
    startedAt: AT,
    completedAt: AT,
    updatedAt: AT,
    type: "dynamic_tool",
    toolName: "send_message",
    input: { message: text, emotion: { label: "happy" as const }, final },
    output: { sentMessage: text, emotion: { label: "happy" as const }, final },
  };
  return {
    position: ordinal - 1,
    visibility: "local",
    sourceThreadId: threadRef.threadId,
    sourceItemId: item.id,
    item,
  };
}

function FloatingBotScrollHarness({
  threadRef,
  mounted,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly mounted: boolean;
}) {
  const editorRef = useRef<ComposerPromptEditorHandle | null>(null);
  const fadeRef = useRef(NO_FLOATING_BOT_FEED_FADE);
  const shell = useQuietThreadShell(threadRef);
  const status = shell === null ? null : resolveThreadListStatus(shell);
  const [optimistic, setOptimistic] = useState<ReadonlyArray<FloatingBotOptimisticMessage>>([]);

  return (
    <div className="flex h-80 w-96 flex-col">
      {mounted ? (
        <FloatingBotFeed
          threadRef={threadRef}
          open
          desktopPanel={false}
          keepPlace
          optimisticMessages={optimistic}
          working={status === "working" || status === "preparing"}
          onPruneOptimisticMessages={(ids) => {
            const set = new Set(ids);
            setOptimistic((current) => current.filter((item) => !set.has(item.id)));
          }}
          onExpandImage={() => {}}
          onOpenFile={() => {}}
          fadeRef={fadeRef}
          onGeometryChange={() => {}}
          onGeometryFrame={() => {}}
          dock={
            <FloatingBotComposer
              threadRef={threadRef}
              status={status}
              optimisticMessages={optimistic}
              editorRef={editorRef}
              draggable={false}
              dragHandlers={{}}
              menu={null}
              closeButton={null}
              onOptimisticMessage={(_key, message) => {
                setOptimistic((current) => [...current, message]);
              }}
              onRemoveOptimisticMessage={(_key, messageId) => {
                setOptimistic((current) => current.filter((item) => item.id !== messageId));
              }}
              onExpandImage={() => {}}
              onOpenFile={() => {}}
              onError={() => {}}
              onGeometryChange={() => {}}
            />
          }
        />
      ) : null}
    </div>
  );
}

function scrollFeedTo(scroller: HTMLElement, top: number) {
  scroller.scrollTop = top;
  scroller.dispatchEvent(new Event("scroll"));
}

it("keeps floating bot scroll position when sending and streaming while scrolled up, and follows when at bottom", async () => {
  const envId = EnvironmentId.make("env-floating-bot-scroll-test");
  const threadId = botThreadId(envId);
  const threadRef = scopeThreadRef(envId, threadId);
  useComposerDraftStore.getState().clearComposerContent(threadRef);

  const initialRows = makeBotConversationItems(threadRef, 8);
  const idleRaw = makeRawBotShell({ id: threadId, status: "completed", activeRunId: null });
  const shellAtom = Atom.make<EnvironmentThreadShell | null>(presentThreadShell(envId, idleRaw));
  const projectionAtom = Atom.make<EnvironmentThreadStructure | null>(
    makeBotProjection({ rawShell: idleRaw, runStatus: "completed" }),
  );
  const visibleItemsAtom = Atom.make<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>(initialRows);
  const historyAtom = Atom.make<ThreadHistoryMeta>(EMPTY_THREAD_HISTORY_META);

  const stack = new AsyncDisposableStack();
  stack.use(vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(projectionAtom));
  stack.use(
    vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockReturnValue(visibleItemsAtom),
  );
  stack.use(vi.spyOn(environmentThreadDetails, "historyAtom").mockReturnValue(historyAtom));
  stack.use(
    vi
      .spyOn(environmentSession, "sessionStateAtom")
      .mockReturnValue(
        AUTHENTICATED_SESSION_ATOM as ReturnType<typeof environmentSession.sessionStateAtom>,
      ),
  );
  stack.use(vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(NULL_CONFIG_ATOM));
  stack.use(vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(NULL_SETTINGS_ATOM));
  stack.use(
    vi.spyOn(startComposerTurn, "run").mockImplementation(() => Effect.succeed({ sequence: 1 })),
  );

  const registry = createComposerRegistry();
  stack.defer(() => registry.dispose());

  const screen = await render(
    <RegistryContext value={registry}>
      <FloatingBotScrollHarness threadRef={threadRef} mounted />
    </RegistryContext>,
  );
  stack.use(screen);

  try {
    const getScroller = () => {
      const node = screen.container.querySelector<HTMLElement>('[data-slot="floating-bot-feed"]');
      if (node === null) throw new Error("expected floating-bot-feed scroller");
      return node;
    };

    await vi.waitFor(() => {
      const scroller = getScroller();
      expect(scroller.scrollHeight - scroller.clientHeight).toBeGreaterThan(200);
      expect(
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      ).toBeLessThanOrEqual(2);
    });

    const scroller = getScroller();
    scrollFeedTo(scroller, 40);
    const latestButton = page.getByRole("button", { name: "Latest" });
    await expect.element(latestButton).toBeVisible();

    const editor = page.getByRole("textbox", { name: "Message Bot" });
    await editor.click();
    await userEvent.type(editor, "sent while reading older bubbles{Enter}");

    await expect.element(page.getByText("sent while reading older bubbles")).toBeInTheDocument();
    expect(Math.abs(scroller.scrollTop - 40)).toBeLessThanOrEqual(1);
    await expect.element(latestButton).toBeVisible();

    // Streaming reply growth while scrolled up must not pull the viewport down.
    registry.set(
      shellAtom,
      presentThreadShell(envId, makeRawBotShell({ id: threadId, status: "running" })),
    );
    const firstReplyRow = makeBotReplyRow(
      threadRef,
      "stream-reply-1",
      initialRows.length + 1,
      "First streamed paragraph while the reader stays scrolled up.",
      false,
    );
    registry.set(visibleItemsAtom, [...initialRows, firstReplyRow]);
    await expect
      .element(page.getByText("First streamed paragraph while the reader stays scrolled up."))
      .toBeInTheDocument();
    expect(Math.abs(scroller.scrollTop - 40)).toBeLessThanOrEqual(1);

    registry.set(visibleItemsAtom, [
      ...initialRows,
      makeBotReplyRow(
        threadRef,
        "stream-reply-1",
        initialRows.length + 1,
        "First streamed paragraph while the reader stays scrolled up.\n\nSecond streamed paragraph with extra height that grows the bubble.",
        false,
      ),
      makeBotReplyRow(
        threadRef,
        "stream-reply-2",
        initialRows.length + 2,
        "Final reply completing the run below the scrolled viewport.",
        true,
      ),
    ]);
    registry.set(shellAtom, presentThreadShell(envId, idleRaw));
    await expect
      .element(page.getByText("Final reply completing the run below the scrolled viewport."))
      .toBeInTheDocument();
    expect(Math.abs(scroller.scrollTop - 40)).toBeLessThanOrEqual(1);
    await expect.element(latestButton).toBeVisible();

    // Closing and reopening keeps the scrolled-up reading place instead of jumping to bottom.
    await screen.rerender(
      <RegistryContext value={registry}>
        <FloatingBotScrollHarness threadRef={threadRef} mounted={false} />
      </RegistryContext>,
    );
    await screen.rerender(
      <RegistryContext value={registry}>
        <FloatingBotScrollHarness threadRef={threadRef} mounted />
      </RegistryContext>,
    );
    await vi.waitFor(() => {
      const reopened = getScroller();
      expect(Math.abs(reopened.scrollTop - 40)).toBeLessThanOrEqual(2);
    });
    await expect.element(latestButton).toBeVisible();

    // Clicking Latest returns to the bottom, after which new sends follow automatically.
    await latestButton.click();
    await vi.waitFor(() => {
      const reopened = getScroller();
      expect(
        reopened.scrollHeight - reopened.scrollTop - reopened.clientHeight,
      ).toBeLessThanOrEqual(2);
    });
    await expect.element(latestButton).not.toBeInTheDocument();

    const reopenedEditor = page.getByRole("textbox", { name: "Message Bot" });
    await reopenedEditor.click();
    await userEvent.type(reopenedEditor, "sent while already at bottom{Enter}");
    await expect.element(page.getByText("sent while already at bottom")).toBeInTheDocument();
    await vi.waitFor(() => {
      const reopened = getScroller();
      expect(
        reopened.scrollHeight - reopened.scrollTop - reopened.clientHeight,
      ).toBeLessThanOrEqual(2);
    });
  } finally {
    await stack.disposeAsync();
  }
});

it("keeps BotCleanFeed scroll position when sending or queueing while scrolled up, and follows when at bottom", async () => {
  const envId = EnvironmentId.make("env-bot-clean-feed-scroll-test");
  const threadId = botThreadId(envId);
  const threadRef = scopeThreadRef(envId, threadId);
  const threadKey = scopedThreadKey(threadRef);

  const initialRows = makeBotConversationItems(threadRef, 8);
  const idleRaw = makeRawBotShell({ id: threadId, status: "completed", activeRunId: null });
  const shellAtom = Atom.make<EnvironmentThreadShell | null>(presentThreadShell(envId, idleRaw));
  const projectionAtom = Atom.make<EnvironmentThreadStructure | null>(
    makeBotProjection({ rawShell: idleRaw, runStatus: "completed" }),
  );
  const visibleItemsAtom = Atom.make<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>(initialRows);
  const historyAtom = Atom.make<ThreadHistoryMeta>(EMPTY_THREAD_HISTORY_META);

  const stack = new AsyncDisposableStack();
  stack.use(vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(projectionAtom));
  stack.use(
    vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockReturnValue(visibleItemsAtom),
  );
  stack.use(vi.spyOn(environmentThreadDetails, "historyAtom").mockReturnValue(historyAtom));
  stack.use(vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(NULL_CONFIG_ATOM));
  stack.use(vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(NULL_SETTINGS_ATOM));

  const registry = createComposerRegistry();
  stack.defer(() => registry.dispose());

  const noop = () => {};
  const listRef = { current: null };
  const makeCleanFeedElement = (
    optimisticMessages: ReadonlyArray<ChatMessage>,
    options: { readonly isWorking?: boolean; readonly queuedText?: string } = {},
  ) => (
    <RegistryContext value={registry}>
      <div className="flex h-80 w-96 flex-col">
        <BotCleanFeed
          threadDetailRef={threadRef}
          entriesInput={{
            optimisticMessages,
          }}
          draftEntries={null}
          activeThreadKey={threadKey}
          syncing={false}
          detailLoading={false}
          isWorking={options.isWorking ?? false}
          listRef={listRef}
          latestRun={null}
          turnDiffSummaries={[]}
          routeThreadKey={threadKey}
          onOpenThread={noop}
          supportsConversationRollback={false}
          onRevertToTurnCount={noop}
          isRevertingCheckpoint={false}
          onImageExpand={noop}
          activeThreadEnvironmentId={envId}
          markdownCwd={undefined}
          resolvedTheme="light"
          timestampFormat="24-hour"
          workspaceRoot={undefined}
          runs={[]}
          anchorMessageId={null}
          onAnchorReady={noop}
          onAnchorSizeChanged={noop}
          contentInsetEndAdjustment={64}
          onIsAtEndChange={noop}
          liveFollowEnabled
          emptyPlaceholderInset={64}
          footer={
            options.queuedText === undefined ? null : (
              <div data-testid="queued-turn" className="py-4">
                {options.queuedText}
              </div>
            )
          }
        />
      </div>
    </RegistryContext>
  );

  const screen = await render(makeCleanFeedElement([]));
  stack.use(screen);

  try {
    const getScroller = () => {
      const node = screen.container.querySelector<HTMLElement>('[data-slot="floating-bot-feed"]');
      if (node === null) throw new Error("expected floating-bot-feed scroller");
      return node;
    };

    await vi.waitFor(() => {
      const scroller = getScroller();
      expect(scroller.scrollHeight - scroller.clientHeight).toBeGreaterThan(200);
      expect(
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      ).toBeLessThanOrEqual(2);
    });

    const scroller = getScroller();
    scrollFeedTo(scroller, 40);
    const latestButton = page.getByRole("button", { name: "Latest" });
    await expect.element(latestButton).toBeVisible();

    const sentWhileUp: ChatMessage = {
      id: MessageId.make("pane-sent-while-up"),
      role: "user",
      text: "pane message sent while scrolled up",
      runId: null,
      createdAt: "2026-12-20T07:05:00.000Z",
      updatedAt: "2026-12-20T07:05:00.000Z",
      streaming: false,
    };
    await screen.rerender(makeCleanFeedElement([sentWhileUp], { isWorking: true }));
    await expect.element(page.getByText("pane message sent while scrolled up")).toBeInTheDocument();
    expect(Math.abs(scroller.scrollTop - 40)).toBeLessThanOrEqual(1);
    await expect.element(latestButton).toBeVisible();

    const queuedWhileUp: ChatMessage = {
      id: MessageId.make("pane-queued-while-up"),
      role: "user",
      text: "pane queued message while scrolled up",
      runId: null,
      inputIntent: "queued_turn",
      createdAt: "2026-12-20T07:05:05.000Z",
      updatedAt: "2026-12-20T07:05:05.000Z",
      streaming: false,
    };
    await screen.rerender(
      makeCleanFeedElement([sentWhileUp, queuedWhileUp], {
        isWorking: true,
        queuedText: "Queued follow-up",
      }),
    );
    await expect.element(page.getByText("Queued follow-up")).toBeInTheDocument();
    expect(Math.abs(scroller.scrollTop - 40)).toBeLessThanOrEqual(1);

    registry.set(visibleItemsAtom, [
      ...initialRows,
      makeBotReplyRow(
        threadRef,
        "pane-stream-reply",
        initialRows.length + 1,
        "Bot reply streaming into pane while scrolled up.",
        true,
      ),
    ]);
    await expect
      .element(page.getByText("Bot reply streaming into pane while scrolled up."))
      .toBeInTheDocument();
    expect(Math.abs(scroller.scrollTop - 40)).toBeLessThanOrEqual(1);
    await expect.element(latestButton).toBeVisible();

    // Clicking Latest jumps to the bottom, and sends while already at bottom follow automatically.
    await latestButton.click();
    await vi.waitFor(() => {
      expect(
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      ).toBeLessThanOrEqual(2);
    });
    await expect.element(latestButton).not.toBeInTheDocument();

    const sentAtBottom: ChatMessage = {
      id: MessageId.make("pane-sent-at-bottom"),
      role: "user",
      text: "pane message sent at bottom",
      runId: null,
      createdAt: "2026-12-20T07:06:00.000Z",
      updatedAt: "2026-12-20T07:06:00.000Z",
      streaming: false,
    };
    await screen.rerender(makeCleanFeedElement([sentWhileUp, sentAtBottom]));
    await expect.element(page.getByText("pane message sent at bottom")).toBeInTheDocument();
    await vi.waitFor(() => {
      expect(
        scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
      ).toBeLessThanOrEqual(2);
    });
  } finally {
    await stack.disposeAsync();
  }
});

it("closes only the focused desktop floating bot window on Cmd/Ctrl+W while typing, using the X-button close path", async () => {
  const idleRaw = makeRawBotShell({ status: "completed", activeRunId: null });
  const shellAtom = Atom.make<EnvironmentThreadShell | null>(
    presentThreadShell(ENVIRONMENT_ID, idleRaw),
  );
  const projectionAtom = Atom.make<EnvironmentThreadStructure | null>(
    makeBotProjection({ rawShell: idleRaw, runStatus: "completed" }),
  );
  const visibleItemsAtom = Atom.make<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>(
    makeBotConversationItems(BOT_THREAD_REF, 1),
  );
  const historyAtom = Atom.make<ThreadHistoryMeta>(EMPTY_THREAD_HISTORY_META);
  const nullSyncStatusAtom = Atom.make(null);

  const hideFloatingBot = vi.fn(() => Promise.resolve());
  const setFloatingBotFrame = vi.fn();
  const setFloatingBotIgnoreMouseEvents = vi.fn();

  await using stack = new AsyncDisposableStack();
  stack.use(
    stubGlobal("desktopBridge", {
      getClientSettings: () => Promise.resolve(null),
      getSystemLocale: () => "en-US",
      getLocalEnvironmentEnabled: () => false,
      getLocalEnvironmentBootstraps: () => [],
      hideFloatingBot,
      setFloatingBotFrame,
      setFloatingBotIgnoreMouseEvents,
    }),
  );
  stack.use(vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(projectionAtom));
  stack.use(
    vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockReturnValue(visibleItemsAtom),
  );
  stack.use(vi.spyOn(environmentThreadDetails, "historyAtom").mockReturnValue(historyAtom));
  stack.use(
    vi
      .spyOn(environmentSession, "sessionStateAtom")
      .mockReturnValue(
        AUTHENTICATED_SESSION_ATOM as ReturnType<typeof environmentSession.sessionStateAtom>,
      ),
  );
  stack.use(vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(NULL_CONFIG_ATOM));
  stack.use(vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(NULL_SETTINGS_ATOM));
  stack.use(vi.spyOn(botSync, "statusValueAtom").mockReturnValue(nullSyncStatusAtom as never));

  const registry = AtomRegistry.make({
    initialValues: [
      Atom.initialValue(providersByEnvironmentIgnoringCheckedAtAtom, new Map()),
      Atom.initialValue(primaryServerKeybindingsAtom, []),
      Atom.initialValue(botTargetAtom, {
        environmentId: ENVIRONMENT_ID,
        threadId: BOT_THREAD_ID,
      }),
      Atom.initialValue(botEnvironmentIdsAtom, [ENVIRONMENT_ID]),
      Atom.initialValue(botWorkspaceRootAtom(ENVIRONMENT_ID), "/bot"),
    ],
  });
  registry.mount(providersByEnvironmentIgnoringCheckedAtAtom);
  registry.mount(primaryServerKeybindingsAtom);
  registry.mount(botTargetAtom);
  registry.mount(botEnvironmentIdsAtom);
  registry.mount(botWorkspaceRootAtom(ENVIRONMENT_ID));
  stack.defer(() => registry.dispose());

  const iframe = document.createElement("iframe");
  iframe.setAttribute("data-testid", "floating-bot-frame");
  iframe.style.width = "480px";
  iframe.style.height = "400px";
  document.body.append(iframe);
  stack.defer(() => iframe.remove());
  const childWindow = iframe.contentWindow;
  if (childWindow === null) throw new Error("Expected iframe contentWindow for floating bot test");
  Object.defineProperties(childWindow.document, {
    createElement: { value: document.createElement.bind(document) },
    createElementNS: { value: document.createElementNS.bind(document) },
    createTextNode: { value: document.createTextNode.bind(document) },
    createComment: { value: document.createComment.bind(document) },
    createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
  });
  const box = document.createElement("div");
  box.style.cssText = "position:fixed;inset:0;width:480px;height:400px;overflow:hidden;";
  const root = document.createElement("div");
  root.style.cssText = "position:relative;width:100%;height:100%;";
  const popups = document.createElement("div");
  box.append(root, popups);
  childWindow.document.body.append(box);
  const surface: FloatingBotSurface = {
    name: "t3-floating-bot:test",
    window: childWindow,
    box,
    root,
    popups,
    stopMirroringStyles: () => {},
  };

  stack.defer(() => {
    useFloatingBotStore.setState({
      open: false,
      mounted: false,
      surface: null,
      expanded: false,
      composerOnly: false,
      workOpen: false,
      workAutoWidened: false,
      workAutoHeightened: false,
      stash: null,
    });
    useComposerDraftStore.getState().clearComposerContent(BOT_THREAD_REF);
  });

  useComposerDraftStore.getState().clearComposerContent(BOT_THREAD_REF);
  useFloatingBotStore.setState({
    open: true,
    mounted: true,
    expanded: true,
    composerOnly: false,
    workOpen: false,
    workAutoWidened: false,
    workAutoHeightened: false,
    surface,
    stash: null,
  });

  await using _screen = await render(
    <RegistryContext value={registry}>
      <FloatingBotHost />
    </RegistryContext>,
    { router: "/" },
  );

  const editor = await vi.waitFor(() => {
    const node = childWindow.document.querySelector<HTMLElement>(
      '[role="textbox"][contenteditable="true"]',
    );
    expect(node).not.toBeNull();
    return node!;
  });
  const frameEditor = page
    .frameLocator(page.getByTestId("floating-bot-frame"))
    .getByRole("textbox", { name: "Message Bot" });
  await frameEditor.click();
  await userEvent.type(frameEditor, "draft before close");
  await vi.waitFor(() => {
    expect(useComposerDraftStore.getState().getComposerDraft(BOT_THREAD_REF)?.prompt).toBe(
      "draft before close",
    );
  });

  const isMac = isMacPlatform(childWindow.navigator.platform);
  const closeMod = isMac ? { metaKey: true, ctrlKey: false } : { metaKey: false, ctrlKey: true };
  const wrongMod = isMac ? { metaKey: false, ctrlKey: true } : { metaKey: true, ctrlKey: false };

  // Main window Cmd/Ctrl+W must stay untouched while the floating bot is open.
  const mainWindowEvent = new KeyboardEvent("keydown", {
    key: "w",
    code: "KeyW",
    ...closeMod,
    bubbles: true,
    cancelable: true,
  });
  window.dispatchEvent(mainWindowEvent);
  expect(mainWindowEvent.defaultPrevented).toBe(false);
  expect(useFloatingBotStore.getState().open).toBe(true);
  expect(hideFloatingBot).not.toHaveBeenCalled();

  const ChildKeyboardEvent = (childWindow as Window & typeof globalThis).KeyboardEvent;

  // Wrong-platform modifier inside the floating bot composer must not close it.
  const wrongModEvent = new ChildKeyboardEvent("keydown", {
    key: "w",
    code: "KeyW",
    ...wrongMod,
    bubbles: true,
    cancelable: true,
  });
  editor.dispatchEvent(wrongModEvent);
  expect(wrongModEvent.defaultPrevented).toBe(false);
  expect(useFloatingBotStore.getState().open).toBe(true);

  // Cmd+W (macOS) / Ctrl+W (Windows/Linux) while typing in the composer closes via the X-button path.
  const closeEvent = new ChildKeyboardEvent("keydown", {
    key: "w",
    code: "KeyW",
    ...closeMod,
    bubbles: true,
    cancelable: true,
  });
  editor.dispatchEvent(closeEvent);
  expect(closeEvent.defaultPrevented).toBe(true);
  expect(useFloatingBotStore.getState().open).toBe(false);

  // Close spring settles to hideFloatingBot + markFloatingBotClosed while preserving draft & expanded state.
  await vi.waitFor(() => {
    expect(hideFloatingBot).toHaveBeenCalled();
    expect(useFloatingBotStore.getState().mounted).toBe(false);
  });
  expect(useComposerDraftStore.getState().getComposerDraft(BOT_THREAD_REF)?.prompt).toBe(
    "draft before close",
  );
  expect(useFloatingBotStore.getState().expanded).toBe(true);
});

it("keeps emotion dot buttons out of bot bubble body width while preserving inspector toggle across pane and floating surfaces", async () => {
  const envId = EnvironmentId.make("env-bot-emotion-bubble-layout");
  const threadId = botThreadId(envId);
  const threadRef = scopeThreadRef(envId, threadId);
  const threadKey = scopedThreadKey(threadRef);
  const run1 = RunId.make("emotion-layout-run-1");
  const run2 = RunId.make("emotion-layout-run-2");
  const run3 = RunId.make("emotion-layout-run-3");
  const settledTurnId = "emotion-layout-turn-3" as OrchestrationV2TurnItem["providerTurnId"];

  const makeUserRow = (
    position: number,
    runId: RunId,
    id: string,
    text: string,
  ): OrchestrationV2ProjectedTurnItem => {
    const item: OrchestrationV2TurnItem = {
      id: TurnItemId.make(id),
      threadId,
      runId,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: position + 1,
      status: "completed",
      title: null,
      startedAt: AT,
      completedAt: AT,
      updatedAt: AT,
      type: "user_message",
      messageId: MessageId.make(`${id}-msg`),
      text,
      attachments: [],
      inputIntent: "turn_start",
      createdBy: "user",
      creationSource: "web",
    };
    return {
      position,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: item.id,
      item,
    };
  };

  const settledReplyText =
    "All set on mbp-m4. The server restarted cleanly and every health check is green across the pool.";
  const rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem> = [
    makeUserRow(0, run1, "el-user-1", "Show plain assistant message"),
    {
      position: 1,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("el-plain-assistant"),
      item: {
        id: TurnItemId.make("el-plain-assistant"),
        threadId,
        runId: run1,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: AT,
        completedAt: AT,
        updatedAt: AT,
        type: "assistant_message",
        messageId: MessageId.make("el-plain-assistant-msg"),
        text: "Plain assistant reply without send_message metadata for left-edge alignment baseline.",
        streaming: false,
      },
    },
    makeUserRow(2, run2, "el-user-2", "Check port 54551"),
    {
      position: 3,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("el-update-concerned"),
      item: {
        id: TurnItemId.make("el-update-concerned"),
        threadId,
        runId: run2,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 4,
        status: "completed",
        title: null,
        startedAt: AT,
        completedAt: AT,
        updatedAt: AT,
        type: "dynamic_tool",
        toolName: "send_message",
        input: {
          message: "Checking port 54551 and recent worker logs now.",
          emotion: { label: "concerned" as const },
          final: false,
        },
        output: {
          sentMessage: "Checking port 54551 and recent worker logs now.",
          emotion: { label: "concerned" as const },
          final: false,
        },
      },
    },
    {
      position: 4,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("el-final-apologetic"),
      item: {
        id: TurnItemId.make("el-final-apologetic"),
        threadId,
        runId: run2,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 5,
        status: "completed",
        title: null,
        startedAt: AT,
        completedAt: AT,
        updatedAt: AT,
        type: "dynamic_tool",
        toolName: "send_message",
        input: {
          message: "Sorry, failed.",
          emotion: { label: "apologetic" as const },
          final: true,
        },
        output: {
          sentMessage: "Sorry, failed.",
          emotion: { label: "apologetic" as const },
          final: true,
        },
      },
    },
    makeUserRow(5, run3, "el-user-3", "Retry restart"),
    {
      position: 6,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("el-settled-sent"),
      item: {
        id: TurnItemId.make("el-settled-sent"),
        threadId,
        runId: run3,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: settledTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 7,
        status: "completed",
        title: null,
        startedAt: AT,
        completedAt: AT,
        updatedAt: AT,
        type: "dynamic_tool",
        toolName: "send_message",
        input: {
          message: settledReplyText,
          emotion: { label: "happy" as const },
          final: true,
        },
        output: {
          sentMessage: settledReplyText,
          emotion: { label: "happy" as const },
          final: true,
        },
      },
    },
    {
      position: 7,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make("el-settled-assistant"),
      item: {
        id: TurnItemId.make("el-settled-assistant"),
        threadId,
        runId: run3,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: settledTurnId,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 8,
        status: "completed",
        title: null,
        startedAt: AT,
        completedAt: AT,
        updatedAt: AT,
        type: "assistant_message",
        messageId: MessageId.make("el-settled-assistant-msg"),
        text: settledReplyText,
        streaming: false,
      },
    },
  ];

  const idleRaw = makeRawBotShell({ id: threadId, status: "completed", activeRunId: null });
  const shellAtom = Atom.make<EnvironmentThreadShell | null>(presentThreadShell(envId, idleRaw));
  const projectionAtom = Atom.make<EnvironmentThreadStructure | null>(
    makeBotProjection({ rawShell: idleRaw, runStatus: "completed" }),
  );
  const visibleItemsAtom = Atom.make<ReadonlyArray<OrchestrationV2ProjectedTurnItem>>(rows);
  const historyAtom = Atom.make<ThreadHistoryMeta>(EMPTY_THREAD_HISTORY_META);

  await using stack = new AsyncDisposableStack();
  stack.use(vi.spyOn(environmentThreadShells, "quietThreadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadShells, "threadShellAtom").mockReturnValue(shellAtom));
  stack.use(vi.spyOn(environmentThreadDetails, "quietThreadAtom").mockReturnValue(projectionAtom));
  stack.use(
    vi
      .spyOn(environmentThreadDetails, "timelineVisibleTurnItemsAtom")
      .mockReturnValue(visibleItemsAtom),
  );
  stack.use(vi.spyOn(environmentThreadDetails, "historyAtom").mockReturnValue(historyAtom));
  stack.use(vi.spyOn(serverEnvironment, "configValueAtom").mockReturnValue(NULL_CONFIG_ATOM));
  stack.use(vi.spyOn(serverEnvironment, "settingsValueAtom").mockReturnValue(NULL_SETTINGS_ATOM));

  const registry = createComposerRegistry();
  stack.defer(() => registry.dispose());

  const noop = () => {};
  const listRef = { current: null };
  const fadeRef = { current: NO_FLOATING_BOT_FEED_FADE };

  await page.viewport(960, 620);
  await using screen = await render(
    <RegistryContext value={registry}>
      <div className="flex gap-6 bg-background p-4">
        <div
          data-testid="surface-pane"
          className="flex h-[540px] w-[520px] flex-col border border-border bg-background"
        >
          <BotCleanFeed
            threadDetailRef={threadRef}
            entriesInput={{ optimisticMessages: [] }}
            draftEntries={null}
            activeThreadKey={threadKey}
            syncing={false}
            detailLoading={false}
            isWorking={false}
            listRef={listRef}
            latestRun={null}
            turnDiffSummaries={[]}
            routeThreadKey={threadKey}
            onOpenThread={noop}
            supportsConversationRollback={false}
            onRevertToTurnCount={noop}
            isRevertingCheckpoint={false}
            onImageExpand={noop}
            activeThreadEnvironmentId={envId}
            markdownCwd={undefined}
            resolvedTheme="light"
            timestampFormat="24-hour"
            workspaceRoot={undefined}
            runs={[]}
            anchorMessageId={null}
            onAnchorReady={noop}
            onAnchorSizeChanged={noop}
            contentInsetEndAdjustment={0}
            onIsAtEndChange={noop}
            liveFollowEnabled
            emptyPlaceholderInset={0}
          />
        </div>
        <div
          data-testid="surface-floating"
          className="flex h-[540px] w-[360px] flex-col rounded-2xl border border-border bg-muted/40 p-3"
        >
          <FloatingBotFeed
            threadRef={threadRef}
            open
            desktopPanel={false}
            optimisticMessages={[]}
            working={false}
            onPruneOptimisticMessages={noop}
            onExpandImage={noop}
            onOpenFile={noop}
            fadeRef={fadeRef}
            onGeometryChange={noop}
            onGeometryFrame={noop}
          />
        </div>
      </div>
    </RegistryContext>,
  );

  const rectsOverlap = (a: DOMRect, b: DOMRect) =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > 0.5 &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 0.5;

  for (const surfaceId of ["surface-pane", "surface-floating"] as const) {
    const surface = screen.container.querySelector<HTMLElement>(`[data-testid="${surfaceId}"]`)!;
    const bubbles = await vi.waitFor(() => {
      const found = [
        ...surface.querySelectorAll<HTMLElement>('[data-slot="floating-bot-assistant-bubble"]'),
      ];
      expect(found).toHaveLength(4);
      return found;
    });

    // 1. Plain assistant bubble has no emotion dot.
    expect(bubbles[0]!.querySelector('[data-slot="bot-emotion-dot"]')).toBeNull();
    const plainBubbleRect = bubbles[0]!.getBoundingClientRect();
    const plainBodyRect = bubbles[0]!
      .querySelector<HTMLElement>(".chat-markdown")!
      .getBoundingClientRect();
    const expectedLeftInset = plainBodyRect.left - plainBubbleRect.left;

    // 2. Every bubble with botMessage keeps the exact same left inset as the plain assistant bubble
    //    and places the dot without overlapping either the message body or the copy button.
    const expectedDots = [
      { index: 1, emotion: "concerned", finalText: "final: false" },
      { index: 2, emotion: "apologetic", finalText: "final: true" },
      { index: 3, emotion: "happy", finalText: "final: true" },
    ] as const;

    for (const { index, emotion, finalText } of expectedDots) {
      const bubble = bubbles[index]!;
      const dot = bubble.querySelector<HTMLButtonElement>('[data-slot="bot-emotion-dot"]');
      expect(dot).not.toBeNull();
      expect(dot!.dataset.botEmotion).toBe(emotion);
      expect(dot!.getAttribute("aria-label")).toContain(emotion);
      expect(dot!.getAttribute("aria-expanded")).toBe("false");

      const bubbleRect = bubble.getBoundingClientRect();
      const bodyEl = bubble.querySelector<HTMLElement>(".chat-markdown")!;
      const bodyRect = bodyEl.getBoundingClientRect();
      const dotRect = dot!.getBoundingClientRect();
      const copyButton = bubble.querySelector<HTMLButtonElement>(
        'button[aria-label="Copy message"]',
      )!;
      const copyRect = copyButton.getBoundingClientRect();

      expect(Math.abs(bodyRect.left - bubbleRect.left - expectedLeftInset)).toBeLessThanOrEqual(1);
      expect(rectsOverlap(dotRect, bodyRect)).toBe(false);
      expect(rectsOverlap(dotRect, copyRect)).toBe(false);

      // Mid-turn update keeps muted body treatment while keeping dot accessible.
      if (index === 1) {
        expect(bodyEl.parentElement?.className).toContain("opacity-80");
      }

      // Clicking opens the inspector without stretching the bubble or shifting the dot button.
      await userEvent.click(dot!);
      await vi.waitFor(() => {
        expect(dot!.getAttribute("aria-expanded")).toBe("true");
        const inspectors = surface.querySelectorAll('[data-slot="bot-emotion-inspector"]');
        expect(inspectors).toHaveLength(1);
        expect(inspectors[0]!.textContent).toContain("send_message");
        expect(inspectors[0]!.textContent).toContain(`emotion: ${emotion}`);
        expect(inspectors[0]!.textContent).toContain(finalText);
      });

      const bubbleRectAfter = bubble.getBoundingClientRect();
      const dotRectAfter = dot!.getBoundingClientRect();
      expect(Math.abs(bubbleRectAfter.width - bubbleRect.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(dotRectAfter.left - dotRect.left)).toBeLessThanOrEqual(1);

      // Keyboard toggle closes the inspector from the focused dot button.
      await userEvent.keyboard("{Enter}");
      await vi.waitFor(() => {
        expect(dot!.getAttribute("aria-expanded")).toBe("false");
        expect(surface.querySelectorAll('[data-slot="bot-emotion-inspector"]')).toHaveLength(0);
      });
    }
  }
});
