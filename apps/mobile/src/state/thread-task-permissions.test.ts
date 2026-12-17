import { AuthOrchestrationOperateScope } from "@t2code/contracts/auth";
import { EnvironmentId, MessageId, ProjectId, RunId, RuntimeRequestId, ThreadId, TurnItemId } from "@t2code/contracts/baseSchemas";
import type { OrchestrationMessageContext } from "@t2code/contracts/composerContext";
import type { ModelSelection } from "@t2code/contracts/modelSelection";
import type { OrchestrationV2ThreadProjection } from "@t2code/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t2code/contracts/providerInstance";
import type { RuntimeMode } from "@t2code/contracts/providerPolicy";
import type { ServerConfig } from "@t2code/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t2code/contracts/settings";
import { AuthOrchestrationOperateScope, DEFAULT_SERVER_SETTINGS, EnvironmentId, MessageId, ProjectId, ProviderDriverKind, ProviderInstanceId, RunId, RuntimeRequestId, ThreadId, TurnItemId, type ModelSelection, type OrchestrationMessageContext, type OrchestrationV2ThreadProjection, type RuntimeMode, type ServerConfig, type ComposerContextDraft } from "@t2code/contracts";
import { v2Now, v2Projection } from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import type { DraftComposerImageAttachment } from "../lib/composerImages";
import type { QueuedRunEdit } from "./queued-run-edit";
import * as DateTime from "effect/DateTime";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type { PendingThreadRequests } from "@t2code/client-runtime/state/thread-requests";
import { sendApprovalFeedback } from "@t2code/client-runtime/state/thread-requests";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { useThreadComposerState } from "./use-thread-composer-state";
import { useSelectedThreadRequests } from "./use-selected-thread-requests";
import { appAtomRegistry } from "./atom-registry";
import { questionAttachmentDraftKey, questionAttachmentPreparationAtom } from "./question-attachments";
import { appendComposerDraftText, composerDraftsAtom } from "./use-composer-drafts";
import { makeThreadRequestsResolvedAnnouncer } from "@t2code/client-runtime/state/thread-requests";
import { Alert } from "react-native";

const state = vi.hoisted(() => ({
  grantedEnvironments: new Set<string>(),
  connectionState: "connected",
  draft: {
    text: "Keep my draft",
    attachments: [] as DraftComposerImageAttachment[],
    context: undefined as OrchestrationMessageContext | undefined,
    modelSelection: undefined as ModelSelection | undefined,
    runtimeMode: undefined as RuntimeMode | undefined,
    contextDraft: undefined as ComposerContextDraft | undefined,
  },
  serverConfig: null as ServerConfig | null,
  projection: null as OrchestrationV2ThreadProjection | null,
  pendingRequests: { approvals: [], userInputs: [] } as PendingThreadRequests,
  enqueue: vi.fn(async () => undefined),
  queuedEdit: null as QueuedRunEdit | null,
  editQueuedRun: vi.fn(),
  freshPending: false,
  compactModel: null as string | null,
  compactDueAt: "",
  setFreshPending: vi.fn(),
  capture: vi.fn(),
  alert: vi.fn(),
  clearDraft: vi.fn(),
  appendAttachments: vi.fn(),
  mergeDraft: vi.fn(),
  fileHolds: [] as string[],
  questionDrafts: {} as Record<
    string,
    { text: string; attachments: DraftComposerImageAttachment[] }
  >,
  approve: vi.fn(),
  answer: vi.fn(),
  dismiss: vi.fn(),
  feedback: vi.fn(),
  updateSettings: vi.fn(),
  question: {
    id: "language",
    header: "Language",
    question: "Which language?",
    options: [{ label: "TypeScript", description: "Use the existing code" }],
    multiSelect: false,
  },
  thread: {
    id: "thread",
    environmentId: "secondary",
    lineage: { rootThreadId: "thread", parentThreadId: null, relationshipToParent: null },
    projectId: "project",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    activeProviderThreadId: "provider-thread",
    runtime: null,
    latestRun: null as unknown,
  },
}));

