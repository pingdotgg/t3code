import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ChatAttachmentId,
  ComposerContextId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useImperativeHandle, useLayoutEffect, useRef, type RefObject } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
  threadContextRecord,
} from "@t3tools/shared/composerContextReferences";
import { toastManager } from "../ui/toast";

import { act, render } from "../../../test/render";
import {
  COMPOSER_DRAFT_STORAGE_KEY,
  flushComposerDraftPersistence,
  queuedRunEditDraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
} from "../../composerDraftStore";
import { formatInlineContextReference } from "../../lib/composerContextReferences";
import { threadContextReference } from "../../lib/composerContextRecords";
import { deriveComposerSendState } from "../ChatView.logic";
import { ComposerPrimaryActions } from "./ComposerPrimaryActions";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { useQueuedRunEdit } from "./useQueuedRunEdit";
import type { ChatComposerHandle } from "./ChatComposer";
import { useAttachmentUploadStore } from "../../lib/attachmentUploadQueue";

interface RunStatus {
  readonly id: RunId;
  readonly status: string;
  readonly modelSelection?: { readonly instanceId: ProviderInstanceId; readonly model: string };
  readonly activeAttemptId?: string;
}

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    promoteQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" }>>(),
    promoteCommand: {},
    cancelQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    cancelCommand: {},
    // The projection's runs per thread, written by each test to stand in for the server.
    threadRuns: Atom.family((_key: string) =>
      Atom.make<ReadonlyArray<RunStatus> | null>(null).pipe(Atom.keepAlive),
    ),
  };
});

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === mocks.promoteCommand
      ? mocks.promoteQueuedRun
      : command === mocks.cancelCommand
        ? mocks.cancelQueuedRun
        : mocks.editQueuedRun,
}));

vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
}));

const runsKey = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;

vi.mock("../../state/threads", async () => {
  const { Atom } = await import("effect/reactivity");
  const key = (ref: ScopedThreadRef) => `${ref.environmentId}:${ref.threadId}`;
  return {
    threadEnvironment: {
      snapshotAtom: () => Atom.make(null),
      editQueuedRun: {},
      promoteQueuedRun: mocks.promoteCommand,
      cancelQueuedRun: mocks.cancelCommand,
    },
    environmentThreadDetails: {
      statusAtom: () => Atom.make("ready"),
      quietThreadAtom: (ref: ScopedThreadRef) =>
        Atom.make((get) => {
          const runs = get(mocks.threadRuns(key(ref)));
          if (runs === null) return null;
          // A Claude-like session whose running turn takes steering.
          return {
            projection: {
              thread: { id: ref.threadId, activeProviderThreadId: null },
              runs,
              messages: [],
              turnItems: [],
              providerThreads: [],
              providerSessions: [
                {
                  id: "session",
                  status: "running",
                  capabilities: { turns: { supportsActiveSteering: true } },
                },
              ],
              providerTurns: runs.flatMap((run) =>
                run.activeAttemptId
                  ? [{ runAttemptId: run.activeAttemptId, status: "running" }]
                  : [],
              ),
            },
          };
        }),
    },
    environmentThreadShells: {
      threadShellAtom: () => Atom.make(null),
    },
  };
});

const ENV = EnvironmentId.make("env-1");
const THREAD_A: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-a") };
const THREAD_B: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-b") };
const RUN = RunId.make("run-1");

type HookResult = ReturnType<typeof useQueuedRunEdit>;

function projection(runs: ReadonlyArray<RunStatus>, messages: ReadonlyArray<unknown>) {
  return {
    runs,
    messages,
    thread: {
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "current-model" },
    },
  } as unknown as ThreadStructure;
}

function setRuns(ref: ScopedThreadRef, status: string) {
  appAtomRegistry.set(mocks.threadRuns(runsKey(ref)), [{ id: RUN, status }]);
}

interface ComposerRefs {
  readonly promptRef: RefObject<string>;
  readonly composerRef: Parameters<typeof useQueuedRunEdit>[0]["composerRef"];
}

