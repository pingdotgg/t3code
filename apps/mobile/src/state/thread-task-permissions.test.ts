import {
  AuthOrchestrationOperateScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
  type ModelSelection,
  type OrchestrationMessageContext,
  type OrchestrationV2ThreadProjection,
  type RuntimeMode,
  type ServerConfig,
} from "@t3tools/contracts";
import {
  v2Now,
  v2Projection,
} from "../../../../packages/client-runtime/src/state/orchestrationV2TestFixtures";
import type { DraftComposerImageAttachment } from "../lib/composerImages";
import type { PendingThreadRequests } from "@t3tools/client-runtime/state/thread-requests";
import {
  makeThreadRequestsResolvedAnnouncer,
  sendApprovalFeedback,
} from "@t3tools/client-runtime/state/thread-requests";
import { DateTime } from "effect";
import { AsyncResult, type Atom } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  grantedEnvironments: new Set<string>(),
  connectionState: "connected",
  draft: {
    text: "Keep my draft",
    attachments: [] as DraftComposerImageAttachment[],
    context: undefined as OrchestrationMessageContext | undefined,
    modelSelection: undefined as ModelSelection | undefined,
    runtimeMode: undefined as RuntimeMode | undefined,
  },
  serverConfig: null as ServerConfig | null,
  projection: null as OrchestrationV2ThreadProjection | null,
  pendingRequests: { approvals: [], userInputs: [] } as PendingThreadRequests,
  enqueue: vi.fn(async () => undefined),
  freshPending: false,
  compactModel: null as string | null,
  compactDueAt: "",
  setFreshPending: vi.fn(),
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
    runtime: null,
    latestRun: null as unknown,
    handoff: null as unknown,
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
    useMessages: () => gt.mFallback,
  };
});
vi.mock("@t3tools/client-runtime/state/context-window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/state/context-window")>()),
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
vi.mock("./queued-run-edit", () => ({
  useQueuedRunEdit: () => null,
  getQueuedRunEdit: () => null,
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
vi.mock("./entities", () => ({ useServerConfigs: () => new Map() }));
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
  useSelectedThreadVisibleTurnItems: () => [],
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
      uploadFeedback: state.feedback,
    },
  };
});
vi.mock("./use-thread-outbox", async () => {
  const { Atom } = await import("effect/reactivity");
  return { dispatchingQueuedMessageIdsAtom: Atom.make({}), useThreadOutboxMessages: () => ({}) };
});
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

import { Alert } from "react-native";
import { useThreadComposerState } from "./use-thread-composer-state";
import { prepareTurnAttachments } from "../lib/attachmentUpload";
import * as Effect from "effect/Effect";
import { useSelectedThreadRequests } from "./use-selected-thread-requests";
import { questionAttachmentDraftKey } from "./question-attachments";
import { startQuestionImagePreparation } from "./question-attachment-preparation";
import { abortComposerDraftOperations } from "./composerDraftOperations";

const NO_SIDE_CHATS = { startSideChat: async () => false };