vi.mock("react", () => ({
  useCallback: <A>(callback: A) => callback,
  useEffect: () => {},
  useLayoutEffect: () => {},
  useRef: <A>(current: A) => ({ current }),
  useMemo: <A>(factory: () => A) => factory(),
  useState: <A>(initial: A | (() => A)) => [
    typeof initial === "function" ? (initial as () => A)() : initial,
    vi.fn(),
  ],
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "uuid" }));
vi.mock("gt-react-native", async (importOriginal) => {
  const gt = await importOriginal<typeof import("gt-react-native")>();
  // The testing entry renders the English source with no provider and no React.
  const sourceGT = await gt.getGT();
  return {
    ...gt,
    useGT: () => sourceGT,
    useLocale: () => "en",
    useMessages: () => gt.mSource,
  };
});
vi.mock("@t2code/client-runtime/state/context-window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t2code/client-runtime/state/context-window")>()),
  compactBeforeSendTokens: (input: { readonly selection: ModelSelection; readonly now: string }) =>
    input.selection.model === state.compactModel && input.now >= state.compactDueAt
      ? 248_000
      : null,
}));
vi.mock("../lib/clock", () => ({ useNowMinuteMs: () => 0 }));
vi.mock("../lib/attachmentUpload", async () => {
  const { Effect } = await import("effect");
  return {
    prepareTurnAttachments: vi.fn(
      (input: { readonly attachments: ReadonlyArray<{ readonly id: string }> }) =>
        Effect.succeed({
          status: "ready",
          attachments: input.attachments.map((attachment) => ({
            type: "image",
            id: `uploaded-${attachment.id}`,
            name: "shot.png",
            mimeType: "image/png",
            sizeBytes: 1,
          })),
        }),
    ),
  };
});
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../lib/composerAttachmentPreviewRetention", () => ({
  retainComposerAttachmentFileForPreview: (attachment: { readonly fileUri: string }) => {
    state.fileHolds.push(attachment.fileUri);
    return () => {
      state.fileHolds.splice(state.fileHolds.indexOf(attachment.fileUri), 1);
    };
  },
}));
vi.mock("./queued-run-edit", async () => ({
  ...(await import("./queued-edit-draft-key")),
  useQueuedRunEdit: () => null,
  getQueuedRunEdit: () => state.queuedEdit,
  keptQueuedEditAttachments: () => [],
  startQueuedRunEditSave: () => () => true,
  resolveQueuedEditPayload: () => ({ attachments: [] }),
}));
vi.mock("./preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.success({})) };
});
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("@effect/atom-react", async () => {
  const { appAtomRegistry } = await import("./atom-registry");
  return { useAtomValue: <A>(atom: Atom.Atom<A>) => appAtomRegistry.get(atom) };
});
vi.mock("./entities", () => ({ useEnvironmentServerConfig: () => null }));
vi.mock("./orchestration", () => ({ orchestrationEnvironment: {} }));
vi.mock("./query", () => ({ useEnvironmentQuery: () => ({ data: undefined }) }));
vi.mock("./session", () => ({
  readEnvironmentScope: (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.grantedEnvironments.has(environmentId),
}));
vi.mock("./use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: state.thread,
    selectedThreadCreation: null,
    selectedEnvironmentRuntime: {
      connectionState: state.connectionState,
      serverConfig: state.serverConfig,
    },
  }),
}));
vi.mock("./use-thread-detail", () => ({
  useSelectedThreadProjection: () =>
    state.projection === null ? null : { projection: state.projection },
  useSelectedThreadOutline: () =>
    state.projection === null ? null : { projection: state.projection },
  useQuietThreadStructure: (ref: unknown) =>
    ref === null || state.projection === null ? null : { projection: state.projection },
  useQuietVisibleTurnItems: () => [],
  useThreadStructureValue: <A>(ref: unknown, select: (structure: unknown) => A) =>
    select(ref === null ? null : state.projection),
  useQuietVisibleTurnItemsValue: <A>(_ref: unknown, select: (rows: ReadonlyArray<never>) => A) =>
    select([]),
  useSelectedThreadPendingRequests: () => state.pendingRequests,
}));
vi.mock("./use-atom-command", () => ({ useAtomCommand: <A>(command: A) => command }));
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadDetails: {
      queueWorkflowAtom: () => Atom.make(null),
      checkpointSummariesAtom: () => Atom.make([]),
      sequenceAtom: () => Atom.make(0),
      pendingRequestsAtom: () => Atom.make(state.pendingRequests),
    },
    threadEnvironment: {
      respondToApproval: state.approve,
      respondToUserInput: state.answer,
      dismissUserInput: state.dismiss,
      uploadFeedback: state.feedback,
      editQueuedRun: state.editQueuedRun,
    },
  };
});
vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return { dispatchingQueuedMessageIdsAtom: Atom.make({}), useThreadOutboxMessages: () => ({}) };
});
vi.mock("./prepare-mobile-composer-context", () => ({
  prepareMobileComposerContext: state.capture,
}));
vi.mock("./thread-outbox", () => ({ enqueueThreadOutboxMessage: state.enqueue }));
vi.mock("./composer-attachment-uploads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerAttachmentUploadsAtom: Atom.make({}),
    composerAttachmentUploadBlockReason: () => null,
    composerAttachmentsStillUploading: () => false,
    uploadComposerAttachmentShared: vi.fn(),
  };
});
vi.mock("./use-composer-drafts", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    composerDraftsAtom: Atom.make({}),
    composerContextImportsAtom: Atom.make({}),
    getComposerDraftSnapshot: () => state.draft,
    isFreshSessionPending: () => state.freshPending,
    setFreshSessionPending: state.setFreshPending,
    sameComposerDraftState: (left: unknown, right: unknown) => left === right,
    clearComposerDraftContent: state.clearDraft,
    clearComposerDraft: state.clearDraft,
    setComposerDraftText: (_key: string, text: string) => {
      state.draft.text = text;
    },
    updateComposerDraftSettings: state.updateSettings,
    ensureComposerDraftsLoaded: () => {},
    scheduleUnusedComposerAttachmentCleanup: () => {},
    appendComposerDraftAttachments: state.appendAttachments,
    appendComposerDraftText: vi.fn(),
    mergeComposerDraftContent: state.mergeDraft,
    removeComposerDraftAttachment: vi.fn(),
    useComposerDraft: () => state.draft,
    useComposerDraftSettings: () => state.draft,
    questionAttachmentDraftsAtom: () => Atom.make(state.questionDrafts),
  };
});
vi.mock("../lib/composerImages", () => ({
  isFileBackedComposerAttachment: (attachment: { readonly fileUri?: string }) =>
    attachment.fileUri !== undefined,
  convertPastedImagesToAttachments: vi.fn(),
  pickComposerFiles: vi.fn(),
  pickComposerMedia: vi.fn(),
}));
vi.mock("../lib/commandMetadata", () => ({
  makeQueuedMessageMetadata: () => ({
    messageId: "message",
    commandId: "command",
    createdAt: "2026-09-05T00:00:00.000Z",
  }),
}));
vi.mock("../lib/copyTextWithHaptic", () => ({ copyTextWithHaptic: vi.fn() }));
vi.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: vi.fn() }));