function Harness(props: {
  readonly threadRef: ScopedThreadRef;
  readonly runStatus: string;
  readonly hookRef: RefObject<HookResult | null>;
  readonly messages: ReadonlyArray<unknown>;
  readonly composer?: ComposerRefs | undefined;
}) {
  const threadKey = scopedThreadKey(props.threadRef);
  const currentRouteThreadKeyRef = useRef<string | null>(threadKey);
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = threadKey;
    return () => {
      currentRouteThreadKeyRef.current = null;
    };
  }, [threadKey]);
  const result = useQueuedRunEdit({
    environmentId: ENV,
    routeThreadRef: props.threadRef,
    currentRouteThreadKeyRef,
    threadDraftTarget: props.threadRef,
    activeThreadId: props.threadRef.threadId,
    serverProjection: projection(
      [{ id: RUN, status: props.runStatus, modelSelection: savedContent("").modelSelection }],
      props.messages,
    ),
    promptRef: props.composer?.promptRef ?? { current: "" },
    composerRef: props.composer?.composerRef ?? { current: null },
  });
  useImperativeHandle(props.hookRef, () => result);
  const draft = useComposerThreadDraft(result.draftTarget);
  const sendState = deriveComposerSendState({
    prompt: draft.prompt,
    imageCount: draft.images.length + draft.files.length,
    existingAttachmentCount: result.editingAttachments?.length ?? 0,
    terminalContexts: draft.terminalContexts,
  });
  return result.isEditing ? (
    <ComposerPrimaryActions
      compact={false}
      canOperateThread
      pendingAction={null}
      isRunning={false}
      canInterrupt={false}
      isSendBusy={result.isSaving}
      sendDisabledReason={null}
      isEnvironmentUnavailable={false}
      isPreparingWorktree={false}
      hasSendableContent={sendState.hasSendableContent}
      isEditingQueuedMessage
      onSubmitMessage={() => void result.saveEdit(savedContent(draft.prompt), () => {})}
      onPreviousPendingQuestion={() => {}}
      onInterrupt={() => {}}
    />
  ) : null;
}

function view(
  threadRef: ScopedThreadRef,
  runStatus: string,
  hook: { current: HookResult | null },
  messages: ReadonlyArray<unknown> = [],
  composer?: ComposerRefs,
) {
  return (
    <AppAtomRegistryProvider>
      <Harness
        threadRef={threadRef}
        runStatus={runStatus}
        hookRef={hook}
        messages={messages}
        composer={composer}
      />
    </AppAtomRegistryProvider>
  );
}

function setup() {
  mocks.editQueuedRun.mockReset();
  mocks.promoteQueuedRun.mockReset();
  mocks.cancelQueuedRun.mockReset();
  useAttachmentUploadStore.setState({ uploadsByImageId: {} });
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  setRuns(THREAD_A, "queued");
  setRuns(THREAD_B, "queued");
  return { hook: { current: null as HookResult | null } };
}

function requireHook(hook: { current: HookResult | null }): HookResult {
  if (hook.current === null) throw new Error("hook did not render");
  return hook.current;
}

async function beginChangedEdit(hook: { current: HookResult | null }) {
  await act(() =>
    requireHook(hook).beginEdit({
      runId: RUN,
      messageId: MessageId.make("message-1"),
      text: "original",
      attachments: [],
    }),
  );
  await act(() =>
    useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "changed"),
  );
}

const savedContent = (prompt: string) => ({
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  prompt,
  images: [],
  files: [],
  terminalContexts: [],
  reviewComments: [],
  previewAnnotations: [],
  threadContexts: [],
  environmentContexts: [],
});

const promptOf = (ref: ScopedThreadRef) =>
  useComposerDraftStore.getState().getComposerDraft(ref)?.prompt ?? "";

