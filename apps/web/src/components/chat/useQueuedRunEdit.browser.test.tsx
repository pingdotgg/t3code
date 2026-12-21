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
  queuedRunEditDraftId,
  useComposerDraftStore,
  useComposerThreadDraft,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { formatInlineContextReference } from "@t3tools/client-runtime/composer-editor/inline-context-references";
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
  readonly userMessageId?: MessageId;
}

const mocks = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    editQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    promoteQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" }>>(),
    promoteCommand: {},
    cancelQueuedRun: vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success" | "Failure" }>>(),
    cancelCommand: {},
    holdQueuedRun:
      vi.fn<(value: unknown) => Promise<{ readonly _tag: "Success"; readonly value: boolean }>>(),
    holdCommand: {},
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
        : command === mocks.holdCommand
          ? mocks.holdQueuedRun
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
      holdQueuedRunForEdit: mocks.holdCommand,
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
const THREAD_C: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-c") };
const THREAD_D: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-d") };
const THREAD_E: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("thread-e") };
const RUN = RunId.make("run-1");

type HookResult = ReturnType<typeof useQueuedRunEdit>;

function projection(runs: ReadonlyArray<RunStatus>, messages: ReadonlyArray<unknown>) {
  return {
    runs,
    messages,
    runtimeRequests: [],
    turnItems: [],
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
      [
        {
          id: RUN,
          status: props.runStatus,
          modelSelection: savedContent("").modelSelection,
          userMessageId: MessageId.make("message-1"),
        },
      ],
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
  mocks.holdQueuedRun.mockReset().mockResolvedValue({ _tag: "Success", value: true });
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

const promptOf = (ref: ComposerThreadTarget) =>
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

  it("opens the editor only once the server holds the queued message", async () => {
    const { hook } = setup();
    const hold = Promise.withResolvers<{ readonly _tag: "Success"; readonly value: boolean }>();
    mocks.holdQueuedRun.mockReturnValueOnce(hold.promise);
    await using _screen = await render(view(THREAD_A, "queued", hook));
    const begun = requireHook(hook).beginEdit({
      runId: RUN,
      messageId: MessageId.make("message-1"),
      text: "original",
      attachments: [],
    });
    await act(() => Promise.resolve());
    expect(requireHook(hook).isEditing).toBe(false);
    // The run left the queue before the hold reached the server, which refused it.
    hold.resolve({ _tag: "Success", value: false });
    await act(() => begun);
    expect(requireHook(hook).isEditing).toBe(false);

    // A second Edit opened before the first one's hold is answered displaces it, hold included.
    const other = RunId.make("run-2");
    appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
      { id: RUN, status: "queued" },
      { id: other, status: "queued" },
    ]);
    const holds = [RUN, other].map(() =>
      Promise.withResolvers<{ readonly _tag: "Success"; readonly value: boolean }>(),
    );
    for (const pending of holds) mocks.holdQueuedRun.mockReturnValueOnce(pending.promise);
    const edits = [RUN, other].map((runId, index) =>
      requireHook(hook).beginEdit({
        runId,
        messageId: MessageId.make(`message-${index + 1}`),
        text: "original",
        attachments: [],
      }),
    );
    for (const pending of holds) pending.resolve({ _tag: "Success", value: true });
    await act(() => Promise.all(edits));
    await act(() => requireHook(hook).cancelEdit());
    const released = mocks.holdQueuedRun.mock.calls
      .map(
        ([call]) =>
          (call as { readonly input: { readonly runId: RunId; readonly held: boolean } }).input,
      )
      .filter((input) => !input.held)
      .map((input) => input.runId);
    expect(released.toSorted()).toEqual([RUN, other].toSorted());
  });

  it("saves an edited code fragment with its first line's indentation", async () => {
    const { hook } = setup();
    mocks.editQueuedRun.mockResolvedValue({ _tag: "Success" });
    await using _screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);
    const fragment = '    if ready:\n        print("go")';
    await act(() => requireHook(hook).saveEdit(savedContent(`\n${fragment}\n`), () => {}));
    expect(mocks.editQueuedRun).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ input: expect.objectContaining({ text: fragment }) }),
    );
  });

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

  it.each([
    {
      thread: THREAD_C,
      runStatus: "queued",
      editingRunId: RUN,
      editPrompt: "changed",
      threadPrompt: "",
    },
    {
      thread: THREAD_D,
      runStatus: "running",
      editingRunId: null,
      editPrompt: "",
      threadPrompt: "changed",
    },
  ])(
    "after a reload, an edit draft whose run is $runStatus is not lost",
    async ({ thread, runStatus, ...expected }) => {
      const { hook } = setup();
      setRuns(thread, runStatus);
      // A reload keeps the saved edit draft but not the in-memory edit that pointed at it.
      const editTarget = queuedRunEditDraftId(thread, RUN);
      useComposerDraftStore.getState().setPrompt(editTarget, "changed");
      const message = { id: MessageId.make("message-1"), text: "original", attachments: [] };
      await using _screen = await render(view(thread, runStatus, hook, [message]));

      expect(requireHook(hook).editingRunId).toBe(expected.editingRunId);
      expect(promptOf(editTarget)).toBe(expected.editPrompt);
      expect(promptOf(thread)).toBe(expected.threadPrompt);
    },
  );

  it("after a reload, a queued edit reopens only once the server holds its message again", async () => {
    const { hook } = setup();
    setRuns(THREAD_E, "queued");
    const editTarget = queuedRunEditDraftId(THREAD_E, RUN);
    useComposerDraftStore.getState().setPrompt(editTarget, "changed");
    const message = { id: MessageId.make("message-1"), text: "original", attachments: [] };
    // The reloaded page's old connection still holds the message, so the server refuses the hold.
    mocks.holdQueuedRun.mockResolvedValueOnce({ _tag: "Success", value: false });
    await using screen = await render(view(THREAD_E, "queued", hook, [message]));
    await act(() => Promise.resolve());
    expect(requireHook(hook).editingRunId).toBeNull();
    expect(promptOf(editTarget)).toBe("changed");

    // The old connection's release updates the run, and the edit reopens with its draft.
    await screen.rerender(view(THREAD_E, "queued", hook, [message]));
    await act(() => Promise.resolve());
    expect(requireHook(hook).editingRunId).toBe(RUN);
    expect(promptOf(editTarget)).toBe("changed");
    const holds = mocks.holdQueuedRun.mock.calls.map(
      ([call]) =>
        (call as { readonly input: { readonly runId: RunId; readonly held: boolean } }).input,
    );
    expect(
      holds.filter((input) => input.held && input.runId === RUN).length,
    ).toBeGreaterThanOrEqual(2);
  });

  const RUN_2 = RunId.make("run-2");
  type MidSave = {
    readonly hook: { current: HookResult | null };
    readonly screen: Awaited<ReturnType<typeof render>>;
  };
  const typeMore = ({ hook }: MidSave) =>
    act(() => useComposerDraftStore.getState().setPrompt(requireHook(hook).draftTarget, "newer"));
  const runStarts = async ({ hook, screen }: MidSave) => {
    await act(() => setRuns(THREAD_A, "running"));
    await screen.rerender(view(THREAD_A, "running", hook));
  };
  const cancel = ({ hook }: MidSave) => act(() => requireHook(hook).cancelEdit());
  it.each([
    {
      during: "the run starts",
      editingRunId: null,
      threadPrompt: "",
      errors: [null],
      act: runStarts,
    },
    {
      during: "the user types more",
      editingRunId: RUN,
      threadPrompt: "",
      errors: ["The earlier edit was saved. Review your newer changes and save again."],
      act: typeMore,
    },
    {
      during: "the user cancels the edit",
      editingRunId: null,
      threadPrompt: "",
      errors: [null],
      act: cancel,
    },
    {
      during: "the user cancels the edit and the save fails",
      editingRunId: RUN,
      threadPrompt: "",
      reply: "Failure" as const,
      errors: ["Could not save the edited queued message."],
      act: cancel,
    },
    {
      during: "the user edits another queued message",
      editingRunId: null,
      threadPrompt: "",
      errors: [null],
      act: ({ hook }: MidSave) =>
        act(() =>
          requireHook(hook).beginEdit({
            runId: RUN_2,
            messageId: MessageId.make("message-2"),
            text: "second",
            attachments: [],
          }),
        ),
    },
    {
      during: "the user types more and the run starts",
      editingRunId: null,
      threadPrompt: "newer",
      act: async (midSave: MidSave) => {
        await typeMore(midSave);
        await runStarts(midSave);
      },
    },
  ])("settles a mid-save edit when $during", async (scenario) => {
    const { hook } = setup();
    appAtomRegistry.set(mocks.threadRuns(runsKey(THREAD_A)), [
      { id: RUN, status: "queued" },
      { id: RUN_2, status: "queued" },
    ]);
    let finishSave: (result: { readonly _tag: "Success" | "Failure" }) => void = () => {};
    mocks.editQueuedRun.mockReturnValue(
      new Promise((resolve) => {
        finishSave = resolve;
      }),
    );
    await using screen = await render(view(THREAD_A, "queued", hook));
    await beginChangedEdit(hook);

    const setThreadError = vi.fn();
    // Not inside act(): act would hold the projection update until the save settles.
    const saved = requireHook(hook).saveEdit(savedContent("changed"), setThreadError);
    await vi.waitFor(() => expect(mocks.editQueuedRun).toHaveBeenCalledOnce());
    // The server applied the edit; the projection or the user moves on before its acknowledgement.
    await scenario.act({ hook, screen });
    finishSave({ _tag: scenario.reply ?? "Success" });
    await act(() => saved);

    expect(setThreadError.mock.calls).toEqual(
      (scenario.errors ?? []).map((error) => [THREAD_A.threadId, error]),
    );
    expect(requireHook(hook).editingRunId).toBe(scenario.editingRunId);
    expect(promptOf(THREAD_A)).toBe(scenario.threadPrompt);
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