const NO_SIDE_CHATS = { startSideChat: async () => false };

beforeEach(() => {
  state.queuedEdit = null;
  state.grantedEnvironments = new Set(["primary"]);
  state.connectionState = "connected";
  state.draft = {
    text: "Keep my draft",
    attachments: [],
    context: undefined,
    contextDraft: undefined,
    modelSelection: undefined,
    runtimeMode: undefined,
  };
  state.freshPending = false;
  state.questionDrafts = {};
  state.compactModel = null;
  state.compactDueAt = "";
  state.thread.latestRun = null;
  state.projection = null;
  state.serverConfig = {
    providers: [{ instanceId: "codex", driver: "codex", enabled: true }],
    environment: { capabilities: {} },
  } as unknown as ServerConfig;
  state.pendingRequests = {
    approvals: [
      {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        createdAt: "2026-09-05T00:00:00.000Z",
        responseCapability: "live",
      },
    ],
    userInputs: [],
  };
  vi.clearAllMocks();
  state.approve.mockResolvedValue(AsyncResult.success(undefined));
  state.answer.mockResolvedValue(AsyncResult.success(undefined));
  state.dismiss.mockResolvedValue(AsyncResult.success(undefined));
  state.feedback.mockResolvedValue(AsyncResult.success({ feedbackId: "feedback" }));
});