beforeEach(() => {
  state.grantedEnvironments = new Set(["primary"]);
  state.connectionState = "connected";
  state.draft = {
    text: "Keep my draft",
    attachments: [],
    context: undefined,
    modelSelection: undefined,
    runtimeMode: undefined,
  };
  state.freshPending = false;
  state.questionDrafts = {};
  state.compactModel = null;
  state.compactDueAt = "";
  state.thread.latestRun = null;
  state.thread.handoff = null;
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

  it("preserves a draft changed during an approval reply and never sends it to the parent", async () => {
    state.grantedEnvironments.add("secondary");
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    const beforeDispatch = async () => {
      state.draft = { ...state.draft, text: "New feedback" };
      return "responded" as const;
    };
    expect(await composer.onSendMessage(undefined, beforeDispatch)).toBeNull();
    expect(state.enqueue).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();
    expect(state.draft.text).toBe("New feedback");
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
    );
    expect(state.setFreshPending).not.toHaveBeenCalled();
    expect(await composer.onSendMessage()).toBe("message");
    expect(state.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ freshContext: true }));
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
    );
    state.compactDueAt = "";
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(composer.compactBeforeSend?.tokens).toBe(248_000);
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.objectContaining({ compactBeforeSend: true }),
    );
    // A model picked after the last render still decides the send.
    state.draft = {
      ...state.draft,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
    };
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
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
    );
    compactAgain.compactBeforeSend?.toggleKeepFullHistory();
    await useThreadComposerState(NO_SIDE_CHATS).onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    // Keeping covers one send, as on web.
    expect(useThreadComposerState(NO_SIDE_CHATS).compactBeforeSend?.keepFullHistory).toBe(false);
    state.freshPending = true;
    await composer.onSendMessage();
    expect(state.enqueue).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ compactBeforeSend: true }),
    );
    expect(state.enqueue).toHaveBeenLastCalledWith(expect.objectContaining({ freshContext: true }));
  });

  it("sends a typed /clear with an approval redirect as that reply's text", async () => {
    state.grantedEnvironments.add("secondary");
    state.serverConfig = {
      ...state.serverConfig,
      environment: { capabilities: { freshContext: true } },
    } as ServerConfig;
    state.thread.latestRun = { runId: "run" };
    state.draft = { ...state.draft, text: "/clear" };
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    const beforeDispatch = vi.fn(async () => "responded" as const);
    expect(await composer.onSendMessage(undefined, beforeDispatch)).toBeNull();
    expect(beforeDispatch).toHaveBeenCalledWith("/clear", false, false);
    expect(state.setFreshPending).not.toHaveBeenCalled();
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
      { text: "why does this fail?", attachments: [], titleSeed: "why does this fail?" },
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

  it("with a machine pick held, only a message turn moves the thread, and its draft waits for the server", async () => {
    state.grantedEnvironments.add("secondary");
    state.serverConfig = {
      ...state.serverConfig,
      environment: { capabilities: { freshContext: true, sideChats: true } },
    } as ServerConfig;
    state.thread.latestRun = { runId: "run" };
    const held = { environmentId: EnvironmentId.make("studio"), label: "Studio" };
    let draftAtMove: string | null = null;
    const moveWithMessage = vi.fn(async (_message: { readonly text: string }) => {
      // The draft still holds the message while the move is under way.
      draftAtMove = state.clearDraft.mock.calls.length === 0 ? state.draft.text : null;
      return { outcome: "moving" as const, reason: "" };
    });
    const machinePick = {
      held,
      blockReason: null,
      blockReasonNow: async () => null,
      strandedThreadReason: () => null,
      moveWithMessage,
    };
    const startSideChat = vi.fn(async () => true);
    const send = (text: string, beforeDispatch?: Parameters<typeof composer.onSendMessage>[1]) => {
      state.draft = { ...state.draft, text, machinePick: held } as typeof state.draft;
      return composer.onSendMessage(undefined, beforeDispatch);
    };
    const composer = useThreadComposerState({ startSideChat, machinePick });

    // An approval reply answers here.
    expect(await send("Not that one", async () => "responded" as const)).toBeNull();
    // `/clear` arms a fresh session here, and `/side` starts a side chat from here.
    expect(await send("/clear")).toBeNull();
    expect(state.setFreshPending).toHaveBeenCalledWith(expect.anything(), true);
    expect(await send("/side why?")).toBeNull();
    expect(startSideChat).toHaveBeenCalledOnce();
    expect(moveWithMessage).not.toHaveBeenCalled();

    state.clearDraft.mockClear();
    expect(await send("Carry on there")).toBeNull();
    expect(moveWithMessage).toHaveBeenCalledOnce();
    expect(moveWithMessage.mock.calls[0]![0]).toMatchObject({ text: "Carry on there" });
    expect(draftAtMove).toBe("Carry on there");
    expect(state.clearDraft).toHaveBeenCalledOnce();
    expect(state.enqueue).not.toHaveBeenCalled();
  });

  it("a move-send that cannot go, or did not, starts nothing or keeps the draft", async () => {
    state.grantedEnvironments.add("secondary");
    const held = { environmentId: EnvironmentId.make("studio"), label: "Studio" };
    const moved = vi.fn(async () => ({ outcome: "moving" as const, reason: "" }));
    const sendWith = async (
      pick: Partial<NonNullable<Parameters<typeof useThreadComposerState>[0]["machinePick"]>>,
    ) => {
      state.draft = {
        ...state.draft,
        text: "Carry on there",
        machinePick: held,
      } as typeof state.draft;
      state.clearDraft.mockClear();
      const composer = useThreadComposerState({
        ...NO_SIDE_CHATS,
        machinePick: {
          held,
          blockReason: null,
          blockReasonNow: async () => null,
          strandedThreadReason: () => null,
          moveWithMessage: moved,
          ...pick,
        },
      });
      expect(await composer.onSendMessage()).toBeNull();
    };
    const blocked = { blockReason: "Checking Studio…" };

    // Refused, or the pick or draft changed while the machines were asked again.
    await sendWith({ ...blocked, blockReasonNow: async () => "Studio stopped answering." });
    await sendWith({
      ...blocked,
      blockReasonNow: async () => {
        state.draft = {
          ...state.draft,
          machinePick: { ...held, environmentId: "box" },
        } as typeof state.draft;
        return null;
      },
    });
    await sendWith({
      ...blocked,
      blockReasonNow: async () => {
        state.draft = { ...state.draft, runtimeMode: "approval-required" };
        return null;
      },
    });
    // A thread chip the machine cannot read.
    await sendWith({ strandedThreadReason: () => "Studio can't read it." });
    expect(moved).not.toHaveBeenCalled();
    // A picture that could only go inline, which a move cannot carry.
    vi.mocked(prepareTurnAttachments).mockReturnValueOnce(
      Effect.succeed({
        status: "ready",
        attachments: [{ type: "image", name: "shot.png", mimeType: "image/png", dataUrl: "x" }],
      }) as never,
    );
    await sendWith({});
    expect(moved).not.toHaveBeenCalled();
    expect(state.clearDraft).not.toHaveBeenCalled();

    // Not taken, or not known to be: the message stays.
    for (const outcome of ["failed", "unknown"] as const) {
      await sendWith({ moveWithMessage: async () => ({ outcome, reason: "No." }) });
      expect(state.clearDraft).not.toHaveBeenCalled();
    }
    // A newer draft written while an older send was moving is not that send's to clear.
    await sendWith({
      moveWithMessage: async () => {
        state.draft = { ...state.draft, text: "A newer message" };
        return { outcome: "moving" as const, reason: "" };
      },
    });
    expect(state.clearDraft).not.toHaveBeenCalled();
    await sendWith({ moveWithMessage: moved });
    expect(state.clearDraft).toHaveBeenCalledOnce();
    // Its uploads finishing, an idle thread reporting it moved and dropping the pick, or the
    // server confirming a model so the draft lets go of it, leave the same message, which the
    // send clears.
    await sendWith({
      moveWithMessage: async () => {
        const { machinePick: _pick, ...rest } = state.draft as typeof state.draft & {
          machinePick?: unknown;
        };
        state.draft = {
          ...rest,
          attachments: [...state.draft.attachments],
          modelSelection: {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            model: "claude-haiku-5-5",
          },
        };
        return { outcome: "moving" as const, reason: "" };
      },
    });
    expect(state.clearDraft).toHaveBeenCalledOnce();
  });

  it("starts one move per thread, even from a screen reopened while the first is under way", async () => {
    state.grantedEnvironments.add("secondary");
    const held = { environmentId: EnvironmentId.make("studio"), label: "Studio" };
    state.draft = {
      ...state.draft,
      text: "Carry on there",
      machinePick: held,
    } as typeof state.draft;
    let finish = (_result: { outcome: "failed"; reason: string }) => {};
    const moveWithMessage = vi.fn(
      () =>
        new Promise<{ outcome: "failed" | "moving"; reason: string }>((resolve) => {
          finish = resolve;
        }),
    );
    const machinePick = {
      held,
      blockReason: null,
      blockReasonNow: async () => null,
      strandedThreadReason: () => null,
      moveWithMessage,
    };
    const first = useThreadComposerState({ ...NO_SIDE_CHATS, machinePick }).onSendMessage();
    await vi.waitFor(() => expect(moveWithMessage).toHaveBeenCalledOnce());
    // The thread screen was left and opened again: a new composer for the same thread.
    const reopened = useThreadComposerState({ ...NO_SIDE_CHATS, machinePick });
    expect(await reopened.onSendMessage()).toBeNull();
    expect(moveWithMessage).toHaveBeenCalledOnce();
    finish({ outcome: "failed", reason: "Box stopped answering." });
    expect(await first).toBeNull();
    // A failure lets the next send go.
    moveWithMessage.mockResolvedValueOnce({ outcome: "moving", reason: "" });
    await reopened.onSendMessage();
    expect(moveWithMessage).toHaveBeenCalledTimes(2);
  });

  it("takes no message while a queued one waits to move the thread", async () => {
    state.grantedEnvironments.add("secondary");
    state.thread.handoff = {
      state: "pending",
      handoffId: "h1",
      environmentId: "studio",
      label: "Studio",
      message: { messageId: "m1" },
    };
    const composer = useThreadComposerState(NO_SIDE_CHATS);
    expect(await composer.onSendMessage()).toBeNull();
    // A redirect is a new message too, and is told so before it declines the approval.
    const redirect = vi.fn(async (_text: string, _extras: boolean, answersOnly: boolean) =>
      answersOnly ? false : true,
    );
    expect(await composer.onSendMessage(undefined, redirect)).toBeNull();
    expect(redirect).toHaveBeenCalledExactlyOnceWith(expect.any(String), false, true);
    expect(state.enqueue).not.toHaveBeenCalled();
    // Feedback answering the approval the turn waits on goes through, so the move can go.
    const feedback = vi.fn(async () => "responded" as const);
    expect(await composer.onSendMessage(undefined, feedback)).toBeNull();
    expect(feedback).toHaveBeenCalledOnce();
    expect(state.clearDraft).toHaveBeenCalledOnce();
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

it.each(["cancelled", "expired"] as const)(
  "returns unsent attachments to the thread composer when a question is %s",
  (status) => {
    const environmentId = EnvironmentId.make("secondary");
    const threadId = ThreadId.make("thread");
    const unanswered = RuntimeRequestId.make("input");
    const answered = RuntimeRequestId.make("input-other");
    const questionKey = questionAttachmentDraftKey(environmentId, threadId, unanswered, "language");
    const preparing = startQuestionImagePreparation(questionKey);
    const preparingAnswered = startQuestionImagePreparation(
      questionAttachmentDraftKey(environmentId, threadId, answered, "language"),
    );
    using _preparations = {
      [Symbol.dispose]: () => {
        preparing.finish();
        preparingAnswered.finish();
      },
    };
    const notes = {
      id: "notes",
      type: "file",
      name: "notes.txt",
      mimeType: "text/plain",
      sizeBytes: 5,
    } as unknown as DraftComposerImageAttachment;
    state.questionDrafts = {
      [questionKey]: {
        text: "",
        attachments: [notes],
      },
    };
    makeThreadRequestsResolvedAnnouncer(
      environmentId,
      threadId,
    )([
      { id: unanswered, status },
      { id: answered, status: "resolved" },
    ]);
    expect(state.appendAttachments).toHaveBeenCalledWith(
      "secondary:thread",
      [notes],
      expect.objectContaining({ appendReference: true }),
    );
    expect(preparing.destination()).toBe("secondary:thread");
    expect(preparingAnswered.destination()).toBeNull();
    abortComposerDraftOperations("secondary:thread");
    expect(preparing.destination()).toBeNull();
  },
);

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
    );
    expect(state.clearDraft).toHaveBeenCalledTimes(1);
  });
});