describe("useQueuedRunEdit", () => {
  it.each([{ navigation: "stays on thread", resets: true, focuses: true }])(
    "finishes a successful queued edit when the user $navigation",
    async (scenario) => {
      const { hook } = setup();
      const requested = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<{ readonly _tag: "Success" }>();
      mocks.editQueuedRun.mockImplementation(() => {
        requested.resolve();
        return reply.promise;
      });
      const focusAtEnd = vi.fn();
      const resetCursorState = vi.fn();
      const composer: ComposerRefs = {
        promptRef: { current: "changed" },
        composerRef: { current: null },
      };
      await using screen = await render(view(THREAD_A, "queued", hook, [], composer));
      const frames: FrameRequestCallback[] = [];
      using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
        frames.push(callback);
        return 0;
      });
      await beginChangedEdit(hook);
      await act(() => {
        for (const frame of frames.splice(0)) frame(0);
      });
      composer.composerRef.current = {
        focusAtEnd,
        resetCursorState,
      } as unknown as ChatComposerHandle;

      const setThreadError = vi.fn();
      const saved = requireHook(hook).saveEdit(savedContent("changed"), setThreadError);
      await requested.promise;
      const openOtherThread = async () => {
        await screen.rerender(view(THREAD_B, "queued", hook, [], composer));
        composer.promptRef.current = "other thread draft";
      };
      if (scenario.navigation === "switches before the reply") await openOtherThread();
      reply.resolve({ _tag: "Success" });
      await act(() => saved);
      expect(setThreadError).toHaveBeenCalledExactlyOnceWith(THREAD_A.threadId, null);
      expect(resetCursorState).toHaveBeenCalledTimes(Number(scenario.resets));

      if (scenario.navigation === "switches before the frame") await openOtherThread();
      await act(() => {
        for (const frame of frames.splice(0)) frame(0);
      });
      expect(focusAtEnd).toHaveBeenCalledTimes(Number(scenario.focuses));
      expect(composer.promptRef.current).toBe(
        scenario.navigation === "stays on thread" ? "" : "other thread draft",
      );
    },
  );

  it.each([""])(
    "opens attachment-only edits without the placeholder and preserves effort on save (%j)",
    async (prefix) => {
      const { hook } = setup();
      mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
      await using screen = await render(view(THREAD_A, "queued", hook));
      using toast = vi.spyOn(toastManager, "add");
      const attachments = [
        {
          type: "image" as const,
          id: ChatAttachmentId.make("kept"),
          name: "kept.png",
          mimeType: "image/png",
          sizeBytes: 10,
        },
      ];
      const request = {
        runId: RUN,
        messageId: MessageId.make("message-1"),
        text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
        attachments,
      };
      await act(() => requireHook(hook).beginEdit(request));
      expect(
        useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt ??
          "",
      ).toBe(prefix.trimEnd());
      expect(requireHook(hook).editingAttachments?.map(({ attachment }) => attachment)).toEqual(
        attachments,
      );
      await act(() =>
        useComposerDraftStore
          .getState()
          .setRuntimeMode(requireHook(hook).draftTarget, "full-access"),
      );
      await act(() => setRuns(THREAD_A, "running"));
      expect(toast).not.toHaveBeenCalled();
      expect(requireHook(hook).isEditing).toBe(false);
      await act(() => setRuns(THREAD_A, "queued"));
      await act(() => requireHook(hook).beginEdit(request));
      const update = screen.getByRole("button", { name: "Update queued message" });
      await expect.element(update).toBeEnabled();
      await update.click();
      await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
      expect(mocks.editQueuedRun).toHaveBeenCalledWith(
        expect.objectContaining({
          input: expect.objectContaining({
            text: prefix + ATTACHMENT_ONLY_BOOTSTRAP_PROMPT,
            edit: expect.objectContaining({ attachments }),
          }),
        }),
      );
    },
  );

  it.each([
    // Cmd+Enter or Cmd-click with Queue as the default: save, then steer.
    { dispatchMode: "steer", submissionIntent: "alternate", steers: true },
    // Enter or the Update button with Steer as the default: save in place only.
    { dispatchMode: "steer", submissionIntent: "foreground", steers: false },
    // Cmd+Enter with Steer as the default queues, so the message stays queued.
    { dispatchMode: "queue", submissionIntent: "alternate", steers: false },
  ] as const)(
    "a saved edit sent as $submissionIntent/$dispatchMode steers: $steers",
    async (submission) => {
      const { hook } = setup();
      mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
      mocks.promoteQueuedRun.mockResolvedValue({ _tag: "Success" });
      const activeRun = RunId.make("run-active");
      appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
        { id: activeRun, status: "running", activeAttemptId: "attempt-1" },
        { id: RUN, status: "queued" },
      ]);
      await using _screen = await render(view(THREAD_A, "queued", hook));
      await beginChangedEdit(hook);
      await act(() => requireHook(hook).saveEdit(savedContent("changed"), () => {}, submission));
      expect(mocks.editQueuedRun).toHaveBeenCalledOnce();
      if (!submission.steers) {
        expect(mocks.promoteQueuedRun).not.toHaveBeenCalled();
        return;
      }
      expect(mocks.promoteQueuedRun).toHaveBeenCalledExactlyOnceWith({
        environmentId: ENV,
        input: { threadId: THREAD_A.threadId, queuedRunId: RUN, targetRunId: activeRun },
      });
      expect(mocks.editQueuedRun.mock.invocationCallOrder[0]).toBeLessThan(
        mocks.promoteQueuedRun.mock.invocationCallOrder[0]!,
      );
    },
  );

  it.each([
    {
      result: "Success",
      replaced: false,
      typed: false,
      moved: true,
      cleared: 1,
      prompt: undefined,
    },
    {
      result: "Failure",
      replaced: false,
      typed: false,
      moved: false,
      cleared: 0,
      prompt: "changed",
    },
  ] as const)(
    "moving an edit to the stash after a $result cancel (replaced: $replaced, typed: $typed)",
    async ({ result, replaced, typed, moved, cleared, prompt }) => {
      const { hook } = setup();
      let settleCancel = (_value: { readonly _tag: "Success" | "Failure" }) => {};
      mocks.cancelQueuedRun.mockImplementation(
        () => new Promise((resolve) => (settleCancel = resolve)),
      );
      const composer: ComposerRefs = {
        promptRef: { current: "changed" },
        composerRef: { current: null },
      };
      await using _screen = await render(view(THREAD_A, "queued", hook, [], composer));
      await beginChangedEdit(hook);
      const editTarget = requireHook(hook).draftTarget;
      const move = { unstash: vi.fn(), clearComposer: vi.fn() };
      const stashedFile = new File(["report"], "report.pdf", { type: "application/pdf" });
      if (typed) {
        useComposerDraftStore.getState().addFiles(editTarget, [
          {
            type: "file",
            id: "stashed-file",
            name: stashedFile.name,
            mimeType: stashedFile.type,
            sizeBytes: stashedFile.size,
            file: stashedFile,
          },
        ]);
      }

      let removal: Promise<boolean> | undefined;
      await act(() => {
        removal = requireHook(hook).removeEditedRun(move);
      });
      if (replaced) {
        await act(() => requireHook(hook).cancelEdit());
        await beginChangedEdit(hook);
      }
      if (typed) {
        await act(() => useComposerDraftStore.getState().setPrompt(editTarget, "newer"));
      }
      await act(() => settleCancel({ _tag: result }));

      expect(await removal).toBe(moved);
      expect(move.unstash).toHaveBeenCalledTimes(moved ? 0 : 1);
      expect(move.clearComposer).toHaveBeenCalledTimes(cleared);
      expect(requireHook(hook).isEditing).toBe(prompt !== undefined);
      expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.prompt).toBe(prompt);
      // The stash entry owns the file, so the run-left-queue recovery must not release it.
      if (typed) {
        expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.files).toEqual([]);
      }
      expect(mocks.cancelQueuedRun).toHaveBeenCalledExactlyOnceWith({
        environmentId: THREAD_A.environmentId,
        input: { threadId: THREAD_A.threadId, runId: RUN },
      });
    },
  );

  it("saves only the thread mentions and attachments still in the edited message", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    const kept = threadContextRecord(THREAD_B, "Kept");
    const removed = threadContextRecord(THREAD_A, "Removed");
    const removedImageId = ChatAttachmentId.make("server-image-removed");
    const keptFileId = ChatAttachmentId.make("server-file-kept");
    const removedImageContextId = ComposerContextId.make("image_local-removed");
    const keptFileContextId = ComposerContextId.make("file_local-kept");
    const removedImage = {
      type: "image" as const,
      id: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFile = {
      type: "file" as const,
      id: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const removedImageRecord = {
      version: 1 as const,
      kind: "image" as const,
      contextId: removedImageContextId,
      label: "image.png",
      attachmentId: removedImageId,
      name: "image.png",
      mimeType: "image/png",
      sizeBytes: 67,
    };
    const keptFileRecord = {
      version: 1 as const,
      kind: "file" as const,
      contextId: keptFileContextId,
      label: "legacy.pdf",
      attachmentId: keptFileId,
      name: "legacy.pdf",
      mimeType: "application/pdf",
      sizeBytes: 40,
    };
    const messageId = MessageId.make("message-1");
    const text = [
      formatInlineContextReference(threadContextReference(kept)),
      formatInlineContextReference(threadContextReference(removed)),
      formatInlineContextReference({
        kind: "image",
        contextId: removedImageContextId,
        label: "image.png",
      }),
    ].join(" and ");
    const messages = [
      {
        id: messageId,
        text,
        context: { version: 1, records: [kept, removed, removedImageRecord, keptFileRecord] },
      },
    ];
    await using _screen = await render(view(THREAD_A, "queued", hook, messages));
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId,
        text,
        attachments: [removedImage, keptFile],
      }),
    );
    const target = requireHook(hook).draftTarget;
    await act(() => {
      useComposerDraftStore.getState().setThreadContexts(target, [kept]);
      requireHook(hook).removeEditingAttachment(removedImageId);
    });

    const draft = useComposerDraftStore.getState().getComposerDraft(target);
    expect(draft?.prompt).not.toContain(removedImageContextId);
    await requireHook(hook).saveEdit(
      { ...savedContent(draft?.prompt ?? ""), threadContexts: draft?.threadContexts ?? [] },
      () => {},
    );

    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining({
          text: draft?.prompt,
          edit: expect.objectContaining({
            attachments: [keptFile],
            context: { version: 1, records: [keptFileRecord, kept] },
          }),
        }),
      }),
    );
  });

  it("keeps an open edit when the user leaves the thread and comes back", async () => {
    const { hook } = setup();
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(requireHook(hook).isEditing).toBe(false);
    await screen.rerender(view(THREAD_A, "queued", hook));

    expect(requireHook(hook).editingRunId).toBe(RUN);
    expect(
      useComposerDraftStore.getState().getComposerDraft(requireHook(hook).draftTarget)?.prompt,
    ).toBe("changed");
  });

  it("moves a changed edit into the thread draft when its run starts while the user is away", async () => {
    const { hook } = setup();
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    await screen.rerender(view(THREAD_B, "queued", hook));
    expect(promptOf(THREAD_A)).toBe("");
    await act(() => setRuns(THREAD_A, "running"));

    expect(promptOf(THREAD_A)).toBe("changed");
  });

  it("does not copy a saved edit into the thread draft when the run starts mid-save", async () => {
    const { hook } = setup();
    let finishSave: (result: { readonly _tag: "Success" }) => void = () => {};
    mocks.editQueuedRun.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    // Not inside act(): act would hold the projection update until the save settles.
    const saved = requireHook(hook).saveEdit(savedContent("changed"), () => {});
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
    // The server applied the edit and then started the run; the projection
    // reports the start before the edit's acknowledgement arrives.
    await act(() => setRuns(THREAD_A, "running"));
    await screen.rerender(view(THREAD_A, "running", hook));
    finishSave({ _tag: "Success" });
    await act(() => saved);

    expect(requireHook(hook).isEditing).toBe(false);
    expect(promptOf(THREAD_A)).toBe("");
  });

  it("keeps a quota-failed queued edit recoverable after freeing storage and navigating back", async () => {
    const { hook } = setup();
    const composer: ComposerRefs = {
      promptRef: { current: "" },
      composerRef: { current: null },
    };
    using _cleanup = {
      [Symbol.dispose]: () => {
        useComposerDraftStore.getState().clearComposerContent(THREAD_A);
        flushComposerDraftPersistence();
      },
    };
    await using screen = await render(view(THREAD_A, "queued", hook, [], composer));
    await beginChangedEdit(hook);
    const editTarget = requireHook(hook).draftTarget;

    // Storage hits quota when the queued run leaves the queue.
    const originalSetItem = Storage.prototype.setItem;
    let failWrites = true;
    using _setItemSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (failWrites && key === COMPOSER_DRAFT_STORAGE_KEY) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    });

    await act(() => setRuns(THREAD_A, "running"));
    expect(requireHook(hook).isEditing).toBe(false);
    // The preserved edit remains accessible in the composer while storage is still full.
    expect(requireHook(hook).draftTarget).toBe(editTarget);
    expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.prompt).toBe("changed");
    expect(promptOf(THREAD_A)).toBe("");

    // Navigate away, free storage, and navigate back: recovery completes into THREAD_A's draft.
    await screen.rerender(view(THREAD_B, "queued", hook, [], composer));
    failWrites = false;
    await screen.rerender(view(THREAD_A, "running", hook, [], composer));

    await vi.waitFor(() => {
      expect(promptOf(THREAD_A)).toBe("changed");
    });
    expect(requireHook(hook).draftTarget).toEqual(THREAD_A);
    expect(composer.promptRef.current).toBe("changed");
    expect(useComposerDraftStore.getState().getComposerDraft(editTarget)).toBeNull();
  });

  it("preserves an occupied destination and queued edit on focus after reload, and recovers attachments plus explicit model selection once free", async () => {
    const { hook } = setup();
    const composer: ComposerRefs = {
      promptRef: { current: "" },
      composerRef: { current: null },
    };
    const explicitModel = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4-explicit",
    };
    const editFile = {
      type: "file" as const,
      id: "reload-occupied-file",
      name: "spec.txt",
      mimeType: "text/plain",
      sizeBytes: 4,
      file: new File(["spec"], "spec.txt", { type: "text/plain" }),
    };
    const editTarget = queuedRunEditDraftId(THREAD_A, RUN);
    using _cleanup = {
      [Symbol.dispose]: () => {
        useComposerDraftStore.getState().clearComposerContent(THREAD_A);
        useComposerDraftStore.getState().clearComposerContent(editTarget);
        flushComposerDraftPersistence();
      },
    };

    // Simulate reload state: destination draft is occupied AND orphaned queued edit exists with file + explicit model.
    const store = useComposerDraftStore.getState();
    store.setPrompt(THREAD_A, "Existing thread draft");
    store.setPrompt(editTarget, "Reloaded queued edit");
    store.addFiles(editTarget, [editFile]);
    store.setModelSelection(editTarget, explicitModel, { explicit: true, replaceOptions: true });
    flushComposerDraftPersistence();
    setRuns(THREAD_A, "running");

    await using _screen = await render(view(THREAD_A, "running", hook, [], composer));

    // Pending recovery must point composer at the preserved edit without discarding either draft.
    await vi.waitFor(() => {
      expect(requireHook(hook).draftTarget).toBe(editTarget);
    });

    // Window focus and storage events while destination is STILL occupied must NEVER silently discard!
    await act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("storage"));
    });
    expect(promptOf(THREAD_A)).toBe("Existing thread draft");
    expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.prompt).toContain(
      "Reloaded queued edit",
    );
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(editTarget)
        ?.files.map((file) => file.id),
    ).toEqual([editFile.id]);
    expect(
      useComposerDraftStore.getState().getComposerDraft(editTarget)?.modelSelectionByProvider[
        explicitModel.instanceId
      ],
    ).toEqual(explicitModel);

    // Once the destination draft clears, recovery moves prompt, file, and explicit model selection cleanly.
    await act(() => {
      useComposerDraftStore.getState().clearComposerContent(THREAD_A);
      flushComposerDraftPersistence();
    });
    await vi.waitFor(() => {
      expect(promptOf(THREAD_A)).toContain("Reloaded queued edit");
    });
    expect(requireHook(hook).draftTarget).toEqual(THREAD_A);
    expect(useComposerDraftStore.getState().getComposerDraft(editTarget)).toBeNull();
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(THREAD_A)
        ?.files.map((file) => file.id),
    ).toEqual([editFile.id]);
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.modelSelectionExplicit,
    ).toBe(true);
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.modelSelectionByProvider[
        explicitModel.instanceId
      ],
    ).toEqual(explicitModel);
  });

  it("recovers a post-reload orphaned queued edit with explicit model selection when its run leaves the queue later", async () => {
    const { hook } = setup();
    const composer: ComposerRefs = {
      promptRef: { current: "" },
      composerRef: { current: null },
    };
    const explicitModel = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4-post-reload",
    };
    const editTarget = queuedRunEditDraftId(THREAD_A, RUN);
    using _cleanup = {
      [Symbol.dispose]: () => {
        useComposerDraftStore.getState().clearComposerContent(THREAD_A);
        useComposerDraftStore.getState().clearComposerContent(editTarget);
        flushComposerDraftPersistence();
      },
    };

    // Simulate reload while RUN is STILL queued.
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Post-reload edit waiting on queue");
    store.setModelSelection(editTarget, explicitModel, { explicit: true, replaceOptions: true });
    flushComposerDraftPersistence();

    await using screen = await render(view(THREAD_A, "queued", hook, [], composer));
    expect(promptOf(THREAD_A)).toBe("");
    expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.prompt).toBe(
      "Post-reload edit waiting on queue",
    );

    // Later, RUN leaves the queue without remounting or switching threads: recovery triggers automatically!
    await act(() => setRuns(THREAD_A, "running"));
    await screen.rerender(view(THREAD_A, "running", hook, [], composer));

    await vi.waitFor(() => {
      expect(promptOf(THREAD_A)).toBe("Post-reload edit waiting on queue");
    });
    expect(composer.promptRef.current).toBe("Post-reload edit waiting on queue");
    expect(useComposerDraftStore.getState().getComposerDraft(editTarget)).toBeNull();
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.modelSelectionExplicit,
    ).toBe(true);
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.modelSelectionByProvider[
        explicitModel.instanceId
      ],
    ).toEqual(explicitModel);
  });

  it("does not move or delete a queued edit belonging to thread-a:sub when opening thread-a", async () => {
    const { hook } = setup();
    const subThread: ScopedThreadRef = {
      environmentId: ENV,
      threadId: ThreadId.make("thread-a:sub"),
    };
    const subEditTarget = queuedRunEditDraftId(subThread, RUN);
    using _cleanup = {
      [Symbol.dispose]: () => {
        useComposerDraftStore.getState().clearComposerContent(THREAD_A);
        useComposerDraftStore.getState().clearComposerContent(subEditTarget);
        flushComposerDraftPersistence();
      },
    };

    const store = useComposerDraftStore.getState();
    store.setPrompt(subEditTarget, "Belongs strictly to thread-a:sub");
    flushComposerDraftPersistence();
    setRuns(THREAD_A, "running");

    await using _screen = await render(view(THREAD_A, "running", hook));

    expect(promptOf(THREAD_A)).toBe("");
    expect(useComposerDraftStore.getState().getComposerDraft(subEditTarget)?.prompt).toBe(
      "Belongs strictly to thread-a:sub",
    );
  });

  it("does not overwrite the active queued run B edit promptRef when clicking run A's Retry toast", async () => {
    const { hook } = setup();
    const RUN_B = RunId.make("run-2");
    const editTargetA = queuedRunEditDraftId(THREAD_A, RUN);
    const editTargetB = queuedRunEditDraftId(THREAD_A, RUN_B);
    const resetCursorState = vi.fn();
    const composer: ComposerRefs = {
      promptRef: { current: "" },
      composerRef: {
        current: {
          focusAtEnd: vi.fn(),
          resetCursorState,
        } as unknown as ChatComposerHandle,
      },
    };
    const originalSetItem = Storage.prototype.setItem;
    using _cleanup = {
      [Symbol.dispose]: () => {
        useComposerDraftStore.getState().clearComposerContent(THREAD_A);
        useComposerDraftStore.getState().clearComposerContent(editTargetA);
        useComposerDraftStore.getState().clearComposerContent(editTargetB);
        flushComposerDraftPersistence();
      },
    };

    appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
      { id: RUN, status: "queued" },
      { id: RUN_B, status: "queued" },
    ]);
    await using _screen = await render(
      view(
        THREAD_A,
        "queued",
        hook,
        [{ id: MessageId.make("message-1") }, { id: MessageId.make("message-2") }],
        composer,
      ),
    );

    // 1. Edit run A, then fail storage when run A leaves the queue so Retry toast is shown.
    await beginChangedEdit(hook);
    await act(() => {
      useComposerDraftStore.getState().setPrompt(editTargetA, "run A recovered text");
      flushComposerDraftPersistence();
    });

    let capturedToastOptions: { actionProps?: { onClick?: () => void } } | undefined;
    using _toastSpy = vi.spyOn(toastManager, "add").mockImplementation(((options: unknown) => {
      capturedToastOptions = options as { actionProps?: { onClick?: () => void } };
      return "toast-retry-run-a";
    }) as typeof toastManager.add);
    using _closeSpy = vi.spyOn(toastManager, "close").mockImplementation(() => {});

    let failDraftWrite = true;
    using _quotaSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (failDraftWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    });

    await act(() => {
      appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
        { id: RUN, status: "running" },
        { id: RUN_B, status: "queued" },
      ]);
    });
    expect(capturedToastOptions?.actionProps?.onClick).toBeTypeOf("function");

    // 2. Storage recovers, and user starts editing queued run B.
    failDraftWrite = false;
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN_B,
        messageId: MessageId.make("message-2"),
        text: "original run B",
        attachments: [],
      }),
    );
    await act(() => {
      useComposerDraftStore.getState().setPrompt(editTargetB, "active run B edit");
      composer.promptRef.current = "active run B edit";
    });
    resetCursorState.mockClear();

    // 3. Clicking run A's Retry toast moves run A into THREAD_A without clobbering run B's active edit!
    await act(() => {
      capturedToastOptions?.actionProps?.onClick?.();
    });
    expect(requireHook(hook).draftTarget).toBe(editTargetB);
    expect(composer.promptRef.current).toBe("active run B edit");
    expect(resetCursorState).not.toHaveBeenCalled();
    expect(promptOf(THREAD_A)).toBe("run A recovered text");
  });

  it("resumes a saved post-reload queued edit draft on reopen and preserves explicit modelSelection across quota retry", async () => {
    const { hook } = setup();
    const editTarget = queuedRunEditDraftId(THREAD_A, RUN);
    const pinnedModel = savedContent("").modelSelection;
    const composer: ComposerRefs = {
      promptRef: { current: "" },
      composerRef: { current: null },
    };
    const originalSetItem = Storage.prototype.setItem;
    using _cleanup = {
      [Symbol.dispose]: () => {
        useComposerDraftStore.getState().clearComposerContent(THREAD_A);
        useComposerDraftStore.getState().clearComposerContent(editTarget);
        flushComposerDraftPersistence();
      },
    };

    // Pre-populate a saved edit draft from before page reload while RUN is still queued.
    const store = useComposerDraftStore.getState();
    store.setPrompt(editTarget, "Saved post-reload text edit");
    store.setModelSelection(editTarget, pinnedModel, { explicit: true, replaceOptions: true });
    flushComposerDraftPersistence();

    await using _screen = await render(
      view(THREAD_A, "queued", hook, [{ id: MessageId.make("message-1") }], composer),
    );

    // 1. Reopening the still-queued run must resume the saved edit draft instead of overwriting with server text.
    await act(() =>
      requireHook(hook).beginEdit({
        runId: RUN,
        messageId: MessageId.make("message-1"),
        text: "original server message",
        attachments: [],
      }),
    );
    expect(useComposerDraftStore.getState().getComposerDraft(editTarget)?.prompt).toBe(
      "Saved post-reload text edit",
    );
    expect(
      useComposerDraftStore.getState().getComposerDraft(editTarget)?.modelSelectionExplicit,
    ).toBe(true);

    // 2. When only text changed and quota blocks initial recovery, retrying preserves explicit modelSelection.
    let capturedToastOptions: { actionProps?: { onClick?: () => void } } | undefined;
    using _toastSpy = vi.spyOn(toastManager, "add").mockImplementation(((options: unknown) => {
      capturedToastOptions = options as { actionProps?: { onClick?: () => void } };
      return "toast-retry-model";
    }) as typeof toastManager.add);
    using _closeSpy = vi.spyOn(toastManager, "close").mockImplementation(() => {});

    let failDraftWrite = true;
    using _quotaSpy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (failDraftWrite && key === COMPOSER_DRAFT_STORAGE_KEY) {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      }
      return originalSetItem.call(this, key, value);
    });

    await act(() => setRuns(THREAD_A, "running"));
    expect(capturedToastOptions?.actionProps?.onClick).toBeTypeOf("function");

    failDraftWrite = false;
    await act(() => {
      capturedToastOptions?.actionProps?.onClick?.();
    });
    expect(promptOf(THREAD_A)).toBe("Saved post-reload text edit");
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.modelSelectionExplicit,
    ).toBe(true);
    expect(
      useComposerDraftStore.getState().getComposerDraft(THREAD_A)?.modelSelectionByProvider[
        pinnedModel.instanceId
      ],
    ).toEqual(pinnedModel);
  });
});

it.each([false, true])(
  "pins a following queued message only after a model pick: %s",
  async (pick) => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    await using _screen = await render(
      view(THREAD_A, "queued", hook, [
        { id: MessageId.make("message-1"), followsThreadSelection: true },
      ]),
    );
    await beginChangedEdit(hook);
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "chosen-model" };
    const target = requireHook(hook).draftTarget;
    expect(useComposerDraftStore.getState().getComposerDraft(target)?.activeProvider).toBeNull();
    if (pick)
      await act(() =>
        useComposerDraftStore.getState().setModelSelection(target, selection, { explicit: true }),
      );
    await requireHook(hook).saveEdit(
      { ...savedContent("changed"), modelSelection: selection },
      () => {},
    );
    expect(mocks.editQueuedRun).toHaveBeenCalledWith(
      expect.objectContaining({
        input: expect.objectContaining(
          pick ? { modelSelection: selection } : { threadId: THREAD_A.threadId },
        ),
      }),
    );
    if (!pick)
      expect(mocks.editQueuedRun.mock.calls[0]?.[0]).toEqual(
        expect.objectContaining({
          input: expect.not.objectContaining({ modelSelection: expect.anything() }),
        }),
      );
  },
);