describe("mobile task permissions", () => {
  it("consumes an approval reply without queueing a parent message", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    const requests = useSelectedThreadRequests();
    const approval = { ...state.pendingRequests.approvals[0]!, supportsFeedback: true };
    const messageId = await composer.onSendMessage(undefined, async (text) =>
      (await sendApprovalFeedback(approval, text, requests.onRespondToApproval))
        ? "responded"
        : false,
    );
    expect(messageId).toBeNull();
    expect(state.approve).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: {
        threadId: "thread",
        requestId: "approval",
        decision: "decline",
        feedback: "Keep my draft",
      },
    });
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).toHaveBeenCalledOnce();
  });

  it("keeps a connected read-only task's draft instead of queueing it with another environment's grant", async () => {
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    composer.onChangeDraftMessage("Edited locally");
    expect(state.draft.text).toBe("Edited locally");
  });

  it("keeps the draft and blocks messages and commands while the workspace is missing", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState({ ...NO_SIDE_CHATS, workspaceMissing: true });
    expect(await composer.onSendMessage()).toBeNull();
    expect(await composer.onSendCommand("/goal clear")).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
  });

  it("keeps an armed fresh session for the message after an approval redirect", async () => {
    state.grantedEnvironments.add("secondary");
    state.freshPending = true;
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendMessage(undefined, async () => true)).toBe("message");
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ freshContext: true }),
      expect.anything(),
    );
    expect(state.setFreshPending).not.toHaveBeenCalled();
    expect(await composer.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ freshContext: true }),
      expect.anything(),
    );
    expect(state.setFreshPending).toHaveBeenCalledWith("secondary:thread", false);
  });

  it("compacts a stale thread before sending unless kept or a fresh session is armed", async () => {
    state.grantedEnvironments.add("secondary");
    state.projection = {
      thread: {
        ...state.thread,
        activeProviderThreadId: null,
        lineage: { rootThreadId: "thread", parentThreadId: null, relationshipToParent: null },
      },
      runs: [],
      attempts: [],
      nodes: [],
      subagents: [],
      providerSessions: [],
      providerThreads: [],
      providerTurns: [],
      runtimeRequests: [],
      messages: [],
      plans: [],
      turnItems: [],
      checkpointScopes: [],
      checkpoints: [],
      contextHandoffs: [],
      contextTransfers: [],
      visibleTurnItems: [],
      updatedAt: DateTime.makeUnsafe(0),
    } as unknown as OrchestrationV2ThreadProjection;
    state.compactModel = "gpt-5.4";
    // The notice's minute clock (the epoch here) trails a deadline the send's exact time has passed.
    state.compactDueAt = "2026-01-01T00:00:00.000Z";
    const unannounced = useThreadComposerState(NO_SIDE_CHATS);
    expect(unannounced.compactBeforeSend).toBeNull();
    await unannounced.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
      expect.anything(),
    );
    state.compactDueAt = "";
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(composer.compactBeforeSend?.tokens).toBe(248_000);
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ compactBeforeSend: true }),
      expect.anything(),
    );
    // A model picked after the last render still decides the send.
    state.draft = {
      ...state.draft,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    };
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
      expect.anything(),
    );
    state.draft = { ...state.draft, modelSelection: undefined };
    composer.compactBeforeSend?.toggleKeepFullHistory();
    const kept = useThreadComposerState(NO_SIDE_CHATS);
    expect(kept.compactBeforeSend?.keepFullHistory).toBe(true);
    kept.compactBeforeSend?.toggleKeepFullHistory();
    const compactAgain = useThreadComposerState(NO_SIDE_CHATS);
    expect(compactAgain.compactBeforeSend?.keepFullHistory).toBe(false);
    await compactAgain.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ compactBeforeSend: true }),
      expect.anything(),
    );
    compactAgain.compactBeforeSend?.toggleKeepFullHistory();
    await useThreadComposerState(NO_SIDE_CHATS).onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
      expect.anything(),
    );
    // Keeping covers one send, as on web.
    expect(useThreadComposerState(NO_SIDE_CHATS).compactBeforeSend?.keepFullHistory).toBe(false);
    state.freshPending = true;
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
      expect.anything(),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ freshContext: true }),
      expect.anything(),
    );
  });

  it("starts a side chat for /side instead of sending to the thread", async () => {
    state.grantedEnvironments.add("secondary");
    state.serverConfig = {
      ...state.serverConfig,
      environment: { capabilities: { sideChats: true } },
    } as ServerConfig;
    // The thread gets the composer's mode and model only on its next send.
    const selection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
      options: [{ id: "reasoningEffort", value: "xhigh" }],
    };
    state.draft = {
      ...state.draft,
      text: "/side why does this fail?",
      modelSelection: selection,
      runtimeMode: "approval-required",
    };
    const startSideChat = vi.fn(async () => true);
    const composer = useThreadComposerState({ startSideChat });
    expect(composer.sideChatUnavailableReason).toBeNull();
    expect(await composer.onSendMessage()).toBeNull();
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "secondary", threadId: "thread" },
      {
        text: "why does this fail?",
        attachments: [],
        draftAttachments: [],
        titleSeed: "why does this fail?",
      },
      { runtimeMode: "approval-required", modelSelection: selection },
    );
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).toHaveBeenCalled();

    // Attachments and context go to the side chat, bound to their uploaded ids.
    vi.clearAllMocks();
    const imageRecord = {
      version: 1,
      kind: "image",
      contextId: "image-shot",
      label: "shot.png",
      attachmentId: "shot",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 1,
    } as OrchestrationMessageContext["records"][number];
    state.draft = {
      ...state.draft,
      text: "/side what is this?",
      attachments: [
        { id: "shot", type: "image", name: "shot.png" } as DraftComposerImageAttachment,
      ],
      context: { version: 1, records: [imageRecord] },
    };
    expect(await useThreadComposerState({ startSideChat }).onSendMessage()).toBeNull();
    expect(startSideChat).toHaveBeenCalledExactlyOnceWith(
      { environmentId: "secondary", threadId: "thread" },
      expect.objectContaining({
        text: "what is this?",
        attachments: [expect.objectContaining({ id: "uploaded-shot" })],
        draftAttachments: [expect.objectContaining({ id: "shot" })],
        context: { version: 1, records: [{ ...imageRecord, attachmentId: "uploaded-shot" }] },
      }),
      expect.anything(),
    );
    expect(state.clearDraft).toHaveBeenCalled();
    state.draft = { ...state.draft, context: undefined };

    // A failed start restores the draft: text first, since the merge caps attachments, then
    // the uncapped attachments. The local file stays on disk meanwhile, and no send runs from
    // the half-restored draft.
    vi.clearAllMocks();
    let heldDuringStart: string[] = [];
    startSideChat.mockImplementationOnce(async () => {
      heldDuringStart = [...state.fileHolds];
      return false;
    });
    const shot = { id: "shot", fileUri: "file:///shot.png" } as DraftComposerImageAttachment;
    const sent = { ...state.draft, attachments: [shot] };
    state.draft = sent;
    const restoring = useThreadComposerState({ startSideChat });
    const restoreOrder: string[] = [];
    state.mergeDraft.mockImplementationOnce(async (_key, content) => {
      state.draft = { ...sent, text: "new text" };
      await restoring.onSendMessage();
      restoreOrder.push(`merge ${content.text}`);
    });
    state.appendAttachments.mockImplementationOnce((_key, attachments, options) =>
      restoreOrder.push(`append ${attachments.length} restore=${options.restore}`),
    );
    expect(await restoring.onSendMessage()).toBeNull();
    expect(restoreOrder).toEqual(["merge /side what is this?", "append 1 restore=true"]);
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(heldDuringStart).toEqual(["file:///shot.png"]);
    expect(state.fileHolds).toEqual([]);
    // A model the send would refuse does not start a side chat either.
    vi.clearAllMocks();
    state.serverConfig = {
      ...state.serverConfig,
      providers: [{ instanceId: "codex", driver: "codex", enabled: false }],
    } as unknown as ServerConfig;
    state.draft = { ...state.draft, attachments: [] };
    expect(await useThreadComposerState({ startSideChat }).onSendMessage()).toBeNull();
    expect(startSideChat).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledOnce();
  });

  it("rechecks a retained send callback before clearing or queueing the draft", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    state.grantedEnvironments.delete("secondary");
    expect(await composer.onSendMessage()).toBeNull();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
    state.grantedEnvironments.add("secondary");
    expect(await composer.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        environmentId: "secondary",
        threadId: "thread",
        text: "Keep my draft",
      }),
      expect.anything(),
    );
  });

  // `t2` in a folder makes one empty thread there on Codex, whether or not Codex is installed.
  it("sends an empty thread's first message to an installed agent when its stored one is missing", async () => {
    state.grantedEnvironments.add("secondary");
    const claude = ProviderInstanceId.make("claudeAgent");
    state.serverConfig = {
      ...state.serverConfig,
      settings: DEFAULT_SERVER_SETTINGS,
      providers: [
        {
          instanceId: ProviderInstanceId.make("codex"),
          driver: ProviderDriverKind.make("codex"),
          enabled: true,
          installed: false,
          status: "error",
          auth: { status: "unknown" },
          models: [],
          slashCommands: [],
        },
        {
          instanceId: claude,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          auth: { status: "authenticated" },
          models: [{ slug: "claude-opus-4-6", name: "Claude Opus 4.6", isCustom: false }],
          slashCommands: [],
        },
      ],
    } as unknown as ServerConfig;
    expect(await useThreadComposerState(NO_SIDE_CHATS).onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        modelSelection: expect.objectContaining({ instanceId: claude }),
      }),
      expect.anything(),
    );
  });

  it("queues a goal command with the thread's settings and leaves the draft alone", async () => {
    state.grantedEnvironments.add("secondary");
    state.draft.modelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-sonnet-5-5",
    };
    Object.assign(state.draft, { runtimeMode: "approval-required" });
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendCommand("/goal clear")).toBe("message");
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        environmentId: "secondary",
        threadId: "thread",
        text: "/goal clear",
        restoreToDraft: false,
        attachments: [],
        modelSelection: state.thread.modelSelection,
        runtimeMode: state.thread.runtimeMode,
      }),
    );
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("Keep my draft");
  });

  it("rechecks the operate grant before queueing a command", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    state.grantedEnvironments.delete("secondary");
    expect(await composer.onSendCommand("/goal clear")).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("rechecks the target environment before an approval response", async () => {
    state.grantedEnvironments.add("secondary");
    const requests = useSelectedThreadRequests();
    state.grantedEnvironments.delete("secondary");
    await requests.onRespondToApproval(RuntimeRequestId.make("approval"), "accept");
    expect(state.approve).not.toHaveBeenCalled();
    state.grantedEnvironments.add("secondary");
    await requests.onRespondToApproval(RuntimeRequestId.make("approval"), "accept");
    expect(state.approve).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { threadId: "thread", requestId: "approval", decision: "accept" },
    });
  });

  it.each([
    ["a typed", "Maybe this shade"],
    ["an image-only", ""],
  ])(
    "moves %s answer's image to the thread draft when an option replaces it, and sends the option alone",
    async (_kind, typed) => {
      state.grantedEnvironments.add("secondary");
      const requestId = RuntimeRequestId.make("input");
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const key = questionAttachmentDraftKey(
        EnvironmentId.make("secondary"),
        ThreadId.make("thread"),
        requestId,
        state.question.id,
      );
      const image: DraftComposerImageAttachment = {
        type: "image",
        id: "shade",
        name: "shade.png",
        mimeType: "image/png",
        sizeBytes: 5,
        previewUri: "file:///shade.png",
        fileUri: "file:///shade.png",
        uploadedAttachmentId: "uploaded-shade",
        uploadEnvironmentId: EnvironmentId.make("secondary"),
      };
      appAtomRegistry.set(composerDraftsAtom, { [key]: { text: "", attachments: [image] } });
      state.appendAttachments.mockReturnValueOnce(0);
      state.clearDraft.mockImplementationOnce((draftKey: string) => {
        const { [draftKey]: _cleared, ...drafts } = appAtomRegistry.get(composerDraftsAtom);
        appAtomRegistry.set(composerDraftsAtom, drafts);
      });
      // The mocked draft store serves one draft for every key.
      state.draft.attachments = [image];
      if (typed) {
        useSelectedThreadRequests().onChangeUserInputCustomAnswer(
          requestId,
          state.question.id,
          typed,
        );
      }

      useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");

      expect(state.appendAttachments).toHaveBeenCalledWith(
        "secondary:thread",
        [image],
        expect.anything(),
      );
      await useSelectedThreadRequests().onSubmitUserInput();
      expect(state.answer).toHaveBeenCalledWith({
        environmentId: "secondary",
        input: { threadId: "thread", requestId: "input", answers: { language: "TypeScript" } },
      });
    },
  );

  it.each([
    ["the thread draft has no room for it", "Too many attachments", 0],
    ["a two-image batch is still being prepared", "Attachments are not ready", 1],
  ])(
    "does not take an option over an image-only answer while %s",
    async (_reason, alert, preparing) => {
      state.grantedEnvironments.add("secondary");
      const requestId = RuntimeRequestId.make(`refused-${preparing}`);
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const key = questionAttachmentDraftKey(
        EnvironmentId.make("secondary"),
        ThreadId.make("thread"),
        requestId,
        state.question.id,
      );
      const image: DraftComposerImageAttachment = {
        type: "image",
        id: "shade",
        name: "shade.png",
        mimeType: "image/png",
        sizeBytes: 5,
        previewUri: "file:///shade.png",
        fileUri: "file:///shade.png",
        uploadedAttachmentId: "uploaded-shade",
        uploadEnvironmentId: EnvironmentId.make("secondary"),
      };
      const draft = { text: "", attachments: [image] };
      appAtomRegistry.set(composerDraftsAtom, { [key]: draft });
      state.questionDrafts = { [key]: draft };
      state.draft.attachments = [image];
      state.appendAttachments.mockReturnValueOnce(1);
      // One paste or picker batch is one preparation, however many images it holds.
      appAtomRegistry.set(questionAttachmentPreparationAtom, preparing ? { [key]: preparing } : {});

      useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");

      expect(Alert.alert).toHaveBeenCalledWith(alert);
      expect(state.clearDraft).not.toHaveBeenCalled();
      if (preparing) expect(state.appendAttachments).not.toHaveBeenCalled();
      // The image is still the question's answer, with no option beside it.
      const answer = useSelectedThreadRequests().activePendingUserInputDrafts[state.question.id];
      expect(answer).toMatchObject({ attachmentCount: 1 });
      expect(answer).not.toHaveProperty("selectedOptionValues");
    },
  );

  it.each([
    { closed: "cancelled", status: "cancelled" },
    { closed: "expired", status: "expired" },
    { closed: "dismissed", status: "resolved" },
  ] as const)(
    "returns a typed custom answer to the thread draft when its question is $closed",
    async ({ closed, status }) => {
      const requestId = RuntimeRequestId.make(`unsent-${closed}`);
      const environmentId = EnvironmentId.make("secondary");
      const threadId = ThreadId.make("thread");
      state.draft.text = "";
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const typed = "A long answer I typed but did not send";
      useSelectedThreadRequests().onChangeUserInputCustomAnswer(
        requestId,
        state.question.id,
        typed,
      );

      if (closed === "dismissed") {
        state.grantedEnvironments.add(environmentId);
        await useSelectedThreadRequests().onDismissUserInput();
        expect(state.dismiss).toHaveBeenCalledOnce();
      }
      const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
      announce([{ id: requestId, status: "pending" }]);
      announce([{ id: requestId, status }]);

      const threadDraftWrites = [
        state.draft.text,
        ...vi.mocked(appendComposerDraftText).mock.calls,
        ...state.mergeDraft.mock.calls,
      ].filter((write) => JSON.stringify(write).includes(typed));
      expect(threadDraftWrites).not.toEqual([]);
    },
  );

  it.each(["cancelled", "expired"] as const)(
    "returns a typed custom answer to the thread draft when its question is %s",
    (status) => {
      const requestId = RuntimeRequestId.make(`unsent-${status}`);
      const environmentId = EnvironmentId.make("secondary");
      const threadId = ThreadId.make("thread");
      state.draft.text = "";
      state.pendingRequests = {
        approvals: [],
        userInputs: [
          {
            requestId,
            createdAt: "2026-09-05T00:00:00.000Z",
            responseCapability: "live",
            dismissible: false,
            questions: [state.question],
          },
        ],
      };
      const typed = "A long answer I typed but did not send";
      useSelectedThreadRequests().onChangeUserInputCustomAnswer(
        requestId,
        state.question.id,
        typed,
      );

      const announce = makeThreadRequestsResolvedAnnouncer(environmentId, threadId);
      announce([{ id: requestId, status: "pending" }]);
      announce([{ id: requestId, status }]);

      const threadDraftWrites = [
        state.draft.text,
        ...vi.mocked(appendComposerDraftText).mock.calls,
        ...state.mergeDraft.mock.calls,
      ].filter((write) => JSON.stringify(write).includes(typed));
      expect(threadDraftWrites).not.toEqual([]);
    },
  );

  it("keeps answer drafts editable after revocation while blocking their submission", async () => {
    state.pendingRequests = {
      approvals: [],
      userInputs: [
        {
          requestId: RuntimeRequestId.make("input"),
          createdAt: "2026-09-05T00:00:00.000Z",
          responseCapability: "live",
          dismissible: false,
          questions: [state.question],
        },
      ],
    };
    const requestId = RuntimeRequestId.make("input");
    useSelectedThreadRequests().onSelectUserInputOption(requestId, state.question, "TypeScript");
    state.grantedEnvironments.add("secondary");
    const requests = useSelectedThreadRequests();
    expect(requests.activePendingUserInputAnswers).toEqual({ language: "TypeScript" });
    state.grantedEnvironments.delete("secondary");
    await requests.onSubmitUserInput();
    expect(state.answer).not.toHaveBeenCalled();
    expect(useSelectedThreadRequests().activePendingUserInputAnswers).toEqual({
      language: "TypeScript",
    });
    state.grantedEnvironments.add("secondary");
    await requests.onSubmitUserInput();
    expect(state.answer).toHaveBeenCalledWith({
      environmentId: "secondary",
      input: { threadId: "thread", requestId: "input", answers: { language: "TypeScript" } },
    });
  });
});

