import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentThreadShell,
  EnvironmentThreadStructure,
  ThreadStructure,
} from "@t3tools/client-runtime/state/models";
import { presentThreadShell } from "@t3tools/client-runtime/state/shell";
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
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ThreadShell,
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
import { useQuietThreadShell } from "~/state/entities";
import { providersByEnvironmentIgnoringCheckedAtAtom, serverEnvironment } from "~/state/server";
import { environmentSession } from "~/state/session";
import {
  environmentThreadDetails,
  environmentThreadShells,
  startComposerTurn,
} from "~/state/threads";
import { render } from "../../../test/render";
import type { ComposerPromptEditorHandle } from "../ComposerPromptEditorTiptap";
import { FloatingBotComposer } from "./FloatingBotComposer";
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