describe("mobile handoff preview and submission", () => {
  it("follows project enablement and provider availability for the selected destination", async () => {
    state.grantedEnvironments.add("secondary");
    const instanceId = ProviderInstanceId.make("antigravity");
    const projectId = ProjectId.make(state.thread.projectId);
    const selection = { instanceId, model: "gemini" };
    const provider = {
      instanceId,
      driver: ProviderDriverKind.make("antigravity"),
      enabled: false,
      installed: true,
      auth: { status: "authenticated" as const },
      availability: "available" as "available" | "unavailable",
      models: [{ slug: selection.model }],
      slashCommands: [],
    };
    const projectOverride = { enabled: false };
    state.serverConfig = {
      ...state.serverConfig,
      providers: [provider],
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        providerInstances: { [instanceId]: { driver: provider.driver, enabled: false } },
        projectSettingsOverrides: {
          [projectId]: { providerInstances: { [instanceId]: projectOverride } },
        },
      },
    } as unknown as ServerConfig;
    state.draft.modelSelection = selection;
    const source = v2Projection.thread.modelSelection;
    state.projection = {
      ...v2Projection,
      runs: [
        {
          id: RunId.make("source-run"),
          threadId: v2Projection.thread.id,
          ordinal: 1,
          providerInstanceId: source.instanceId,
          modelSelection: source,
          providerThreadId: null,
          userMessageId: MessageId.make("source-message"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "completed",
          requestedAt: v2Now,
          startedAt: v2Now,
          completedAt: v2Now,
          checkpointId: null,
          contextHandoffId: null,
        },
      ],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "local",
          sourceThreadId: v2Projection.thread.id,
          sourceItemId: TurnItemId.make("reply"),
          item: {
            id: TurnItemId.make("reply"),
            threadId: v2Projection.thread.id,
            runId: RunId.make("source-run"),
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            type: "assistant_message",
            messageId: MessageId.make("reply"),
            status: "completed",
            title: null,
            text: "Task started",
            streaming: false,
            startedAt: v2Now,
            completedAt: v2Now,
            updatedAt: v2Now,
          },
        },
      ],
    };

    const disabled = useThreadComposerState(NO_SIDE_CHATS);
    expect(disabled.pendingHandoff).toBeNull();
    expect(await disabled.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();

    projectOverride.enabled = true;
    expect(useThreadComposerState(NO_SIDE_CHATS).pendingHandoff).toEqual({
      from: [source],
      to: selection,
    });

    provider.availability = "unavailable";
    const unavailable = useThreadComposerState(NO_SIDE_CHATS);
    expect(unavailable.pendingHandoff).toBeNull();
    expect(await unavailable.onSendMessage()).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();

    provider.availability = "available";
    const available = useThreadComposerState(NO_SIDE_CHATS);
    expect(available.pendingHandoff).toEqual({ from: [source], to: selection });
    expect(await available.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        modelSelection: selection,
        text: "Keep my draft",
      }),
      expect.anything(),
    );
    expect(state.clearDraft).toHaveBeenCalledTimes(1);
  });
});

it("keeps newer native typing when an earlier send is still being prepared or persisted", async () => {
  state.grantedEnvironments.add("secondary");
  const reply = Promise.withResolvers<undefined>();
  state.enqueue.mockImplementationOnce(() => reply.promise);
  const composer = useThreadComposerState(NO_SIDE_CHATS);
  const pending = composer.onSendMessage();
  state.draft = { ...state.draft, text: "Newer typing" };
  reply.resolve(undefined);
  expect(await pending).toBe("message");
  expect(state.clearDraft).not.toHaveBeenCalled();
  expect(state.draft.text).toBe("Newer typing");
});

it("releases a failed send for an explicit retry without clearing newer text or selectors", async () => {
  state.grantedEnvironments.add("secondary");
  state.draft = { ...state.draft, contextDraft: selectorDraft() };
  const reply = Promise.withResolvers<undefined>();
  state.enqueue.mockImplementationOnce(() => reply.promise);
  const composer = useThreadComposerState(NO_SIDE_CHATS);
  const pending = composer.onSendMessage();
  expect(await composer.onSendMessage()).toBeNull();
  expect(state.enqueue).toHaveBeenCalledOnce();

  const newerContext: ComposerContextDraft = {
    ...selectorDraft(),
    selectors: selectorDraft().selectors.map((selector) => ({
      ...selector,
      includeChildPages: true,
    })),
  };
  state.draft = { ...state.draft, text: "Newer typing", contextDraft: newerContext };
  reply.reject(new Error("Outbox persistence failed"));
  expect(await pending).toBeNull();
  expect(state.clearDraft).not.toHaveBeenCalled();
  expect(state.draft.text).toBe("Newer typing");
  expect(state.draft.contextDraft).toEqual(newerContext);

  expect(await composer.onSendMessage()).toBe("message");
  expect(state.enqueue).toHaveBeenCalledTimes(2);
  expect(state.enqueue).toHaveBeenLastCalledWith(
    expect.objectContaining({ text: "Newer typing" }),
    expect.objectContaining({ contextDraft: newerContext }),
  );
  expect(state.clearDraft).toHaveBeenCalledOnce();
});

function selectorDraft(): ComposerContextDraft {
  return {
    selectors: [
      {
        version: 1,
        selection: "current",
        kind: "page",
        contextId: "page" as never,
        label: "Page",
        environmentId: "secondary" as never,
        pageId: "source" as never,
        includeChildPages: false,
      },
    ],
    records: [],
  };
}

it("refuses selector-only context as approval feedback without capture, send, or draft clearing", async () => {
  state.grantedEnvironments.add("secondary");
  state.draft = {
    ...state.draft,
    text: "Use [Page](t2-context://v1/page/page)",
    contextDraft: selectorDraft(),
  };
  const composer = useThreadComposerState(NO_SIDE_CHATS);
  const requests = useSelectedThreadRequests();
  const approval = { ...state.pendingRequests.approvals[0]!, supportsFeedback: true };
  const flags: boolean[] = [];
  await composer.onSendMessage(undefined, async (text, hasAddedContext) => {
    flags.push(hasAddedContext);
    if (hasAddedContext) return false;
    return (await sendApprovalFeedback(approval, text, requests.onRespondToApproval))
      ? "responded"
      : false;
  });
  expect(flags).toEqual([true]);
  expect(state.approve).not.toHaveBeenCalled();
  expect(state.capture).not.toHaveBeenCalled();
  expect(state.enqueue).not.toHaveBeenCalled();
  expect(state.clearDraft).not.toHaveBeenCalled();
  expect(state.draft.contextDraft).toEqual(selectorDraft());
});

it("retains selectors added while an approval-feedback response is deferred", async () => {
  state.grantedEnvironments.add("secondary");
  const entered = Promise.withResolvers<undefined>();
  const reply = Promise.withResolvers<ReturnType<typeof AsyncResult.success<undefined>>>();
  state.approve.mockImplementationOnce(() => {
    entered.resolve(undefined);
    return reply.promise;
  });
  const composer = useThreadComposerState(NO_SIDE_CHATS);
  const requests = useSelectedThreadRequests();
  const approval = { ...state.pendingRequests.approvals[0]!, supportsFeedback: true };
  const pending = composer.onSendMessage(undefined, async (text) =>
    (await sendApprovalFeedback(approval, text, requests.onRespondToApproval))
      ? "responded"
      : false,
  );
  await entered.promise;
  state.draft = { ...state.draft, contextDraft: selectorDraft() };
  reply.resolve(AsyncResult.success(undefined));
  await pending;
  expect(state.approve).toHaveBeenCalledOnce();
  expect(state.capture).not.toHaveBeenCalled();
  expect(state.enqueue).not.toHaveBeenCalled();
  expect(state.clearDraft).not.toHaveBeenCalled();
  expect(state.draft.contextDraft).toEqual(selectorDraft());
});

it.each(["selectors", "records"] as const)(
  "refuses /feedback with added %s while retaining the draft",
  async (kind) => {
    state.grantedEnvironments.add("secondary");
    const selected = selectorDraft();
    const contextDraft: ComposerContextDraft =
      kind === "selectors"
        ? selected
        : {
            selectors: [],
            records: [
              {
                version: 1,
                kind: "page",
                contextId: "page" as never,
                label: "Page",
                title: "Page",
                environmentId: "secondary" as never,
                spaceId: "space" as never,
                pageId: "source" as never,
                snapshot: {
                  version: 1,
                  includeChildPages: false,
                  truncated: false,
                  text: "Copied snapshot",
                  contentHash: `sha256:${"a".repeat(64)}`,
                  sources: [
                    {
                      environmentId: "secondary" as never,
                      spaceId: "space" as never,
                      pageId: "source" as never,
                      revision: 1,
                      blockIds: [],
                    },
                  ],
                },
              },
            ],
          };
    state.draft = {
      ...state.draft,
      text: "/feedback Inspect [Page](t2-context://v1/page/page)",
      contextDraft,
    };
    const draft = structuredClone(state.draft);
    const approvalGuard = vi.fn(async () => "responded" as const);
    expect(
      await useThreadComposerState(NO_SIDE_CHATS).onSendMessage(undefined, approvalGuard),
    ).toBeNull();
    expect(state.feedback).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.capture).not.toHaveBeenCalled();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(approvalGuard).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledOnce();
    expect(state.draft).toEqual(draft);
  },
);
